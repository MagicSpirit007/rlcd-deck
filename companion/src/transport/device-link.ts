import type { EventEmitter } from "node:events";
import type { DecodedFrame } from "./protocol.js";

export type LinkTransportType = "usb";

export interface HelloAck {
  type: "hello_ack";
  request_id?: string;
  device_id: string;
  model: string;
  fw_version: string;
  proto_ver: number;
  link_id: string;
  transport?: LinkTransportType;
  board_hmac?: string;
  skills_version?: number;
  skills_crc32?: number;
  self_test_ok?: boolean;
  capabilities?: string[];
  heap_internal_free?: number;
  heap_internal_largest?: number;
  heap_psram_free?: number;
}

export interface FrameDoneEvent {
  type: "frame_done";
  link_id: string;
  seq: number;
  mode_id: number;
  spi_us: number;
  completed: number;
  distinct: number;
  overwritten: number;
  decode_errors: number;
}

export interface DeviceLink extends EventEmitter {
  readonly transport: LinkTransportType;
  readonly linkId: string;
  readonly deviceId: string;
  readonly helloAck: HelloAck | null;
  readonly endpointLabel: string;

  sendCtrlRequest(
    payload: Record<string, unknown>,
    timeoutMs?: number,
    prio?: number,
  ): Promise<Record<string, unknown>>;

  sendRawBytes(bytes: Uint8Array): Promise<void>;

  sendDisplayFrame(
    rawFrame15000: Uint8Array,
    allowPackbits?: boolean,
  ): {
    seq: number;
    compressed: boolean;
    payloadBytes: number;
    wireBytes: number;
    written: Promise<void>;
  };

  sendAudioDown(flags: number, packetPayload: Uint8Array, streamId?: number): void;
  dropPendingAudioDown(streamId?: number): void;
  setMode(mode: string, modeId: number): Promise<Record<string, unknown>>;
  close(sendBye?: boolean): Promise<void>;

  on(event: "frame_done", listener: (evt: FrameDoneEvent) => void): this;
  on(event: "telemetry", listener: (msg: Record<string, unknown>) => void): this;
  on(event: "input", listener: (evt: Record<string, unknown>) => void): this;
  on(event: "audio_up", listener: (frame: DecodedFrame) => void): this;
  on(event: "ctrl", listener: (msg: Record<string, unknown>) => void): this;
  on(event: "log", listener: (text: string) => void): this;
  on(event: "heartbeat_timeout", listener: () => void): this;
  on(event: "disconnected", listener: () => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;
}
