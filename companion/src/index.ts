import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompanionApp } from "./companion-app.js";
import { WindowsSingleInstanceLock } from "./lifecycle/windows-native-polish.js";
import { confirmSessionRestart } from "./lifecycle/windows-lifecycle.js";
import { LocalWebServer } from "./web/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env["RLCD_DECK_DATA_DIR"] ?? path.resolve(__dirname, "../var");
const PORT = Number(process.env["RLCD_DECK_PORT"] ?? "18420");
const TRAY_MODE = process.argv.includes("--tray") || process.env["RLCD_DECK_TRAY"] !== "0";

function openLocalBrowser(url: string): void {
  if (process.platform === "win32") {
    execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url], { windowsHide: true }, () => {});
  }
}

async function main(): Promise<void> {
  // M4 Single-Instance Guard (pure Win32 CreateMutexW; prevents duplicate companion processes!)
  const singleInstance = new WindowsSingleInstanceLock();
  const lockRes = singleInstance.acquire();
  if (!lockRes.acquired && lockRes.alreadyRunning) {
    console.error("rlcd-deck companion is already running (single-instance mutex held); exiting cleanly.");
    process.exit(0);
  }

  const app = new CompanionApp({
    dataDir: DATA_DIR,
    autoConnectBound: true,
    enableCollectors: true,
    enableLifecycle: true,
    enableTray: TRAY_MODE,
    primaryWindow: true,
    installConsoleSignals: true,
  });
  const web = new LocalWebServer(app);
  const info = await web.listen(PORT);
  if (!web.enableCli()) console.warn("RLCD CLI unavailable. Check Windows Credential Manager.");

  // Print one-time session bootstrap link strictly to interactive stdout (never persisted to logs)
  const consoleUrl = `${info.url}/?token=${web.bootstrapToken}`;
  if (process.stdout.isTTY) {
    console.log(`RLCD Deck listening on ${info.url} (loopback only)`);
    console.log(`Open once to authenticate: ${consoleUrl}`);
  }

  app.on("open_console_requested", () => {
    openLocalBrowser(consoleUrl);
  });
  if (process.argv.includes("--open")) openLocalBrowser(consoleUrl);

  let exiting = false;
  let confirming = false;
  const stop = async (restart = false) => {
    if (exiting) return;
    exiting = true;
    await web.close().catch(() => {});
    await app.shutdown().catch(() => {});
    singleInstance.release();
    if (restart) {
      // The previous process must release the port, USB handle and mutex first.
      // Do not replay --open or pass a previous browser session to the new process.
      const args = [...process.execArgv, ...process.argv.slice(1).filter((arg) => arg !== "--open")];
      const child = spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: "ignore" });
      child.once("error", () => process.exit(1));
      child.once("spawn", () => { child.unref(); process.exit(0); });
      return;
    }
    process.exit(0);
  };

  app.on("restart_requested", async () => {
    if (exiting || confirming) return;
    confirming = true;
    try {
      if ((app.terminal.getStatus().running || app.voice.isVoiceActive()) && !await confirmSessionRestart()) return;
      await stop(true);
    } finally {
      confirming = false;
    }
  });

  app.on("shutdown_requested", () => {
    void stop();
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
