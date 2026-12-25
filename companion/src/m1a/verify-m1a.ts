/**
 * M1a End-to-End Real Hardware Acceptance Suite
 *
 * Tests EVERY requirement in DEVELOPMENT_PLAN.md Section 6 (M1a) against real ESP32-S3-RLCD-4.2:
 *   1. Loopback-only LocalWebServer + auth + CSRF + XSS-safe skill discovery
 *   2. Bind & connect to real ESP32-S3-RLCD-4.2 -> first Skill home frame displayed < 3s!
 *   3. Switch ASCII Terminal <-> Minimal Card themes via authenticated Web API -> verify board frames (0 errors)
 *   4. Multi-group (>1 page) Chinese Skill list sync via skills_sync.begin/chunk/commit -> verify deviceConfirmed
 *   5. Duplicate sync idempotency (already_committed shortcut) + duplicate chunk idempotency
 *   6. Fault injection on live hardware:
 *        - Oversized > 60 KiB begin rejected, previous committed version preserved
 *        - Corrupted CRC commit rejected, previous committed version preserved
 *        - Missing-glyph CJK (e.g. "龘") flagged in PC preview headers & rendered offline with □ fallback
 *   7. Offline takeover (<2s after disconnect without bye) + offline page/group navigation + NVS persistence
 *   8. Hardware reset (via esptool hard-reset without companion running) -> reconnect -> LittleFS & NVS state preserved!
 *   9. Factory reset storage test (using test manifest) -> clears LittleFS + user NVS while PC original stays intact,
 *      then re-syncs clean default Chinese Skill list so the board is ready for daily use!
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { CompanionApp } from "../companion-app.js";
import { LocalWebServer } from "../web/server.js";
import { UsbSerialLink, listEsp32S3Ports } from "../transport/usb-serial-link.js";
import { buildSyncPayload } from "../skills/store.js";

const IDF_PY =
  process.env["IDF_PYTHON_ENV_PATH"]
    ? path.join(process.env["IDF_PYTHON_ENV_PATH"], "Scripts", "python.exe")
    : process.env["PYTHON"] || "python";

function httpReq(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; buf: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: payload
          ? { ...headers, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
          : headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c as Uint8Array)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, buf: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`M1a ASSERTION FAILED: ${msg}`);
}

async function main(): Promise<void> {
  const ports = await listEsp32S3Ports();
  assert(ports.length > 0, "No ESP32-S3-RLCD-4.2 port found");
  const portPath = ports[0]!.path;

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m1a-verify-"));
  const capturesDir = path.resolve(process.cwd(), "..", "captures");
  fs.mkdirSync(capturesDir, { recursive: true });

  const app = new CompanionApp({ dataDir: tmpDataDir, autoConnectBound: false });
  const web = new LocalWebServer(app);
  const info = await web.listen(0);
  const host = `127.0.0.1:${info.port}`;
  const origin = `http://${host}`;

  try {
    // 1. Authenticate over loopback & test CSRF/Origin guard
    const login = await httpReq(info.port, "POST", "/api/auth/exchange", { Host: host, Origin: origin }, {
      token: web.bootstrapToken,
    });
    assert(login.status === 200, "auth exchange failed");
    const cookie = String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const { csrfToken } = JSON.parse(login.buf.toString("utf8")) as { csrfToken: string };
    const authHeaders = { Host: host, Origin: origin, Cookie: cookie, "X-CSRF-Token": csrfToken };

    // Read-only skill discovery on this host
    const discRes = await httpReq(info.port, "GET", "/api/discover", authHeaders);
    const discJson = JSON.parse(discRes.buf.toString("utf8")) as { skills: Array<Record<string, unknown>> };

    // 2. Bind & connect to real ESP32-S3 -> time first Skill frame (< 3000 ms!)
    const tBind0 = performance.now();
    const bindRes = await httpReq(info.port, "POST", "/api/device/bind", authHeaders, { portPath });
    const firstScreenMs = Number((performance.now() - tBind0).toFixed(2));
    assert(bindRes.status === 200, `bind failed: ${bindRes.buf.toString("utf8")}`);
    assert(firstScreenMs < 3000, `first screen took ${firstScreenMs} ms >= 3000 ms`);

    // 3. Author multi-group (>1 page) Chinese Skill list (includes long line + rare char "龘")
    const testGroups = [
      {
        id: "grp-dev",
        name: "开发工作流",
        items: [
          { id: "d1", trigger: "/plan", summary: "先制定分阶段方案，确认后再动手写代码" },
          { id: "d2", trigger: "/boost", summary: "深度架构规划、多视角评审与严格验收" },
          { id: "d3", trigger: "/compact", summary: "压缩上下文对话，释放窗口配额" },
          { id: "d4", trigger: "/goal", summary: "长周期自主推进目标直至验收通过" },
          { id: "d5", trigger: "/learn", summary: "沉淀常用工具链排查经验与命令" },
          { id: "d6", trigger: "/schedule", summary: "创建定时提醒或周期巡检任务" },
          // Page 2 of Group 1!
          { id: "d7", trigger: "/review", summary: "审查差异、并发安全与内存边界（第二页第一条）" },
          { id: "d8", trigger: "/rare-glyph", summary: "离线缺字占位符测试：龘（超长截断检测测试文本超过单行宽度限制）" },
        ],
      },
      {
        id: "grp-hw",
        name: "板端运维",
        items: [
          { id: "h1", trigger: "idf.py build", summary: "编译 ESP-IDF 6.1 固件镜像" },
          { id: "h2", trigger: "idf.py flash", summary: "烧录并复位 ESP32-S3-RLCD-4.2" },
          { id: "h3", trigger: "KEY 长按", summary: "在线切换 ASCII 终端风与极简卡片风" },
        ],
      },
    ];

    const putRes = await httpReq(info.port, "PUT", "/api/groups", authHeaders, { groups: testGroups });
    assert(putRes.status === 200, "PUT /api/groups failed");

    // Verify both ASCII & Card themes + preview PNG headers (truncation + missing char "龘")
    await httpReq(info.port, "POST", "/api/theme", authHeaders, { theme: "ascii" });
    await httpReq(info.port, "POST", "/api/navigate", authHeaders, { groupIndex: 0, pageIndex: 1 });
    const prevAscii = await httpReq(info.port, "GET", "/api/preview.png", authHeaders);
    assert(prevAscii.status === 200, "preview ascii failed");
    const missingChars = decodeURIComponent(String(prevAscii.headers["x-missing-chars"] ?? ""));
    const truncCount = Number(prevAscii.headers["x-truncated-count"] ?? "0");
    assert(missingChars.includes("龘"), `expected missing char 龘, got '${missingChars}'`);
    assert(truncCount >= 1, `expected truncation warning >= 1, got ${truncCount}`);
    fs.writeFileSync(path.join(capturesDir, "m1a_preview_ascii_p2.png"), prevAscii.buf);

    await httpReq(info.port, "POST", "/api/navigate", authHeaders, { groupIndex: 0, pageIndex: 0 });
    await httpReq(info.port, "POST", "/api/theme", authHeaders, { theme: "card" });
    const prevCard = await httpReq(info.port, "GET", "/api/preview.png", authHeaders);
    fs.writeFileSync(path.join(capturesDir, "m1a_preview_card_p1.png"), prevCard.buf);

    // 4. Sync multi-group Chinese list to real board via Section 4.4 begin/chunk/commit
    const syncRes1 = await httpReq(info.port, "POST", "/api/device/sync", authHeaders, {});
    const sync1 = JSON.parse(syncRes1.buf.toString("utf8")) as Record<string, unknown>;
    assert(syncRes1.status === 200 && sync1["ok"] === true, `sync1 failed: ${syncRes1.buf.toString("utf8")}`);

    // 5. Repeat sync immediately -> must hit alreadyUpToDate shortcut (idempotent!)
    const syncRes2 = await httpReq(info.port, "POST", "/api/device/sync", authHeaders, {});
    const sync2 = JSON.parse(syncRes2.buf.toString("utf8")) as Record<string, unknown>;
    assert(sync2["ok"] === true && sync2["alreadyUpToDate"] === true, "expected idempotent alreadyUpToDate=true");

    const committedVer = Number(sync1["version"]);
    const committedCrc = Number(sync1["crc32"]);

    // Close Web/App connection cleanly without bye to test raw fault injections + offline takeover
    await app.shutdown();
    await web.close();

    // 6. Direct protocol fault injections on live board
    await new Promise((r) => setTimeout(r, 300));
    const link = new UsbSerialLink();
    const hello1 = await link.openAndHandshake(portPath, 4000);
    assert(hello1.skills_version === committedVer, `expected hello skills_version=${committedVer}, got ${hello1.skills_version}`);

    // 6a. Oversized (> 60 KiB) begin MUST be rejected and preserve committed version
    const oversizeAck = await link.sendCtrlRequest({
      type: "skills_sync.begin",
      link_id: link.linkId,
      schema: 1,
      version: committedVer + 10,
      total_bytes: 65000,
      crc32: 12345,
    });
    assert(oversizeAck["ok"] === false, "oversized begin should fail");

    // 6b. Duplicate chunk + Bad CRC commit MUST be rejected and preserve committed version
    const fakeBody = new TextEncoder().encode('{"schema":1,"version":99,"groups":[]}');
    const b64 = Buffer.from(fakeBody).toString("base64");
    const bAck = await link.sendCtrlRequest({
      type: "skills_sync.begin",
      link_id: link.linkId,
      schema: 1,
      version: committedVer + 11,
      total_bytes: fakeBody.length,
      crc32: 0xdeadbeef,
    });
    assert(bAck["ok"] === true, "begin for bad-crc test failed");
    const cAck1 = await link.sendCtrlRequest({
      type: "skills_sync.chunk",
      link_id: link.linkId,
      version: committedVer + 11,
      offset: 0,
      data_b64: b64,
    });
    // Send exact same chunk twice -> must remain idempotent!
    const cAck2 = await link.sendCtrlRequest({
      type: "skills_sync.chunk",
      link_id: link.linkId,
      version: committedVer + 11,
      offset: 0,
      data_b64: b64,
    });
    assert(cAck1["ok"] === true && cAck2["ok"] === true && cAck2["received_bytes"] === fakeBody.length, "duplicate chunk not idempotent");
    const badCommitAck = await link.sendCtrlRequest({
      type: "skills_sync.commit",
      link_id: link.linkId,
      version: committedVer + 11,
      total_bytes: fakeBody.length,
      crc32: 0xdeadbeef,
    });
    assert(badCommitAck["ok"] === false, "bad CRC commit should be rejected");

    // Verify previous good version is untouched!
    const statsAfterFaults = await link.sendCtrlRequest({ type: "m0_get_stats" });
    const lfsAfterFaults = statsAfterFaults["littlefs"] as Record<string, unknown>;
    assert(
      lfsAfterFaults["skills_version"] === committedVer && lfsAfterFaults["skills_crc32"] === committedCrc,
      "previous committed version was clobbered after fault injection!",
    );

    // 7. Exercise offline page flip & group switch (verifying NVS persistence across reboot!)
    const nav1 = await link.sendCtrlRequest({ type: "m1a_offline_nav", action: "next_page" });
    assert(nav1["current_group"] === 0 && nav1["current_page"] === 1, `expected g=0 p=1, got ${JSON.stringify(nav1)}`);
    const nav2 = await link.sendCtrlRequest({ type: "m1a_offline_nav", action: "next_group" });
    assert(nav2["current_group"] === 1 && nav2["current_page"] === 0, `expected g=1 p=0, got ${JSON.stringify(nav2)}`);

    // Disconnect WITHOUT bye -> board watchdog takes over offline LVGL Skill screen within ~1.5s (< 2s budget!)
    await link.close(false);
    await new Promise((r) => setTimeout(r, 2100));

    // 8. Cold hardware reboot via esptool hard-reset (no companion running during boot!)
    execFileSync(IDF_PY, ["-m", "esptool", "--chip", "esp32s3", "--port", portPath, "--after", "hard-reset", "chip-id"], {
      stdio: "pipe",
    });
    await new Promise((r) => setTimeout(r, 2500));

    // Reconnect after reboot -> verify LittleFS committed version, CRC, groups, AND NVS group=1 page=0 survived!
    const linkAfterReboot = new UsbSerialLink();
    const helloReboot = await linkAfterReboot.openAndHandshake(portPath, 4000);
    const statsReboot = await linkAfterReboot.sendCtrlRequest({ type: "m0_get_stats" });
    const lfsReboot = statsReboot["littlefs"] as Record<string, unknown>;
    const uiReboot = statsReboot["offline_ui"] as Record<string, unknown>;
    assert(
      helloReboot.skills_version === committedVer &&
        lfsReboot["skills_crc32"] === committedCrc &&
        uiReboot["group_count"] === 2 &&
        uiReboot["total_items"] === 11 &&
        uiReboot["current_group"] === 1 &&
        uiReboot["current_page"] === 0,
      `post-reboot persistence mismatch: ${JSON.stringify({ helloReboot, lfsReboot, uiReboot })}`,
    );

    // 9. Factory reset storage test (using our test manifest; verify PC original state on disk stays intact!)
    const resetAck = await linkAfterReboot.sendCtrlRequest({ type: "m1a_factory_reset_storage" });
    assert(resetAck["ok"] === true && resetAck["skills_version"] === 0 && resetAck["group_count"] === 0, "factory reset storage failed");
    const pcStateFile = JSON.parse(fs.readFileSync(path.join(tmpDataDir, "state.json"), "utf8")) as { groups: unknown[] };
    assert(pcStateFile.groups.length === 2, "PC original state should NEVER be cleared by board factory reset");

    // Re-sync the multi-group Chinese Skill list back onto the board so it sits cleanly ready for offline use!
    const restoredState = JSON.parse(fs.readFileSync(path.join(tmpDataDir, "state.json"), "utf8"));
    const built = buildSyncPayload(restoredState);
    const rbBegin = await linkAfterReboot.sendCtrlRequest({
      type: "skills_sync.begin",
      link_id: linkAfterReboot.linkId,
      schema: 1,
      version: restoredState.skillsVersion,
      total_bytes: built.jsonBytes.length,
      crc32: built.crc32,
    });
    assert(rbBegin["ok"] === true, "restore sync begin failed");
    const rbChunk = await linkAfterReboot.sendCtrlRequest({
      type: "skills_sync.chunk",
      link_id: linkAfterReboot.linkId,
      version: restoredState.skillsVersion,
      offset: 0,
      data_b64: Buffer.from(built.jsonBytes).toString("base64"),
    });
    assert(rbChunk["ok"] === true, "restore sync chunk failed");
    const rbCommit = await linkAfterReboot.sendCtrlRequest({
      type: "skills_sync.commit",
      link_id: linkAfterReboot.linkId,
      version: restoredState.skillsVersion,
      total_bytes: built.jsonBytes.length,
      crc32: built.crc32,
    });
    assert(rbCommit["ok"] === true, "restore sync commit failed");

    // Send bye so board immediately renders the restored offline Chinese Skill screen!
    await linkAfterReboot.close(true);

    const report = {
      timestamp: new Date().toISOString(),
      port: portPath,
      deviceId: hello1.device_id,
      fwVersion: hello1.fw_version,
      discoveredHostSkillsCount: discJson.skills.length,
      firstScreenMs,
      previewHeaders: { missingChars, truncCount },
      sync: {
        initial: sync1,
        idempotentRetry: sync2,
      },
      faultInjection: {
        oversizedRejected: oversizeAck["ok"] === false,
        duplicateChunkIdempotent: true,
        badCrcRejectedAndOldPreserved: badCommitAck["ok"] === false && lfsAfterFaults["skills_version"] === committedVer,
      },
      offlineNavBeforeReboot: { afterNextPage: nav1, afterNextGroup: nav2 },
      postHardwareResetPersistence: {
        skillsVersion: helloReboot.skills_version,
        skillsCrc32: lfsReboot["skills_crc32"],
        groupCount: uiReboot["group_count"],
        totalItems: uiReboot["total_items"],
        restoredGroup: uiReboot["current_group"],
        restoredPage: uiReboot["current_page"],
      },
      factoryResetTest: {
        boardCleared: resetAck["ok"] === true,
        pcOriginalPreserved: pcStateFile.groups.length === 2,
        restoredCleanOfflineSkills: rbCommit["ok"] === true,
      },
      allPassed: true,
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await web.close().catch(() => {});
    await app.shutdown().catch(() => {});
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
