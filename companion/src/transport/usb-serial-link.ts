import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { SerialPort } from "serialport";
import {
  Channel,
  type ChannelId,
  type DecodedFrame,
  FrameParser,
  SeqTracker,
  encodeDisplayFrame,
  encodeFrame,
  encodeJsonFrame,
} from "./protocol.js";
import type { DeviceLink, FrameDoneEvent, HelloAck } from "./device-link.js";

export type { DeviceLink, FrameDoneEvent, HelloAck };

export interface DiscoveredDevice {
  path: string;
  pnpId: string;
  serialNumber: string;
  vendorId: string;
  productId: string;
}

export async function listEsp32S3Ports(): Promise<DiscoveredDevice[]> {
  const ports = await SerialPort.list();
  return ports
    .filter(
      (p) =>
        p.vendorId?.toUpperCase() === "303A" && p.productId?.toUpperCase() === "1001",
    )
    .map((p) => ({
      path: p.path,
      pnpId: p.pnpId ?? "",
      serialNumber: p.serialNumber ?? "",
      vendorId: p.vendorId ?? "",
      productId: p.productId ?? "",
    }));
}

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface WriteJob {
  data: Uint8Array;
  prio: number; // 0=high, 1=normal/audio, 2=display, 3=low
  audioStreamId?: number;
  resolve?: () => void;
  reject?: (err: Error) => void;
}

export class UsbSerialLink extends EventEmitter implements DeviceLink {
  public readonly transport = "usb" as const;
  private port: SerialPort | null = null;
  private portPath = "";
  private readonly parser = new FrameParser(500);
  private readonly seq = new SeqTracker();
  private readonly pendingReqs = new Map<string, PendingRequest>();

  private writeQueue: WriteJob[] = [];
  private latestDisplayJob: WriteJob | null = null;
  private writing = false;
  private closed = false;

  private hbTimer: NodeJS.Timeout | null = null;
  private wdogTimer: NodeJS.Timeout | null = null;
  private lastRxMs = 0;

  public linkId = "";
  public deviceId = "";
  public helloAck: HelloAck | null = null;
  public audioUpCount = 0;
  public audioUpBytes = 0;
  public inputEvents: Array<Record<string, unknown>> = [];

  get endpointLabel(): string {
    return this.portPath || "usb";
  }

  async openAndHandshake(portPath: string, timeoutMs = 4000): Promise<HelloAck> {
    this.closed = false;
    this.portPath = portPath;
    this.parser.reset();
    this.seq.reset();
    this.writeQueue = [];
    this.latestDisplayJob = null;
    this.audioUpCount = 0;
    this.audioUpBytes = 0;

    this.port = new SerialPort({
      path: portPath,
      baudRate: 115200, // Ignored by native USB-Serial/JTAG Full-Speed CDC
      autoOpen: false,
      rtscts: false,
      hupcl: false,
    });

    await new Promise<void>((resolve, reject) => {
      this.port!.open((err) => (err ? reject(err) : resolve()));
    });

    // Keep DTR=true, RTS=false so ESP32-S3 USB-Serial/JTAG does not reset on open
    await new Promise<void>((resolve) => {
      this.port!.set({ dtr: true, rts: false }, () => resolve());
    });

    this.port.on("data", (chunk: Buffer) => {
      this.lastRxMs = Date.now();
      const frames = this.parser.feed(chunk, this.lastRxMs);
      for (const frame of frames) {
        this.handleFrame(frame);
      }
    });

    this.port.on("error", (err) => {
      this.emit("error", err);
    });

    this.port.on("close", () => {
      this.stopTimers();
      this.rejectAllPending(new Error("Serial port closed"));
      this.emit("disconnected");
    });

    this.linkId = `usb-${crypto.randomBytes(4).toString("hex")}`;
    const ack = (await this.sendCtrlRequest(
      {
        type: "hello",
        link_id: this.linkId,
        client: "rlcd-deck-companion",
        client_ver: "0.1.0",
        proto_ver: 1,
      },
      timeoutMs,
    )) as unknown as HelloAck;

    this.helloAck = ack;
    this.deviceId = ack.device_id;
    this.lastRxMs = Date.now();
    this.startTimers();
    return ack;
  }

  private startTimers(): void {
    this.stopTimers();
    this.hbTimer = setInterval(() => {
      if (!this.port?.isOpen || !this.linkId) return;
      const wire = encodeJsonFrame(Channel.CTRL_JSON, this.seq.next(Channel.CTRL_JSON), {
        type: "heartbeat",
        link_id: this.linkId,
        pc_ms: Date.now(),
      });
      this.enqueueWrite({ data: wire, prio: 0 });
    }, 500);

    this.wdogTimer = setInterval(() => {
      if (this.lastRxMs > 0 && Date.now() - this.lastRxMs > 1500) {
        this.emit("heartbeat_timeout");
      }
    }, 250);
  }

  private stopTimers(): void {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
    if (this.wdogTimer) {
      clearInterval(this.wdogTimer);
      this.wdogTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pendingReqs) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pendingReqs.delete(id);
    }
  }

  private handleFrame(frame: DecodedFrame): void {
    if (frame.channel === Channel.CTRL_JSON) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
      } catch {
        return;
      }
      const reqId = typeof msg["request_id"] === "string" ? msg["request_id"] : null;
      if (reqId && this.pendingReqs.has(reqId)) {
        const p = this.pendingReqs.get(reqId)!;
        clearTimeout(p.timer);
        this.pendingReqs.delete(reqId);
        p.resolve(msg);
      }
      if (msg["type"] === "frame_done") {
        this.emit("frame_done", msg as unknown as FrameDoneEvent);
      } else if (msg["type"] === "telemetry") {
        this.emit("telemetry", msg);
      }
      this.emit("ctrl", msg);
      return;
    }

    if (frame.channel === Channel.INPUT_EVENT) {
      try {
        const msg = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
        if (msg["link_id"] === this.linkId) {
          this.inputEvents.push(msg);
          this.emit("input", msg);
        }
      } catch {
        // ignore invalid json
      }
      return;
    }

    if (frame.channel === Channel.AUDIO_UP) {
      this.audioUpCount++;
      this.audioUpBytes += frame.payload.length;
      this.emit("audio_up", frame);
      return;
    }

    if (frame.channel === Channel.LOG_TEXT) {
      this.emit("log", new TextDecoder().decode(frame.payload));
    }
  }

  private enqueueWrite(job: WriteJob): void {
    if (this.closed || !this.port?.isOpen) {
      job.reject?.(new Error("Port is not open"));
      return;
    }
    if (job.prio === 2) {
      // Display frames: only retain the newest pending frame (drop stale unsent frame)
      if (this.latestDisplayJob?.resolve) {
        this.latestDisplayJob.resolve();
      }
      this.latestDisplayJob = job;
    } else {
      // Insert in priority order
      let idx = this.writeQueue.length;
      for (let i = 0; i < this.writeQueue.length; i++) {
        if (this.writeQueue[i]!.prio > job.prio) {
          idx = i;
          break;
        }
      }
      this.writeQueue.splice(idx, 0, job);
    }
    this.pumpWrites();
  }

  private pumpWrites(): void {
    if (this.writing || this.closed || !this.port?.isOpen) return;
    let next = this.writeQueue.shift();
    if (!next && this.latestDisplayJob) {
      next = this.latestDisplayJob;
      this.latestDisplayJob = null;
    }
    if (!next) return;

    this.writing = true;
    this.port.write(next.data, (err) => {
      if (err) {
        this.writing = false;
        next.reject?.(err);
        this.pumpWrites();
        return;
      }
      this.port!.drain((drainErr) => {
        this.writing = false;
        if (drainErr) next.reject?.(drainErr);
        else next.resolve?.();
        this.pumpWrites();
      });
    });
  }

  async sendCtrlRequest(
    payload: Record<string, unknown>,
    timeoutMs = 3000,
    prio = 1,
  ): Promise<Record<string, unknown>> {
    const requestId = `req-${crypto.randomBytes(4).toString("hex")}`;
    const body = { ...payload, request_id: requestId };
    const wire = encodeJsonFrame(Channel.CTRL_JSON, this.seq.next(Channel.CTRL_JSON), body);

    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReqs.delete(requestId);
        reject(new Error(`Request timeout (${String(payload["type"])} ${requestId})`));
      }, timeoutMs);
      this.pendingReqs.set(requestId, { resolve, reject, timer });
    });

    this.enqueueWrite({ data: wire, prio });
    return promise;
  }

  async sendRawBytes(bytes: Uint8Array): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.enqueueWrite({ data: bytes, prio: 1, resolve, reject });
    });
  }

  sendDisplayFrame(
    rawFrame15000: Uint8Array,
    allowPackbits = true,
  ): { seq: number; compressed: boolean; payloadBytes: number; wireBytes: number; written: Promise<void> } {
    const seq = this.seq.next(Channel.DISPLAY_FRAME);
    const { wire, compressed, payloadBytes } = encodeDisplayFrame(seq, rawFrame15000, allowPackbits);
    const written = new Promise<void>((resolve, reject) => {
      this.enqueueWrite({ data: wire, prio: 2, resolve, reject });
    });
    return { seq, compressed, payloadBytes, wireBytes: wire.length, written };
  }

  async setMode(mode: string, modeId: number): Promise<Record<string, unknown>> {
    // Drop unsent display frames before mode switch
    this.latestDisplayJob = null;
    return this.sendCtrlRequest(
      { type: "mode_set", link_id: this.linkId, mode, mode_id: modeId },
      3000,
      0,
    );
  }

  getParserStats() {
    return { ...this.parser.stats };
  }

  sendExactFrame(channel: ChannelId, flags: number, payload: Uint8Array): Promise<void> {
    const wire = encodeFrame(channel, flags, this.seq.next(channel), payload);
    return this.sendRawBytes(wire);
  }

  sendAudioDown(flags: number, packetPayload: Uint8Array, streamId?: number): void {
    const wire = encodeFrame(Channel.AUDIO_DOWN, flags, this.seq.next(Channel.AUDIO_DOWN), packetPayload);
    this.enqueueWrite({ data: wire, prio: 1, audioStreamId: streamId });
  }

  dropPendingAudioDown(streamId?: number): number {
    let dropped = 0;
    this.writeQueue = this.writeQueue.filter((job) => {
      const isAudio = job.audioStreamId !== undefined;
      if (!isAudio) return true;
      if (streamId === undefined || job.audioStreamId === streamId) {
        dropped++;
        job.resolve?.();
        return false;
      }
      return true;
    });
    return dropped;
  }

  async close(sendBye = false): Promise<void> {
    if (sendBye && this.port?.isOpen && this.linkId) {
      try {
        const wire = encodeJsonFrame(Channel.CTRL_JSON, this.seq.next(Channel.CTRL_JSON), {
          type: "bye",
          link_id: this.linkId,
        });
        await this.sendRawBytes(wire);
      } catch {
        // ignore
      }
    }
    this.closed = true;
    this.stopTimers();
    this.rejectAllPending(new Error("Closed by client"));
    if (this.port?.isOpen) {
      await new Promise<void>((resolve) => {
        this.port!.close(() => resolve());
      });
    }
    this.port = null;
  }
}
