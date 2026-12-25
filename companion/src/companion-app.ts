import { EventEmitter } from "node:events";
import { SkillStore, type SkillGroup, type SkillPosition, type ThemeId } from "./skills/store.js";
import type { DiscoveredSkill } from "./skills/scanner.js";
import { SkillMatcherService } from "./skills/matcher.js";
import { getOfflineGlyphSet } from "./skills/offline-glyphs.js";
import { syncSkillsToBoard, type SyncResult } from "./skills/sync.js";
import { ITEMS_PER_PAGE, renderSkillPage, type RenderedSkillPage } from "./renderer/themes.js";
import { renderPerformancePage, renderQuotasPage } from "./renderer/pages.js";
import type { PageLayout } from "./renderer/layout.js";
import { crc32IsoHdlc, type DecodedFrame } from "./transport/protocol.js";
import type { DeviceLink, FrameDoneEvent, LinkTransportType } from "./transport/device-link.js";
import {
  UsbSerialLink,
  listEsp32S3Ports,
  type DiscoveredDevice,
} from "./transport/usb-serial-link.js";
import { CollectorsHub, type CollectorsHubOptions } from "./collectors/hub.js";
import {
  DELIVERED_PAGES,
  type BoardTelemetrySnapshot,
  type CustomBalanceAdapterConfig,
  type WorkPageId,
} from "./collectors/types.js";
import { WindowsCredentialStore, type SecretStore } from "./collectors/win32-native.js";
import { WindowsLifecycleManager, type LifecycleEvent } from "./lifecycle/windows-lifecycle.js";
import {
  WindowsAutoStartManager,
  type AutoStartStatus,
} from "./lifecycle/windows-native-polish.js";
import { ManagedTerminalManager } from "./terminal/pty-manager.js";
import {
  RlcdScreenControlManager,
  readWindowsClipboardText,
  writeWindowsClipboardText,
  type ScreenControlKeyEvent,
  type ScreenControlMouseButtonEvent,
  type ScreenControlMouseMoveEvent,
  type ScreenControlWheelEvent,
} from "./terminal/screen-control.js";
import type { ScreenControlSettings, TerminalSettings } from "./terminal/types.js";
import {
  ensureWorkspaceReady,
  openPathInExplorer,
  type WorkspaceEnsureResult,
} from "./terminal/workspace.js";
import { MossUsageTracker, type MossUsageTrackerOptions } from "./voice/moss-usage.js";
import { PiAgentBridge, type PiAgentBridgeOptions } from "./voice/pi-agent-bridge.js";
import { VoiceController, type VoiceControllerOptions } from "./voice/voice-controller.js";
import type { KwsSettings, VoiceOverlayPayload, VoiceSettings } from "./voice/types.js";

export interface CompanionAppOptions {
  dataDir: string;
  autoConnectBound?: boolean;
  enableCollectors?: boolean;
  enableLifecycle?: boolean;
  enableTray?: boolean;
  primaryWindow?: boolean;
  installConsoleSignals?: boolean;
  secretStore?: SecretStore;
  collectors?: CollectorsHubOptions;
  mossUsage?: Partial<MossUsageTrackerOptions>;
  piAgent?: Partial<Omit<PiAgentBridgeOptions, "dataDir" | "workspaceDir">>;
  voice?: Partial<Omit<VoiceControllerOptions, "board" | "usageTracker">>;
}

export interface RenderedActivePreview {
  page: WorkPageId;
  fb: Uint8Array;
  png: Buffer;
  theme: ThemeId;
  pageInfo: string;
  truncatedIds: string[];
  missingOfflineChars: string[];
}

export class CompanionApp extends EventEmitter {
  public readonly store: SkillStore;
  public readonly skillMatcher: SkillMatcherService;
  public readonly collectors: CollectorsHub;
  public readonly lifecycle: WindowsLifecycleManager;
  public readonly autoStart: WindowsAutoStartManager;
  public readonly terminal: ManagedTerminalManager;
  public readonly screenControl: RlcdScreenControlManager;
  public readonly mossUsage: MossUsageTracker;
  public readonly piAgent: PiAgentBridge;
  public readonly voice: VoiceController;
  public readonly secretStore: SecretStore;

  private link: DeviceLink | null = null;
  private activeTransport: LinkTransportType | null = null;
  private connectedPort = "";
  private connectedDeviceId = "";
  private modeId = 0;
  private telemetryRaw: Record<string, unknown> | null = null;
  private boardTelemetry: BoardTelemetrySnapshot | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connecting = false;
  private lastInputEventId = 0;
  private terminalNotifyTimer: NodeJS.Timeout | null = null;

  private autoConnectEnabled: boolean;
  private collectorsEnabled: boolean;
  private lifecyclePaused = false;
  private switchingToWorkMode = false;
  private lastPushedFrameCrc = -1;
  private lastDynamicPushAt = 0;
  private dynamicPushPending = false;
  private dynamicPushTimer: NodeJS.Timeout | null = null;

  // M2 terminal frame pacing (maxInFlight=2 driven by board frame_done)
  private inFlightDisplayFrames = 0;
  private lastTerminalSendMs = 0;
  private terminalPumpTimer: NodeJS.Timeout | null = null;

  constructor(options: CompanionAppOptions) {
    super();
    this.secretStore = options.secretStore ?? new WindowsCredentialStore();
    this.store = new SkillStore(options.dataDir);
    const initialState = this.store.getState();
    const wsInit = ensureWorkspaceReady(initialState.workspaceDir);
    if (wsInit.dir !== initialState.workspaceDir) {
      this.store.setWorkspaceDir(wsInit.dir);
    }
    const activeState = this.store.getState();
    this.skillMatcher = new SkillMatcherService({
      getCustomDirs: () => this.store.getState().customScanDirs,
    });
    this.collectors = new CollectorsHub({
      ...(options.collectors ?? {}),
      customBalances: {
        secretStore: this.secretStore,
        initialConfigs: activeState.customBalances,
        ...(options.collectors?.customBalances ?? {}),
      },
      mossMcp: {
        secretStore: this.secretStore,
        endpointUrl: activeState.mossMcpEndpoint,
        ...(options.collectors?.mossMcp ?? {}),
      },
    });
    this.lifecycle = new WindowsLifecycleManager();
    this.autoStart = new WindowsAutoStartManager({ dataDir: options.dataDir });
    this.terminal = new ManagedTerminalManager({
      ...activeState.terminal,
      cwd: activeState.workspaceDir,
    });
    this.screenControl = new RlcdScreenControlManager(activeState.terminal.screenControl);
    this.mossUsage = new MossUsageTracker({
      dataDir: options.dataDir,
      secretStore: this.secretStore,
      ...(options.mossUsage ?? {}),
    });
    this.piAgent = new PiAgentBridge({
      dataDir: options.dataDir,
      workspaceDir: activeState.workspaceDir,
      guardMode: activeState.voice.agent.guardMode,
      defaultTimeoutMs: activeState.voice.agent.toolTimeoutSec * 1000,
      persistSession: activeState.voice.agent.persistSession === true,
      ...(options.piAgent ?? {}),
    });
    this.voice = new VoiceController({
      board: {
        isConnected: () => this.link !== null,
        getCurrentWorkPage: () => this.store.getState().activePage,
        enterVoiceMode: async () => {
          this.screenControl.exitCapture("voice_wake", true);
          this.clearTerminalPump();
          this.inFlightDisplayFrames = 0;
          if (!this.link) return;
          this.modeId += 1;
          await this.link.setMode("voice", this.modeId);
        },
        exitVoiceModeAndRestore: async (targetPage: WorkPageId) => {
          this.switchingToWorkMode = true;
          try {
            this.store.setActivePage(targetPage);
            this.lastPushedFrameCrc = -1;
            if (!this.link) return;
            this.modeId += 1;
            await this.link.setMode("work", this.modeId).catch(() => {});
          } finally {
            this.switchingToWorkMode = false;
          }
          if (targetPage === "terminal") {
            this.pumpTerminalFrame(true);
          } else {
            await this.pushCurrentFrame(true);
          }
        },
        sendVoiceUi: async (payload: VoiceOverlayPayload) => {
          if (!this.link) return;
          await this.link.sendCtrlRequest(
            {
              type: "voice_ui",
              link_id: this.link.linkId,
              state: payload.state,
              expression: payload.expression,
              effect: payload.effect ?? "",
              effect_seq: payload.effectSeq ?? 0,
              skin: payload.skin ?? "bot_emotion",
              title: payload.title,
              line1: payload.line1,
              line2: payload.line2,
              muted: payload.muted,
              mic_level: payload.micLevel,
            },
            1500,
            1,
          );
        },
        sendVoiceNotice: async (header: string, title: string, detail: string) => {
          if (!this.link) return;
          await this.link.sendCtrlRequest(
            { type: "voice_notice", link_id: this.link.linkId, header, title, detail },
            1500,
            0,
          );
        },
        startBoardVoiceAudio: async (opts) => {
          if (!this.link) return false;
          const ack = await this.link.sendCtrlRequest(
            {
              type: "voice_audio_start",
              link_id: this.link.linkId,
              pcm_debug: Boolean(opts.pcmDebug),
              volume_db: opts.volumeDb,
              mic_gain_db: opts.micGainDb,
              ref_gain_db: opts.refGainDb,
              nlp_level: opts.nlpLevel,
              muted: opts.muted,
            },
            4000,
            0,
          );
          return ack["ok"] === true;
        },
        stopBoardVoiceAudio: async () => {
          if (!this.link) return;
          await this.link
            .sendCtrlRequest({ type: "voice_audio_stop", link_id: this.link.linkId }, 2500, 0)
            .catch(() => {});
        },
        setBoardKwsStandby: async (opts) => {
          if (!this.link) return false;
          const ack = await this.link.sendCtrlRequest(
            {
              type: "voice_kws_standby",
              link_id: this.link.linkId,
              enabled: opts.enabled,
              volume_db: opts.volumeDb,
              mic_gain_db: opts.micGainDb,
              ref_gain_db: opts.refGainDb,
              nlp_level: opts.nlpLevel,
              muted: opts.muted,
            },
            4000,
            0,
          );
          return ack["ok"] === true;
        },
        setBoardVoiceMute: async (muted: boolean) => {
          if (!this.link) return;
          await this.link
            .sendCtrlRequest({ type: "voice_mute", link_id: this.link.linkId, muted }, 1500, 0)
            .catch(() => {});
        },
        sendAudioStart: async (streamId: number) => {
          if (!this.link) return;
          await this.link
            .sendCtrlRequest(
              { type: "audio_start", link_id: this.link.linkId, stream_id: streamId },
              1500,
              0,
            )
            .catch(() => {});
        },
        sendAudioDownPacket: (flags: number, packetPayload: Uint8Array) => {
          if (!this.link) return;
          const streamId =
            packetPayload.length >= 4
              ? new DataView(packetPayload.buffer, packetPayload.byteOffset, 4).getUint32(0, true)
              : undefined;
          this.link.sendAudioDown(flags, packetPayload, streamId);
        },
        sendAudioEnd: (streamId: number) => {
          if (!this.link) return;
          void this.link
            .sendCtrlRequest(
              { type: "audio_end", link_id: this.link.linkId, stream_id: streamId },
              1500,
              1,
            )
            .catch(() => {});
        },
        sendAudioStop: async (streamId: number, reason: string) => {
          if (!this.link) return;
          await this.link
            .sendCtrlRequest(
              { type: "audio_stop", link_id: this.link.linkId, stream_id: streamId, reason },
              1500,
              0,
            )
            .catch(() => {});
        },
        dropPendingAudioDown: (streamId?: number) => {
          this.link?.dropPendingAudioDown(streamId);
        },
      },
      usageTracker: this.mossUsage,
      dataDir: options.dataDir,
      piAgent: this.piAgent,
      skillMatcher: this.skillMatcher,
      getWorkspaceDir: () => this.store.getState().workspaceDir,
      initialSettings: this.store.getState().voice,
      ...(options.voice ?? {}),
    });

    this.collectors.setMossStatusProvider(() =>
      this.mossUsage.getStatusSnapshot(this.voice.getStatus().state),
    );
    this.mossUsage.on("updated", () => {
      if (this.store.getState().activePage === "quotas" && !this.voice.isVoiceActive()) {
        this.scheduleDynamicFramePush(800);
      }
      this.emit("changed");
    });
    this.voice.on("changed", () => {
      this.syncTrayTooltip();
      if (this.store.getState().activePage === "quotas" && !this.voice.isVoiceActive()) {
        this.scheduleDynamicFramePush(800);
      }
      this.emit("changed");
    });

    this.autoConnectEnabled = options.autoConnectBound !== false;
    this.collectorsEnabled = options.enableCollectors !== false;

    this.terminal.on("output", () => {
      if (this.store.getState().activePage === "terminal") {
        this.pumpTerminalFrame();
      }
      if (!this.terminalNotifyTimer) {
        this.terminalNotifyTimer = setTimeout(() => {
          this.terminalNotifyTimer = null;
          this.emit("changed");
        }, 180);
        this.terminalNotifyTimer.unref?.();
      }
    });

    this.terminal.on("updated", () => {
      if (this.store.getState().activePage === "terminal") {
        this.pumpTerminalFrame();
      }
      this.emit("changed");
    });

    // Wire native Win32 secondary-screen takeover controller -> ManagedTerminalManager
    this.screenControl.setCanEnterGuard((origin) => {
      if (!this.link) {
        return { allowed: false, reason: "device_offline" };
      }
      if (this.lifecyclePaused) {
        return { allowed: false, reason: "lifecycle_paused" };
      }
      if (this.voice.isVoiceActive()) {
        return { allowed: false, reason: "voice_active" };
      }
      if (origin === "edge" && this.store.getState().activePage !== "terminal") {
        return { allowed: false, reason: "not_terminal_page" };
      }
      return { allowed: true };
    });

    this.screenControl.on("before_enter", (ev?: { origin?: string; cancel?: boolean }) => {
      if (!this.link || this.lifecyclePaused || this.voice.isVoiceActive()) {
        if (ev) ev.cancel = true;
        return;
      }
      if (ev?.origin === "edge" && this.store.getState().activePage !== "terminal") {
        ev.cancel = true;
        return;
      }
      if (!this.terminal.getStatus().running) {
        this.terminal.start();
      }
      if (this.store.getState().activePage !== "terminal") {
        void this.setActivePage("terminal").catch(() => {});
      }
    });

    this.screenControl.on(
      "capture_changed",
      (ev: { captured: boolean; pointerX: number; pointerY: number }) => {
        this.terminal.setOverlayState({
          captured: ev.captured,
          pointer: ev.captured ? { x: ev.pointerX, y: ev.pointerY } : null,
        });
        if (this.store.getState().activePage === "terminal") {
          this.pumpTerminalFrame(true);
        }
        this.emit("changed");
      },
    );

    const canForwardScreenControlInput = () =>
      this.link !== null &&
      !this.lifecyclePaused &&
      !this.voice.isVoiceActive() &&
      this.store.getState().activePage === "terminal";

    this.screenControl.on("key_down", (ev: ScreenControlKeyEvent) => {
      if (!canForwardScreenControlInput()) return;
      this.terminal.handleInteractiveKey(ev, true);
    });

    this.screenControl.on("char_input", (text: string) => {
      if (!canForwardScreenControlInput()) return;
      this.terminal.writeFromConsole(text);
    });

    this.screenControl.on("mouse_move", (ev: ScreenControlMouseMoveEvent) => {
      if (!canForwardScreenControlInput()) return;
      this.terminal.handlePointerMove(ev.x, ev.y, ev);
    });

    this.screenControl.on("mouse_button", (ev: ScreenControlMouseButtonEvent) => {
      if (!canForwardScreenControlInput()) return;
      const res = this.terminal.handlePointerButton(ev.button, ev.action, ev.x, ev.y, ev);
      if (res.copiedText) {
        writeWindowsClipboardText(res.copiedText);
      } else if (res.requestPaste) {
        const clip = readWindowsClipboardText();
        if (clip) this.terminal.pasteText(clip);
      }
    });

    this.screenControl.on("mouse_wheel", (ev: ScreenControlWheelEvent) => {
      if (!canForwardScreenControlInput()) return;
      this.terminal.handlePointerWheel(ev.delta, ev.x, ev.y, ev);
    });

    this.screenControl.on("status_changed", () => {
      this.emit("changed");
    });

    this.collectors.on("system_updated", () => {
      if (this.store.getState().activePage === "performance") {
        this.scheduleDynamicFramePush(1200);
      }
      this.emit("changed");
    });

    this.collectors.on("quotas_updated", () => {
      if (this.store.getState().activePage === "quotas") {
        this.scheduleDynamicFramePush(1000);
      }
      this.emit("changed");
    });

    this.lifecycle.on("lifecycle", (evt: LifecycleEvent) => {
      void this.handleLifecycleEvent(evt);
    });

    if (this.collectorsEnabled) {
      this.collectors.start();
    }
    if (this.autoConnectEnabled) {
      this.startAutoReconnectLoop();
    }
    if (options.enableLifecycle) {
      void this.lifecycle.start(options.installConsoleSignals !== false, {
        enableTray: Boolean(options.enableTray),
        primaryWindow: options.primaryWindow,
      }).then(() => this.syncTrayTooltip());
      void this.screenControl.start().catch(() => {});
    }
  }

  private syncTrayTooltip(): void {
    const label =
      this.activeTransport === "usb"
        ? `USB (${this.connectedPort})`
        : "离线";
    this.lifecycle.updateTrayState({
      muted: this.voice.getStatus().muted,
      transportLabel: label,
    });
  }

  private startAutoReconnectLoop(): void {
    if (this.reconnectTimer || this.lifecyclePaused) return;
    this.reconnectTimer = setInterval(() => {
      void this.tryAutoConnectBoundDevice();
    }, 1000);
    this.reconnectTimer.unref?.();
  }

  private stopAutoReconnectLoop(): void {
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleDynamicFramePush(minIntervalMs: number): void {
    if (!this.link || this.lifecyclePaused) return;
    const elapsed = Date.now() - this.lastDynamicPushAt;
    if (elapsed >= minIntervalMs) {
      void this.pushCurrentFrame(false);
      return;
    }
    if (this.dynamicPushPending) return;
    this.dynamicPushPending = true;
    this.dynamicPushTimer = setTimeout(() => {
      this.dynamicPushPending = false;
      this.dynamicPushTimer = null;
      if (this.link && !this.lifecyclePaused) {
        void this.pushCurrentFrame(false);
      }
    }, minIntervalMs - elapsed);
    this.dynamicPushTimer.unref?.();
  }

  private clearTerminalPump(): void {
    if (this.terminalPumpTimer) {
      clearTimeout(this.terminalPumpTimer);
      this.terminalPumpTimer = null;
    }
  }

  /**
   * High-throughput flow-controlled terminal frame pacer (M2 ≥15 FPS sustained scroll).
   * Strictly inactive whenever activePage !== "terminal" (DEVELOPMENT_PLAN.md §4.2).
   */
  public pumpTerminalFrame(force = false): void {
    if (!this.link || this.lifecyclePaused || this.switchingToWorkMode || this.voice.isVoiceActive()) return;
    if (this.store.getState().activePage !== "terminal") return;
    if (!force && !this.terminal.isDirty()) return;

    // Release stale in-flight counter if frame_done didn't arrive within 160ms
    if (this.inFlightDisplayFrames >= 2 && Date.now() - this.lastTerminalSendMs > 160) {
      this.inFlightDisplayFrames = 0;
    }

    if (this.inFlightDisplayFrames >= 2) {
      if (!this.terminalPumpTimer) {
        this.terminalPumpTimer = setTimeout(() => {
          this.terminalPumpTimer = null;
          this.pumpTerminalFrame(false);
        }, 12);
        this.terminalPumpTimer.unref?.();
      }
      return;
    }

    const st = this.store.getState();
    const frame = this.terminal.renderFrame(st.theme, true, false, "USB", st.layouts.terminal);
    const crc = crc32IsoHdlc(frame.fb);
    if (!force && crc === this.lastPushedFrameCrc) return;

    this.lastPushedFrameCrc = crc;
    this.lastTerminalSendMs = Date.now();
    this.inFlightDisplayFrames += 1;
    const sent = this.link.sendDisplayFrame(frame.fb, true);
    void sent.written.catch(() => {
      this.inFlightDisplayFrames = Math.max(0, this.inFlightDisplayFrames - 1);
    });
  }

  private async handleLifecycleEvent(evt: LifecycleEvent): Promise<void> {
    if (evt.type === "query_end_session") {
      // Fast pause of new jobs/reconnects while Windows checks shutdown readiness
      this.lifecyclePaused = true;
      this.screenControl.exitCapture("query_end_session", true);
      this.stopAutoReconnectLoop();
      this.collectors.pause();
      this.emit("lifecycle", evt);
      return;
    }

    if (evt.type === "end_session_cancelled") {
      // User cancelled shutdown: cleanly resume the single set of collectors & reconnect loop
      this.lifecyclePaused = false;
      if (this.collectorsEnabled) this.collectors.resume();
      if (this.autoConnectEnabled) this.startAutoReconnectLoop();
      this.emit("lifecycle", evt);
      return;
    }

    if (evt.type === "end_session_confirmed" || evt.type === "console_ctrl") {
      this.lifecyclePaused = true;
      this.screenControl.exitCapture(evt.type, true);
      this.emit("lifecycle", evt);
      await this.shutdown();
      this.emit("shutdown_requested", evt);
      return;
    }

    if (evt.type === "power_suspend") {
      // Pause collectors, end active voice session cleanly, release USB gracefully
      this.lifecyclePaused = true;
      this.screenControl.exitCapture("power_suspend", true);
      this.stopAutoReconnectLoop();
      this.collectors.pause();
      await this.voice.hangup("power_suspend").catch(() => {});
      await this.dropActiveLink(true);
      this.emit("lifecycle", evt);
      return;
    }

    if (evt.type === "power_resume") {
      // Resume single collector set & re-enumerate USB/Wi-Fi cleanly (never auto-open paid voice sessions!)
      this.lifecyclePaused = false;
      if (this.collectorsEnabled) this.collectors.resume();
      if (this.autoConnectEnabled) {
        this.startAutoReconnectLoop();
        void this.tryAutoConnectBoundDevice();
      }
      this.emit("lifecycle", evt);
      return;
    }

    if (evt.type === "tray_toggle_mute") {
      const nextMuted = !this.voice.getStatus().muted;
      await this.voice.setMuted(nextMuted);
      this.store.setVoiceSettings(this.voice.getSettings());
      this.syncTrayTooltip();
      this.emit("lifecycle", evt);
      this.emit("changed");
      return;
    }

    if (evt.type === "tray_open_console") {
      this.emit("lifecycle", evt);
      this.emit("open_console_requested");
      return;
    }

    if (evt.type === "tray_restart") {
      this.emit("lifecycle", evt);
      this.emit("restart_requested");
      return;
    }

    if (evt.type === "tray_exit") {
      this.lifecyclePaused = true;
      this.emit("lifecycle", evt);
      await this.shutdown();
      this.emit("shutdown_requested", evt);
      return;
    }
  }

  private parseTelemetryMessage(msg: Record<string, unknown>): BoardTelemetrySnapshot {
    const shtc3Valid = msg["shtc3_valid"] === true;
    const tempRawC = typeof msg["temp_raw_c"] === "number" ? msg["temp_raw_c"] : null;
    const tempC = typeof msg["temp_c"] === "number" ? msg["temp_c"] : null;
    const offsetC =
      typeof msg["shtc3_offset_c"] === "number"
        ? msg["shtc3_offset_c"]
        : this.store.getState().shtc3TempOffsetC;
    const humidityPct = typeof msg["humidity_pct"] === "number" ? msg["humidity_pct"] : null;
    const rtcValid = msg["rtc_valid"] === true;
    const rtcTime = typeof msg["rtc_time"] === "string" ? msg["rtc_time"] : null;

    return {
      receivedAt: Date.now(),
      shtc3Valid,
      tempRawC,
      tempC,
      shtc3OffsetC: offsetC,
      humidityPct,
      rtcValid,
      rtcTime,
    };
  }

  async tryAutoConnectBoundDevice(): Promise<void> {
    if (this.connecting || this.lifecyclePaused || this.link) return;

    const st = this.store.getState();
    const bound = st.boundDevice;
    if (!bound) return; // Never blind-write to unbound ports!

    this.connecting = true;
    try {
      const ports = await listEsp32S3Ports().catch(() => []);
      const ordered = [...ports].sort((a, b) =>
        a.path === bound.portHint ? -1 : b.path === bound.portHint ? 1 : 0,
      );
      for (const p of ordered) {
        if (this.lifecyclePaused) return;
        const candidate = new UsbSerialLink();
        try {
          const ack = await candidate.openAndHandshake(p.path, 2500);
          if (ack.device_id === bound.deviceId) {
            await this.attachActiveLink(candidate, p.path, ack.device_id, ack.model);
            return;
          }
          await candidate.close(false);
        } catch {
          await candidate.close(false).catch(() => {});
        }
      }
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Queries live board diagnostics (DRAM/PSRAM heap, display & audio counters).
   */
  async getBoardDiagnostics(): Promise<{
    ok: boolean;
    stats?: Record<string, unknown>;
    error?: string;
  }> {
    if (!this.link) {
      return { ok: false, error: "设备未连接" };
    }
    try {
      const ack = await this.link.sendCtrlRequest(
        { type: "m0_get_stats", link_id: this.link.linkId },
        3000,
        1,
      );
      return { ok: true, stats: ack };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Attaches the active USB DeviceLink, cleanly revoking any previous link first.
   */
  public async attachActiveLink(
    link: DeviceLink,
    endpointLabel: string,
    deviceId: string,
    model?: string,
  ): Promise<void> {
    if (this.link && this.link !== link) {
      const old = this.link;
      this.link = null;
      this.activeTransport = null;
      await this.voice.handleLinkDisconnected().catch(() => {});
      await old.close(false).catch(() => {});
    }

    this.link = link;
    this.activeTransport = link.transport;
    this.connectedPort = endpointLabel;
    this.connectedDeviceId = deviceId;
    this.lastInputEventId = 0;
    this.lastPushedFrameCrc = -1;
    this.inFlightDisplayFrames = 0;
    this.store.bindDevice(deviceId, endpointLabel, model);
    this.syncTrayTooltip();

    link.on("frame_done", (evt: FrameDoneEvent) => {
      if (this.link !== link) return;
      this.inFlightDisplayFrames = Math.max(0, this.inFlightDisplayFrames - 1);
      this.emit("frame_done", evt);
      if (this.store.getState().activePage === "terminal" && this.terminal.isDirty()) {
        this.pumpTerminalFrame(false);
      }
    });

    link.on("telemetry", (msg: Record<string, unknown>) => {
      if (this.link !== link) return;
      this.telemetryRaw = msg;
      this.boardTelemetry = this.parseTelemetryMessage(msg);
      const { activePage, layouts } = this.store.getState();
      if (activePage === "performance" || (activePage === "skills" && layouts.skills.fields.includes("telemetry"))) {
        this.scheduleDynamicFramePush(1200);
      }
      this.emit("changed");
    });

    link.on("input", (evt: Record<string, unknown>) => {
      if (this.link !== link) return;
      void this.handleBoardInput(evt);
    });

    link.on("audio_up", (frame: DecodedFrame) => {
      if (this.link !== link) return;
      this.voice.handleBoardAudioUp(frame);
    });

    link.on("ctrl", (msg: Record<string, unknown>) => {
      if (this.link !== link) return;
      const t = msg["type"];
      if (t === "playback_progress" || t === "playback_done" || t === "playback_stopped") {
        this.voice.handleBoardControl(msg);
      }
    });

    link.on("heartbeat_timeout", () => {
      if (this.link !== link) return;
      void this.voice.handleLinkDisconnected();
      void this.dropActiveLink(false);
    });

    link.on("disconnected", () => {
      if (this.link === link) {
        this.screenControl.exitCapture("device_disconnected", true);
        this.link = null;
        this.activeTransport = null;
        this.connectedPort = "";
        this.connectedDeviceId = "";
        this.lastPushedFrameCrc = -1;
        this.syncTrayTooltip();
        void this.voice.handleLinkDisconnected();
        this.emit("changed");
      }
    });

    // Send time_sync and configured SHTC3 offset, enter work mode, and immediately push first frame
    const now = new Date();
    const offsetC = this.store.getState().shtc3TempOffsetC;
    void link
      .sendCtrlRequest(
        {
          type: "time_sync",
          link_id: link.linkId,
          year: now.getFullYear(),
          month: now.getMonth() + 1,
          day: now.getDate(),
          hour: now.getHours(),
          minute: now.getMinutes(),
          second: now.getSeconds(),
        },
        2000,
      )
      .then((ack) => {
        if (ack["ok"] === true && typeof ack["rtc_time"] === "string") {
          this.boardTelemetry = {
            ...(this.boardTelemetry ?? {
              receivedAt: Date.now(),
              shtc3Valid: false,
              tempRawC: null,
              tempC: null,
              shtc3OffsetC: offsetC,
              humidityPct: null,
              rtcValid: true,
              rtcTime: null,
            }),
            receivedAt: Date.now(),
            rtcValid: true,
            rtcTime: ack["rtc_time"],
          };
        }
      })
      .catch(() => {});

    void link
      .sendCtrlRequest(
        {
          type: "sensor_config",
          link_id: link.linkId,
          shtc3_offset_c: offsetC,
        },
        2000,
      )
      .then((ack) => {
        if (ack["ok"] === true && ack["shtc3_valid"] === true) {
          this.boardTelemetry = {
            ...(this.boardTelemetry ?? {
              receivedAt: Date.now(),
              shtc3Valid: true,
              tempRawC: null,
              tempC: null,
              shtc3OffsetC: offsetC,
              humidityPct: null,
              rtcValid: false,
              rtcTime: null,
            }),
            receivedAt: Date.now(),
            shtc3Valid: true,
            shtc3OffsetC: typeof ack["shtc3_offset_c"] === "number" ? ack["shtc3_offset_c"] : offsetC,
            tempRawC: typeof ack["temp_raw_c"] === "number" ? ack["temp_raw_c"] : null,
            tempC: typeof ack["temp_c"] === "number" ? ack["temp_c"] : null,
            humidityPct: typeof ack["humidity_pct"] === "number" ? ack["humidity_pct"] : null,
          };
          if (this.store.getState().activePage === "performance") {
            void this.pushCurrentFrame(false);
          }
        }
      })
      .catch(() => {});

    this.modeId += 1;
    await link.setMode("work", this.modeId);
    await this.pushCurrentFrame(true);

    // Auto-sync pending changes ONLY to the originally bound device!
    const summary = this.store.getSyncSummary();
    if (summary.pendingSync && !summary.exceedsLimit) {
      void this.syncSkillsNow().catch(() => {});
    }
    void this.voice.handleLinkConnected().catch(() => {});
    this.emit("changed");
  }

  private async dropActiveLink(sendBye = false): Promise<void> {
    this.screenControl.exitCapture("device_disconnected", false);
    const old = this.link;
    this.link = null;
    this.activeTransport = null;
    this.connectedPort = "";
    this.connectedDeviceId = "";
    this.lastPushedFrameCrc = -1;
    this.syncTrayTooltip();
    if (old) {
      await old.close(sendBye).catch(() => {});
    }
    this.emit("changed");
  }

  async bindAndConnect(portPath: string): Promise<{ deviceId: string; model: string }> {
    await this.dropActiveLink(false);
    const candidate = new UsbSerialLink();
    const ack = await candidate.openAndHandshake(portPath, 4000);
    await this.attachActiveLink(candidate, portPath, ack.device_id, ack.model);
    return { deviceId: ack.device_id, model: ack.model };
  }

  async unbindDevice(): Promise<void> {
    await this.dropActiveLink(true);
    this.store.unbindDevice();
    this.emit("changed");
  }

  async setActivePage(page: WorkPageId, position?: SkillPosition): Promise<void> {
    if (page !== "terminal") {
      this.screenControl.exitCapture("left_terminal_page", true);
    }
    this.clearTerminalPump();
    this.inFlightDisplayFrames = 0;
    this.store.setActivePage(page, position);
    if (this.link) {
      this.modeId += 1;
      await this.link.setMode("work", this.modeId).catch(() => {});
    }
    if (page === "terminal") {
      this.pumpTerminalFrame(true);
    } else {
      await this.pushCurrentFrame(true);
    }
    this.emit("changed");
  }

  updateTerminalSettings(patch: Partial<TerminalSettings>): TerminalSettings {
    const updated = this.terminal.updateSettings(patch);
    this.store.setTerminalSettings(updated);
    if (patch.screenControl) {
      this.screenControl.updateSettings(patch.screenControl);
    }
    if (updated.cwd) {
      this.piAgent.updateConfig({ workspaceDir: updated.cwd });
      this.voice.invalidatePendingConfirmations();
    }
    if (this.store.getState().activePage === "terminal") {
      this.pumpTerminalFrame(true);
    }
    this.emit("changed");
    return updated;
  }

  setWorkspaceDir(requestedDir: string): WorkspaceEnsureResult {
    const res = ensureWorkspaceReady(requestedDir);
    this.store.setWorkspaceDir(res.dir);
    this.terminal.updateSettings({ cwd: res.dir });
    this.piAgent.updateConfig({ workspaceDir: res.dir });
    this.voice.invalidatePendingConfirmations();
    this.emit("changed");
    return res;
  }

  async confirmVoiceAgentAction(
    pendingActionId: string,
    approve: boolean,
  ): Promise<{ ok: boolean; status: string; replyText?: string; error?: string }> {
    const res = await this.voice.confirmPendingActionByHuman(pendingActionId, approve);
    this.emit("changed");
    return res;
  }

  openWorkspaceInExplorer(): boolean {
    const ws = ensureWorkspaceReady(this.store.getState().workspaceDir);
    return openPathInExplorer(ws.dir);
  }

  updateScreenControlSettings(patch: Partial<ScreenControlSettings>): ScreenControlSettings {
    const next = this.screenControl.updateSettings(patch);
    const termSettings = this.terminal.updateSettings({ screenControl: next });
    this.store.setTerminalSettings(termSettings);
    this.emit("changed");
    return next;
  }

  setScreenControlCaptured(capture: boolean): boolean {
    if (capture) {
      return this.screenControl.enterCapture("web");
    }
    this.screenControl.exitCapture("web_release", true);
    return true;
  }

  matchSkills(query: string, topK = 3) {
    return this.skillMatcher.match(query, topK);
  }

  /**
   * Unified interactive keyboard/mouse handler for the authenticated local Web console preview.
   */
  handleWebTerminalEvent(msg: Record<string, unknown>): { copiedText?: string } {
    const type = typeof msg["type"] === "string" ? msg["type"] : "";
    if (!this.terminal.getStatus().running) {
      this.terminal.start();
    }
    if (this.store.getState().activePage !== "terminal") {
      void this.setActivePage("terminal").catch(() => {});
    }

    if (type === "terminal_key") {
      this.terminal.handleInteractiveKey(
        {
          key: typeof msg["key"] === "string" ? msg["key"] : undefined,
          ctrl: msg["ctrl"] === true,
          alt: msg["alt"] === true,
          shift: msg["shift"] === true,
        },
        false,
      );
      return {};
    }
    if (type === "terminal_text") {
      const text = typeof msg["text"] === "string" ? msg["text"].slice(0, 4096) : "";
      if (text) this.terminal.writeFromConsole(text);
      return {};
    }
    if (type === "terminal_paste") {
      const text = typeof msg["text"] === "string" ? msg["text"].slice(0, 16384) : "";
      if (text) this.terminal.pasteText(text);
      return {};
    }
    if (type === "terminal_mouse") {
      const action = typeof msg["action"] === "string" ? msg["action"] : "move";
      const x = Number(msg["x"] ?? 0);
      const y = Number(msg["y"] ?? 0);
      const mods = {
        ctrl: msg["ctrl"] === true,
        alt: msg["alt"] === true,
        shift: msg["shift"] === true,
      };
      if (action === "move") {
        this.terminal.handlePointerMove(x, y, mods);
        return {};
      }
      const b = Number(msg["button"] ?? 0);
      const button: 0 | 1 | 2 = b === 1 ? 1 : b === 2 ? 2 : 0;
      const res = this.terminal.handlePointerButton(
        button,
        action === "release" ? "release" : "press",
        x,
        y,
        mods,
      );
      if (res.copiedText) {
        writeWindowsClipboardText(res.copiedText);
      } else if (res.requestPaste) {
        const clip = readWindowsClipboardText();
        if (clip) this.terminal.pasteText(clip);
      }
      return res.copiedText ? { copiedText: res.copiedText } : {};
    }
    if (type === "terminal_wheel") {
      this.terminal.handlePointerWheel(
        Number(msg["delta"] ?? 0),
        Number(msg["x"] ?? 0),
        Number(msg["y"] ?? 0),
        {
          ctrl: msg["ctrl"] === true,
          alt: msg["alt"] === true,
          shift: msg["shift"] === true,
        },
      );
      return {};
    }
    return {};
  }

  updateVoiceSettings(patch: Partial<VoiceSettings>): VoiceSettings {
    const updated = this.voice.updateSettings(patch);
    this.store.setVoiceSettings(updated);
    this.emit("changed");
    return updated;
  }

  async updateKwsConfig(
    patch: Partial<KwsSettings>,
  ): Promise<{ ok: boolean; errors: string[]; settings: VoiceSettings }> {
    const res = await this.voice.updateKwsConfig(patch);
    if (res.ok) {
      this.store.setVoiceSettings(res.settings);
    }
    this.emit("changed");
    return res;
  }

  getActiveLink(): DeviceLink | null {
    return this.link;
  }

  getActiveTransport(): LinkTransportType | null {
    return this.activeTransport;
  }

  upsertCustomBalance(
    cfg: CustomBalanceAdapterConfig,
    apiKey?: string,
  ): { ok: boolean; error?: string } {
    const res = this.collectors.customBalances.upsertAdapter(cfg, apiKey);
    if (res.ok) {
      this.store.setCustomBalances(this.collectors.customBalances.getConfigs());
      this.emit("changed");
    }
    return { ok: res.ok, error: res.error };
  }

  removeCustomBalance(id: string): boolean {
    const ok = this.collectors.customBalances.removeAdapter(id);
    if (ok) {
      this.store.setCustomBalances(this.collectors.customBalances.getConfigs());
      this.emit("changed");
    }
    return ok;
  }

  setMossMcpAuth(token: string, endpointUrl?: string): { ok: boolean; error?: string } {
    const res = this.collectors.mossMcp.setAuthorization(token, endpointUrl);
    if (res.ok && endpointUrl?.trim()) {
      this.store.setMossMcpEndpoint(endpointUrl.trim());
    }
    this.emit("changed");
    return res;
  }

  clearMossMcpAuth(): void {
    this.collectors.mossMcp.clearAuthorization();
    this.emit("changed");
  }

  getAutoStartStatus(): AutoStartStatus {
    return this.autoStart.getStatus();
  }

  setAutoStartEnabled(enabled: boolean): AutoStartStatus {
    const st = this.autoStart.setEnabled(enabled);
    this.emit("changed");
    return st;
  }

  async cycleActivePage(): Promise<WorkPageId> {
    const cur = this.store.getState().activePage;
    const idx = DELIVERED_PAGES.indexOf(cur);
    const next = DELIVERED_PAGES[(idx + 1) % DELIVERED_PAGES.length]!;
    await this.setActivePage(next);
    return next;
  }

  async setShtc3TempOffset(offsetC: number): Promise<void> {
    this.store.setShtc3TempOffset(offsetC);
    const clamped = this.store.getState().shtc3TempOffsetC;
    if (this.link) {
      try {
        const ack = await this.link.sendCtrlRequest(
          {
            type: "sensor_config",
            link_id: this.link.linkId,
            shtc3_offset_c: clamped,
          },
          2000,
        );
        if (ack["ok"] === true && ack["shtc3_valid"] === true) {
          this.boardTelemetry = {
            ...(this.boardTelemetry ?? {
              receivedAt: Date.now(),
              shtc3Valid: true,
              tempRawC: null,
              tempC: null,
              shtc3OffsetC: clamped,
              humidityPct: null,
              rtcValid: false,
              rtcTime: null,
            }),
            receivedAt: Date.now(),
            shtc3Valid: true,
            shtc3OffsetC: clamped,
            tempRawC: typeof ack["temp_raw_c"] === "number" ? ack["temp_raw_c"] : null,
            tempC: typeof ack["temp_c"] === "number" ? ack["temp_c"] : null,
            humidityPct: typeof ack["humidity_pct"] === "number" ? ack["humidity_pct"] : null,
          };
        }
      } catch {
        // Ignore if board is older firmware without sensor_config
      }
    }
    await this.pushCurrentFrame(true);
    this.emit("changed");
  }

  setBoardTelemetryForTest(tel: BoardTelemetrySnapshot | null): void {
    this.boardTelemetry = tel;
    this.emit("changed");
  }

  public async handleBoardInput(evt: Record<string, unknown>): Promise<void> {
    // Reject input events from stale connections or mismatched pages (Section 4.1 & 6 M2)
    if (this.link && typeof evt["link_id"] === "string" && evt["link_id"] !== this.link.linkId) {
      return;
    }
    if (typeof evt["mode_id"] === "number" && this.modeId > 0 && evt["mode_id"] !== this.modeId) {
      return;
    }
    const eventId = typeof evt["event_id"] === "number" ? evt["event_id"] : 0;
    if (eventId > 0 && eventId <= this.lastInputEventId) return;
    this.lastInputEventId = eventId;

    const gesture = typeof evt["gesture"] === "string" ? evt["gesture"] : "";
    const st = this.store.getState();

    // Section 4.3 Voice Overlay gesture table:
    //  - KEY short / BOOT short / CHORD -> hangup & return to previous work page
    //  - KEY long / BOOT double / BOOT long -> ignored while in voice overlay
    if (this.voice.isVoiceActive()) {
      if (
        gesture === "key_short" ||
        gesture === "boot_short" ||
        gesture.startsWith("chord_")
      ) {
        await this.voice.hangup(`board_${gesture}`);
      }
      return;
    }

    // Long press BOOT on any work page -> manual voice wake (Section 4.3)
    if (gesture === "boot_long") {
      await this.voice.wake("boot_long");
      return;
    }

    // Short press KEY cycles delivered pages: Skill -> Quotas -> Performance -> Terminal -> Skill
    if (gesture === "key_short") {
      await this.cycleActivePage();
      return;
    }

    // Long press KEY toggles ASCII / Card theme on any work page
    if (gesture === "key_long") {
      this.store.toggleTheme();
      if (st.activePage === "terminal") {
        this.pumpTerminalFrame(true);
      } else {
        await this.pushCurrentFrame(true);
      }
      this.emit("changed");
      return;
    }

    if (gesture === "boot_short") {
      if (st.activePage === "skills") {
        const grp = st.groups[st.activeGroupIndex];
        const pageCount = Math.max(1, Math.ceil((grp?.items.length ?? 0) / ITEMS_PER_PAGE));
        const nextPage = (st.activePageIndex + 1) % pageCount;
        this.store.setNavigation(st.activeGroupIndex, nextPage);
        await this.pushCurrentFrame(true);
        this.emit("changed");
      } else if (st.activePage === "terminal") {
        this.terminal.handleBoardBootShort({
          linkId: this.link?.linkId ?? "offline",
          eventId,
        });
        this.pumpTerminalFrame(true);
        this.emit("changed");
      } else {
        await this.collectors.refreshAll();
        await this.pushCurrentFrame(true);
        this.emit("changed");
      }
      return;
    }

    if (gesture === "boot_double") {
      // Section 4.3 & 6 M2: double-click BOOT switches Skill group; other pages NEVER execute commands
      if (st.activePage === "skills") {
        const groupCount = Math.max(1, st.groups.length);
        const nextGroup = (st.activeGroupIndex + 1) % groupCount;
        this.store.setNavigation(nextGroup, 0);
        await this.pushCurrentFrame(true);
        this.emit("changed");
      }
      return;
    }
  }

  discoverSkills(): DiscoveredSkill[] {
    this.skillMatcher.invalidate();
    return this.skillMatcher.getCatalog(true);
  }

  setCustomScanDirs(dirs: string[]): void {
    this.store.setCustomScanDirs(dirs);
    this.skillMatcher.invalidate();
    this.emit("changed");
  }

  async updateGroups(groups: SkillGroup[]): Promise<void> {
    this.store.updateGroups(groups);
    await this.pushCurrentFrame(true);
    this.emit("changed");
  }

  async setTheme(theme: ThemeId): Promise<void> {
    this.store.setTheme(theme);
    await this.pushCurrentFrame(true);
    this.emit("changed");
  }

  async setPageLayout(page: WorkPageId, layout: PageLayout): Promise<void> {
    this.store.setPageLayout(page, layout);
    if (this.store.getState().activePage === page) await this.pushCurrentFrame(true);
    this.emit("changed");
  }

  async navigate(groupIndex: number, pageIndex: number): Promise<void> {
    this.store.setNavigation(groupIndex, pageIndex);
    await this.pushCurrentFrame(true);
    this.emit("changed");
  }

  renderSkillPreview(st = this.store.getState()): RenderedSkillPage {
    const sync = this.store.getSyncSummary();
    let tempText: string | undefined;
    if (this.boardTelemetry?.shtc3Valid && this.boardTelemetry.tempC !== null) {
      tempText = `${this.boardTelemetry.tempC.toFixed(1)}°C`;
    }
    return renderSkillPage(
      st,
      {
        connected: this.link !== null,
        transportLabel: "USB",
        tempText,
        syncPending: sync.pendingSync,
      },
      getOfflineGlyphSet(),
    );
  }

  renderCurrentPreview(overridePage?: WorkPageId, draft?: PageLayout, position?: SkillPosition): RenderedActivePreview {
    const st = this.store.getState();
    const page = overridePage ?? st.activePage;
    // getState returns a clone. Never persist a preview or send it to USB.
    if (draft) st.layouts[page] = draft;
    if (page === "skills" && position) {
      st.activeGroupIndex = position.groupIndex;
      st.activePageIndex = position.pageIndex;
    }
    const transportLabel = "USB" as const;
    if (page === "quotas") {
      const rendered = renderQuotasPage(
        this.collectors.getQuotasSnapshot(),
        st.theme,
        this.link !== null,
        transportLabel,
        st.layouts.quotas,
      );
      return {
        page: "quotas",
        fb: rendered.fb,
        png: rendered.png,
        theme: rendered.theme,
        pageInfo: "2/4 额度",
        truncatedIds: [],
        missingOfflineChars: [],
      };
    }
    if (page === "performance") {
      const rendered = renderPerformancePage(
        this.collectors.getSystemSnapshot(),
        this.boardTelemetry,
        st.theme,
        this.link !== null,
        transportLabel,
        st.layouts.performance,
      );
      return {
        page: "performance",
        fb: rendered.fb,
        png: rendered.png,
        theme: rendered.theme,
        pageInfo: "3/4 性能",
        truncatedIds: [],
        missingOfflineChars: [],
      };
    }
    if (page === "terminal") {
      const rendered = this.terminal.renderFrame(st.theme, this.link !== null, true, transportLabel, st.layouts.terminal);
      const tSt = this.terminal.getStatus();
      return {
        page: "terminal",
        fb: rendered.fb,
        png: rendered.png,
        theme: st.theme,
        pageInfo: `4/4 终端 ${tSt.cols}x${tSt.rows}`,
        truncatedIds: [],
        missingOfflineChars: [],
      };
    }
    const skill = this.renderSkillPreview(st);
    return {
      page: "skills",
      fb: skill.fb,
      png: skill.png,
      theme: skill.theme,
      pageInfo: `${skill.pageIndex + 1}/${skill.pageCount}`,
      truncatedIds: skill.truncatedIds,
      missingOfflineChars: skill.missingOfflineChars,
    };
  }

  async pushCurrentFrame(force = false): Promise<void> {
    if (!this.link || this.switchingToWorkMode || this.voice.isVoiceActive()) return;
    const rendered = this.renderCurrentPreview();
    const crc = crc32IsoHdlc(rendered.fb);
    // Section 7.2: only push frames when visual content actually changed unless forced
    if (!force && crc === this.lastPushedFrameCrc) return;
    this.lastPushedFrameCrc = crc;
    this.lastDynamicPushAt = Date.now();
    const sent = this.link.sendDisplayFrame(rendered.fb, true);
    await sent.written.catch(() => {});
  }

  async syncSkillsNow(): Promise<SyncResult> {
    const st = this.store.getState();
    if (!this.link || !this.connectedDeviceId) {
      return {
        ok: false,
        alreadyUpToDate: false,
        version: st.skillsVersion,
        crc32: 0,
        totalBytes: 0,
        chunksSent: 0,
        error: "设备未连接，修改已保存到 PC，连接原绑定设备后可同步",
      };
    }
    const res = await syncSkillsToBoard(this.link, st);
    if (res.ok) {
      this.store.markDeviceConfirmed(this.connectedDeviceId, res.version, res.crc32);
      await this.pushCurrentFrame(true);
    } else {
      this.store.markDeviceSyncError(this.connectedDeviceId, res.error ?? "同步失败");
    }
    this.emit("changed");
    return res;
  }

  // Keep the CLI contract narrow. Never serialize the console's full settings or session state.
  getCliState() {
    const st = this.store.getState();
    return {
      version: st.skillsVersion, groups: st.groups, itemsPerPage: ITEMS_PER_PAGE,
      groupIndex: st.activeGroupIndex, pageIndex: st.activePageIndex,
      page: st.activePage, theme: st.theme, layouts: st.layouts,
      device: { connected: this.link !== null, transport: this.activeTransport ?? "offline", bound: !!st.boundDevice },
      sync: this.store.getSyncSummary(),
    };
  }

  getSnapshot() {
    return {
      state: this.store.getState(),
      syncSummary: this.store.getSyncSummary(),
      device: {
        connected: this.link !== null,
        transport: this.activeTransport ?? "offline",
        portPath: this.connectedPort,
        deviceId: this.connectedDeviceId,
        telemetry: this.telemetryRaw,
        boardTelemetry: this.boardTelemetry,
        ports: [] as DiscoveredDevice[],
      },
      system: {
        autoStart: this.autoStart.getStatus(),
        trayActive: this.lifecycle.isTrayActive(),
      },
      monitoring: {
        quotas: this.collectors.getQuotasSnapshot(),
        system: this.collectors.getSystemSnapshot(),
        health: this.collectors.getHealthSummary(),
        lifecyclePaused: this.lifecyclePaused,
      },
      terminal: this.terminal.getStatus(),
      screenControl: this.screenControl.getStatus(),
      voice: this.voice.getStatus(),
      mossUsage: {
        summary: this.mossUsage.getStatusSnapshot(this.voice.getStatus().state),
        sessions: this.mossUsage.getAllSessions().slice(0, 12),
      },
    };
  }

  async getSnapshotWithPorts() {
    const snap = this.getSnapshot();
    snap.device.ports = await listEsp32S3Ports().catch(() => []);
    return snap;
  }

  async shutdown(): Promise<void> {
    this.lifecyclePaused = true;
    this.stopAutoReconnectLoop();
    this.clearTerminalPump();
    if (this.dynamicPushTimer) {
      clearTimeout(this.dynamicPushTimer);
      this.dynamicPushTimer = null;
    }
    if (this.terminalNotifyTimer) {
      clearTimeout(this.terminalNotifyTimer);
      this.terminalNotifyTimer = null;
    }
    await this.screenControl.stop().catch(() => {});
    await this.voice.shutdown().catch(() => {});
    await this.piAgent.dispose().catch(() => {});
    await this.dropActiveLink(true);
    this.terminal.dispose();
    this.collectors.stop();
    await this.lifecycle.stop();
  }
}
