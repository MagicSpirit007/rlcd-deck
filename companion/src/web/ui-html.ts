import { CONSOLE_CSS } from "./console-css.js";
import { icon, LAYOUT_PANEL, NAV, PREVIEW } from "./console-panels.js";
import { LAYOUT_EDITOR } from "./layout-editor.js";
import { ITEMS_PER_PAGE } from "../renderer/themes.js";
import { BOT_EMOTION_10_EFFECTS, BOT_EMOTION_39_STATES } from "../voice/types.js";

const EXPR_LABELS: Record<string, string> = {
  sleeping: "沉睡",
  waking: "唤醒",
  idle: "待机",
  listening: "聆听",
  thinking: "思考",
  searching: "检索",
  working: "工作",
  excited: "兴奋",
  surprised: "惊讶",
  suspicious: "怀疑",
  angry: "生气",
  drowsy: "犯困",
  happy: "开心",
  curious: "好奇",
  confused: "疑惑",
  bored: "无聊",
  proud: "骄傲",
  shy: "害羞",
  sad: "难过",
  laughing: "大笑",
  scared: "害怕",
  playful: "调皮",
  celebrate: "庆祝",
  orbit: "轨道",
  radar: "雷达",
  progress: "进度",
  spawning: "生成",
  humming: "哼唱",
  loading: "加载",
  dictating: "听写",
  writing: "书写",
  sending: "发送",
  receiving: "接收",
  uploading: "上传",
  notifying: "通知",
  alerting: "告警",
  dragging: "拖拽",
  bouncing: "弹跳",
  "powering-down": "休眠关机",
};

const FX_LABELS: Record<string, string> = {
  fireworks: "烟花",
  "spin-trail": "旋风轨迹",
  ripple: "波纹",
  shake: "抖动",
  sparkle: "星光",
  hearts: "爱心",
  shockwave: "冲击波",
  hop: "跳动",
  "spin-down": "旋落",
  "spin-cut": "旋切",
};

/**
 * Local Web Configuration Console HTML (served strictly on 127.0.0.1).
 * Security invariant: ZERO innerHTML with untrusted/scanned strings — every dynamic label
 * is rendered through DOM textContent to prevent XSS from malicious SKILL.md files.
 */
export function buildConsoleHtml(authenticated: boolean): string {
  const exprOptionsHtml = BOT_EMOTION_39_STATES.map((st) => {
    const zh = EXPR_LABELS[st] ? ` (${EXPR_LABELS[st]})` : "";
    const sel = st === "happy" ? " selected" : "";
    return `          <option value="${st}"${sel}>${st}${zh}</option>`;
  }).join("\n");

  const fxOptionsHtml = BOT_EMOTION_10_EFFECTS.map((fx) => {
    const zh = FX_LABELS[fx] ? ` (${FX_LABELS[fx]})` : "";
    return `          <option value="${fx}">${fx}${zh}</option>`;
  }).join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>RLCD Deck · 本地控制台</title>
  <link rel="icon" type="image/x-icon" href="/favicon.ico" />
  <style>${CONSOLE_CSS}</style>
</head>
<body>
  <header>
    <div class="wrap">
      <div class="top">
        <div class="brand">
          <img src="/favicon.ico" alt="" />
          <h1>RLCD Deck</h1>
          <span>本地控制台</span>
        </div>
        <div class="status">
          <span id="hdrWs">连接中</span>
          <span id="hdrLink">设备离线</span>
          <span class="sync">${icon("sync")}<span id="hdrSync">清单同步</span></span>
        </div>
      </div>
      <nav id="views" aria-label="控制台分区" ${authenticated ? "" : "hidden"}>${NAV}</nav>
    </div>
  </header>

  <form id="authGate" class="login-box" style="display:${authenticated ? "none" : "flex"}">
    <img src="/favicon.ico" alt="" />
    <h2>连接本地控制台</h2>
    <label class="muted" for="tokenInput">从 Windows 托盘打开 RLCD Deck 可直接进入。也可输入伴侣启动时显示的管理令牌。</label>
    <input id="tokenInput" type="password" placeholder="本机管理令牌" autocomplete="off" required />
    <button id="tokenBtn" class="primary" type="submit">验证并进入</button>
    <div id="authErr" role="alert" class="warn"></div>
  </form>

  <main id="appMain" class="grid" style="display:${authenticated ? "grid" : "none"}">
    ${PREVIEW}
    <div class="panels">
      ${LAYOUT_PANEL}
      <section class="card settings" data-panel="skills" hidden>
        <h2>
          <span>我的技能</span>
          <div class="row">
            <button id="btnSavePc" class="primary">保存到电脑</button>
            <button id="btnSyncDevice" class="primary">同步到设备</button>
          </div>
        </h2>
        <div id="groupTabs" class="tabs" role="group" aria-label="编辑命令分组"></div>
        <div class="row">
          <label class="muted" for="groupNameInput">分组名称</label>
          <input id="groupNameInput" type="text" maxlength="32" style="flex:1" />
          <button id="btnAddGroup">+ 新建分组</button>
          <button id="btnDelGroup" class="danger">删除分组</button>
        </div>
        <div id="skillEditorList" class="scroll"></div>
        <div class="row"><button id="btnAddManual">+ 添加条目</button><span id="payloadSizeLabel" class="mono muted"></span><span class="muted">拖动行首可排序</span></div>
        <div id="syncStatusBox" class="muted"></div>
      </section>
      <section class="card settings" data-panel="skills" hidden>
        <h2>
          <span>导入本机技能</span>
          <button id="btnRescan">重新扫描</button>
        </h2>
        <div class="row">
          <input id="discFilter" type="text" placeholder="过滤名称 / 来源 / 简介..." style="flex:1" />
        </div>
        <div class="row">
          <input id="customDirInput" type="text" placeholder="添加自选扫描目录..." style="flex:1" />
          <button id="btnAddDir">添加</button>
        </div>
        <div id="customDirsList" class="muted"></div>
        <div id="discList" class="scroll"></div>
      </section>
      <section class="card settings" data-panel="terminal" hidden>
        <h2>
          <span>终端</span>
          <div class="row">
            <button id="btnTermStart" class="primary">启动</button>
            <button id="btnTermRestart">重启</button>
            <button id="btnTermStop" class="danger">停止</button>
          </div>
        </h2>
        <div id="termStatus" class="muted"></div>
        <div class="row">
          <label class="muted">工作区</label>
          <input id="workspaceDirInput" type="text" class="mono" placeholder="D:\\RLCD-Workspace" style="flex:1" />
          <button id="btnSaveWorkspace">应用目录</button>
          <button id="btnOpenWorkspace">打开</button>
        </div>
        <div class="row">
          <select id="termProfile">
            <option value="pwsh">pwsh (Shell)</option>
            <option value="pi">pi (Agent)</option>
          </select>
          <select id="termFont">
            <option value="small">小字 (64×19)</option>
            <option value="medium">中字 (50×16)</option>
            <option value="large">大字 (44×13)</option>
          </select>
          <label class="muted"><input id="termInvert" type="checkbox" /> 反色</label>
        </div>
        <div class="row">
          <input id="termCmdInput" type="text" placeholder="输入命令后按回车或点发送（未启动时自动启动并切到第4页）" style="flex:1" />
          <button id="btnTermSend" class="primary">发送</button>
        </div>
        <h3>副屏控制</h3>
        <div class="row">
          <label class="muted"><input id="scEnableChk" type="checkbox" /> 副屏键鼠直控</label>
          <label class="muted" title="仅在当前已处于终端页时生效，避免在其他页面误触切走"><input id="scEdgeChk" type="checkbox" /> 边缘穿屏</label>
          <select id="scEdgeSel" title="RLCD 相对主屏的摆放方位">
            <option value="bottom">主屏下方</option>
            <option value="right">主屏右侧</option>
            <option value="left">主屏左侧</option>
          </select>
          <button id="btnScToggle" class="primary">立即接管</button>
        </div>
        <div class="row">
          <label class="muted">热键</label>
          <input id="scHotkeyInput" type="text" class="mono" style="width:120px" placeholder="Ctrl+Alt+Space" />
          <label class="muted">停留(ms)</label>
          <input id="scDwellInput" type="number" min="0" max="2000" step="20" style="width:60px" />
          <label class="muted">灵敏度</label>
          <input id="scSensInput" type="number" min="0.15" max="2.5" step="0.05" style="width:54px" />
          <button id="btnSaveSc">应用</button>
        </div>
        <div id="scStatusBox" class="muted"></div>
        <h3>按键预设</h3>
        <div class="row">
          <label class="muted"><input id="termBootPreset" type="checkbox" /> 允许右键(BOOT)短按触发预设</label>
          <select id="termPresetSel" style="flex:1"></select>
          <button id="btnDelPreset" class="danger">删</button>
        </div>
        <div class="row">
          <input id="presetLabelInput" type="text" placeholder="新预设名称 (如 git status)" style="width:150px" />
          <input id="presetSeqInput" type="text" class="mono" placeholder="发送序列 (支持 \\r \\x03 \\f)" style="flex:1" />
          <button id="btnAddPreset">+ 新增预设</button>
        </div>
      </section>
      <section class="card settings" data-panel="voice" hidden>
        <h2>
          <span>MOSS 语音</span>
          <div class="row">
            <button id="btnVoiceWake" class="primary">手动唤醒</button>
            <button id="btnVoiceHangup" class="danger">挂断/退出</button>
          </div>
        </h2>
        <div id="voiceStatusBox" class="muted"></div>
        <div id="mossUsageBox" class="muted"></div>
        <div id="piPendingBox" style="display:none;flex-direction:column;gap:4px;border:1px solid #c94;border-radius:6px;padding:6px;background:#fff8eb"></div>
        <div class="row">
          <input id="mossKeyInput" type="password" placeholder="MOSS API Key (仅存 Windows 凭证库)" style="flex:1" autocomplete="off" />
          <button id="btnSaveMossKey">保存凭证</button>
          <button id="btnClearMossKey" class="danger">清除</button>
        </div>
        <div class="row">
          <label class="muted"><input id="voiceMuteChk" type="checkbox" /> 静音 (立即停采停播)</label>
          <label class="muted">空闲(s)</label>
          <input id="voiceIdleInput" type="number" min="5" max="60" style="width:54px" />
          <label class="muted">音量(dB)</label>
          <input id="voiceVolInput" type="number" min="-24" max="6" step="1" style="width:56px" />
          <button id="btnSaveVoiceCfg">应用</button>
          <button id="btnMossReconcile">补查用量</button>
          <button id="btnClear402" class="danger" style="display:none">解除 402 锁定</button>
        </div>
        <div class="row">
          <label class="muted">表情皮肤</label>
          <select id="voiceSkinSel" style="flex:1">
            <option value="bot_emotion">BotEmotionLVGL (39态+10特效)</option>
            <option value="kawaii">Kawaii Face 皮肤 (39态+10特效)</option>
          </select>
          <label class="muted">AEC</label>
          <select id="voiceAecSel" title="回声消除强度（双讲实测调优）">
            <option value="0">0·标准</option>
            <option value="1">1·强抑回声</option>
            <option value="2">2·极强</option>
          </select>
        </div>
        <div class="row">
          <textarea id="voiceInstInput" rows="2" style="flex:1;font-size:12px" placeholder="MOSS 语音助手人设与表情引导提示词..."></textarea>
          <button id="btnSaveInst">存提示词</button>
        </div>
        <h3>表情预览</h3>
        <div class="row">
          <select id="exprPreviewSel" style="flex:1">
${exprOptionsHtml}
          </select>
          <select id="fxPreviewSel">
            <option value="">无特效</option>
${fxOptionsHtml}
          </select>
          <button id="btnPreviewExpr">预览表情</button>
        </div>
        <h3>本地唤醒词</h3>
        <div class="row">
          <label class="muted"><input id="kwsEnableChk" type="checkbox" /> 本地唤醒词 (待机无云连接，长按右键始终兜底)</label>
        </div>
        <div id="kwsStatusBox" class="muted"></div>
        <div class="row">
          <textarea id="kwsKeywordsInput" rows="3" style="flex:1;font-family:Consolas,monospace;font-size:12px" placeholder="每行一条中英文唤醒词，如：&#10;小墨小墨&#10;HEY MOSS"></textarea>
          <button id="btnHotReloadKws" class="primary">热更新唤醒词</button>
        </div>
        <div id="kwsErrBox" class="warn"></div>
      </section>
      <section class="card settings" data-panel="voice" hidden>
        <h2>Pi 语音代理</h2>
        <div class="row">
          <label class="muted"><input id="voiceAgentEnableChk" type="checkbox" /> 接入 Pi Coding Harness</label>
          <label class="muted" title="默认使用 --no-session 仅内存会话；勾选后写入数据目录 pi-voice-sessions，点重置会话可清除"><input id="voiceAgentPersistChk" type="checkbox" /> 保留会话记录</label>
          <select id="voiceAgentGuardSel" title="Pi 工具与 open_on_pc 代码级隔离策略">
            <option value="tiered">分级确认(高危操作须本地管理页确认)</option>
            <option value="strict">严格工作区隔离(仅工作区内读写/禁Shell、外链与应用)</option>
            <option value="yolo">原生直通(YOLO)</option>
          </select>
          <button id="btnPiReset">重置/清会话</button>
          <button id="btnPiAbort" class="danger">中止任务</button>
        </div>
        <div id="piAgentStatusBox" class="muted"></div>
        <div id="piAuditList" class="muted mono" style="max-height:92px;overflow:auto;border:1px solid #d7d7d0;border-radius:6px;padding:4px 6px;font-size:11px;background:#fafaf8"></div>
        <div class="row">
          <input id="skillMatchQueryInput" type="text" placeholder="测试自然语言 Skill 匹配（如：把中文去AI味 / 查英伟达财报）" style="flex:1" />
          <button id="btnTestSkillMatch">匹配 Skill</button>
        </div>
        <div id="skillMatchResultBox" class="muted" style="font-size:11px"></div>
      </section>
      <section class="card settings" data-panel="device" hidden>
        <h2>
          <span>USB 设备</span>
          <div class="row">
            <button id="btnBoardDiag">板端诊断</button>
            <button id="btnRefreshPorts">刷新串口</button>
          </div>
        </h2>
        <div class="row">
          <select id="portSelect" style="flex:1"></select>
          <button id="btnBind" class="primary">连接并绑定</button>
          <button id="btnUnbind" class="danger">解绑</button>
        </div>
        <div id="deviceInfo" class="muted"></div>
        <div id="boardDiagBox" class="muted mono"></div>
        <div class="row">
          <label class="muted">SHTC3 温度补偿 (°C)</label>
          <input id="tempOffsetInput" type="number" step="0.5" min="-15" max="15" style="width:84px" />
          <button id="btnSaveOffset">应用到板端</button>
        </div>
        <div class="row">
          <label class="muted"><input id="autoStartChk" type="checkbox" /> Windows 开机静默自启 (托盘模式，无弹窗)</label>
        </div>
      </section>
      <section class="card settings" data-panel="device" hidden>
        <h2>
          <span>监控与余额</span>
        </h2>
        <div id="monSummary" class="muted"></div>
        <div class="row">
          <input id="dsKeyInput" type="password" placeholder="DeepSeek API Key (存 Windows 凭证库)" style="flex:1" autocomplete="off" />
          <button id="btnSaveDsKey">保存凭证</button>
          <button id="btnClearDsKey" class="danger">清除</button>
        </div>
        <h3>自定义余额与 MOSS MCP</h3>
        <div id="m4ExtraBox" class="muted"></div>
        <div class="row">
          <input id="cbNameInput" type="text" placeholder="名称 (如 MyAPI)" style="width:110px" />
          <input id="cbUrlInput" type="text" placeholder="https://... 或 http://127.0.0.1:..." style="flex:1" />
        </div>
        <div class="row">
          <input id="cbPathInput" type="text" class="mono" placeholder="JSONPath (如 $.balance)" style="flex:1" />
          <input id="cbCurrInput" type="text" placeholder="币种 CNY" style="width:74px" />
          <input id="cbKeyInput" type="password" placeholder="可选 API Key" style="width:120px" autocomplete="off" />
          <button id="btnAddCb">+ 添加</button>
        </div>
        <div id="cbList" style="display:flex;flex-direction:column;gap:4px"></div>
        <div class="row">
          <input id="mcpTokenInput" type="password" placeholder="MOSS MCP 独立授权 Token (未授权不影响语音)" style="flex:1" autocomplete="off" />
          <button id="btnSaveMcpToken">保存 MCP</button>
          <button id="btnClearMcpToken" class="danger">清除</button>
        </div>
      </section>
    </div>
  </main>

  <script>
    let csrfToken = "";
    let state = null;
    let syncSummary = null;
    let discovered = [];
    let deviceStatus = null;
    let monitoring = null;
    let terminalStatus = null;
    let screenControlStatus = null;
    let voiceStatus = null;
    let mossUsage = null;
    let webTermFocused = false;
    let webTermDragging = false;
    let webTermComposing = false;
    let hasUnsavedGroupEdits = false;
    let savedGroupIds = [];
    let dragSourceIndex = -1;
    let wsConn = null;
    let wsReconnectTimer = null;
    let previewRefreshTimer = null;
    let lastPreviewKey = "";

    const $ = (id) => document.getElementById(id);

    ${LAYOUT_EDITOR}

    function unescapeSeq(raw) {
      return raw
        .replace(/\\\\r/g, "\\r")
        .replace(/\\\\n/g, "\\n")
        .replace(/\\\\t/g, "\\t")
        .replace(/\\\\f/g, "\\f")
        .replace(/\\\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }

    async function api(method, url, body) {
      const headers = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (csrfToken && method !== "GET") headers["X-CSRF-Token"] = csrfToken;
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    }

    function schedulePreviewRefresh() {
      if (previewRefreshTimer) return;
      previewRefreshTimer = setTimeout(() => {
        previewRefreshTimer = null;
        void refreshPreview();
      }, 220);
    }

    function applySnapshot(data, forceEditor) {
      const prevGroups = state ? state.groups : null;
      const incomingState = data.state;
      savedGroupIds = incomingState.groups.map((g) => g.id);
      if (hasUnsavedGroupEdits && !forceEditor && prevGroups && incomingState) {
        incomingState.groups = prevGroups;
        // Keep the draft's original version even when the CLI saves a newer list.
        incomingState.skillsVersion = state.skillsVersion;
        incomingState.activeGroupIndex = state.activeGroupIndex;
      }
      state = incomingState;
      syncSummary = data.syncSummary;
      const prevPorts = deviceStatus ? deviceStatus.ports : [];
      deviceStatus = data.device;
      if ((!deviceStatus.ports || deviceStatus.ports.length === 0) && prevPorts && prevPorts.length > 0 && !forceEditor) {
        deviceStatus.ports = prevPorts;
      }
      monitoring = data.monitoring || null;
      terminalStatus = data.terminal || null;
      screenControlStatus = data.screenControl || null;
      voiceStatus = data.voice || null;
      mossUsage = data.mossUsage || null;
      if (data.system && data.system.autoStart) {
        $("autoStartChk").checked = Boolean(data.system.autoStart.enabled);
      }

      const editingInside =
        document.activeElement &&
        ($("skillEditorList").contains(document.activeElement) || document.activeElement === $("groupNameInput"));
      if (forceEditor || !editingInside) {
        renderEditor();
      }
      renderStatus();
      renderLayout();

      if (state) {
        const key = [
          state.activePage,
          state.theme,
          JSON.stringify(state.layouts[state.activePage]),
          JSON.stringify(state.terminal && [state.terminal.fontSize, state.terminal.inverted]),
          state.activeGroupIndex,
          state.activePageIndex,
          state.skillsVersion,
          deviceStatus ? deviceStatus.connected : false,
          state.activePage === "performance" ? monitoring?.system?.updatedAt : 0,
          state.activePage === "quotas" ? JSON.stringify(monitoring?.quotas) : "",
          state.activePage === "skills" || state.activePage === "performance"
            ? JSON.stringify(deviceStatus.boardTelemetry) : "",
          syncSummary?.pendingSync,
          terminalStatus ? terminalStatus.outputSeq : 0,
          terminalStatus ? terminalStatus.running : false,
          terminalStatus ? terminalStatus.screenCaptured : false,
          screenControlStatus ? (screenControlStatus.pointerX + "," + screenControlStatus.pointerY) : "",
        ].join("|");
        if (forceEditor || key !== lastPreviewKey) {
          lastPreviewKey = key;
          schedulePreviewRefresh();
        }
      }
    }

    function connectWs() {
      if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(proto + "//" + location.host + "/ws");
      wsConn = ws;
      ws.onopen = () => {
        $("hdrWs").textContent = "服务在线";
        $("hdrWs").classList.add("on");
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "welcome" && msg.state) {
            applySnapshot(msg.state, false);
          } else if (msg.type === "state_changed" && msg.snapshot) {
            applySnapshot(msg.snapshot, false);
          } else if (msg.type === "terminal_copied" && msg.text && navigator.clipboard) {
            navigator.clipboard.writeText(msg.text).catch(() => {});
          }
        } catch {}
      };
      ws.onclose = () => {
        $("hdrWs").textContent = "重新连接";
        $("hdrWs").classList.remove("on");
        if (!wsReconnectTimer) {
          wsReconnectTimer = setTimeout(() => {
            wsReconnectTimer = null;
            connectWs();
          }, 2000);
        }
      };
      ws.onerror = () => {
        try { ws.close(); } catch {}
      };
    }

    async function initSession() {
      try {
        const sess = await api("GET", "/api/session");
        csrfToken = sess.csrfToken;
        $("authGate").style.display = "none";
        $("appMain").style.display = "grid";
        await loadAll();
        $("views").hidden = false;
        connectWs();
      } catch {
        $("views").hidden = true;
        $("authGate").style.display = "flex";
        $("appMain").style.display = "none";
      }
    }

    $("authGate").onsubmit = async (event) => {
      event.preventDefault();
      $("authErr").textContent = "";
      try {
        const res = await api("POST", "/api/auth/exchange", { token: $("tokenInput").value });
        csrfToken = res.csrfToken;
        $("tokenInput").value = "";
        await initSession();
      } catch (e) {
        $("authErr").textContent = "认证失败: " + e.message;
      }
    };

    async function loadAll(forceEditor = true) {
      const data = await api("GET", "/api/state");
      if (forceEditor) hasUnsavedGroupEdits = false;
      applySnapshot(data, forceEditor);
      renderDiscovery();
    }

    async function scanPool() {
      const data = await api("GET", "/api/discover");
      discovered = data.skills || [];
      renderDiscovery();
    }

    async function refreshPreview() {
      if (!state) return;
      const page = state.activePage;
      const draft = drafts.get(page);
      const request = ++previewRequest;
      let res, blob;
      try {
        res = draft ? await fetch("/api/preview.png", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
          body: JSON.stringify({ page, layout: draft }),
        }) : await fetch("/api/preview.png?page=" + page, { credentials: "same-origin" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        blob = await res.blob();
      } catch (error) {
        if (request === previewRequest) $("previewWarnings").textContent = "预览更新失败 · " + error.message;
        return;
      }
      if (request !== previewRequest || state.activePage !== page || draft !== drafts.get(page)) return;
      const prevUrl = $("previewImg").dataset.blobUrl;
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      const url = URL.createObjectURL(blob);
      $("previewImg").dataset.blobUrl = url;
      $("previewImg").src = url;

      const trunc = decodeURIComponent(res.headers.get("X-Truncated-Count") || "0");
      const missing = decodeURIComponent(res.headers.get("X-Missing-Chars") || "");
      const pg = decodeURIComponent(res.headers.get("X-Page-Info") || "1/1");
      $("pageLabel").textContent = pg;
      const [at, max] = pg.split("/").map(Number);
      $("btnPrevPage").disabled = !(at > 1);
      $("btnNextPage").disabled = !(at < max);

      const warns = [];
      if (Number(trunc) > 0) warns.push("截断提示: 当前页有 " + trunc + " 条触发词或简介超宽被省略");
      if (missing) warns.push("离线字库缺少 " + missing + "，板端将显示占位符");
      $("previewWarnings").textContent = warns.join(" ｜ ");
    }

    function renderDiscovery() {
      const q = ($("discFilter").value || "").trim().toLowerCase();
      const box = $("discList");
      box.textContent = "";
      const dirs = (state && state.customScanDirs) || [];
      $("customDirsList").textContent = dirs.length ? ("自选目录: " + dirs.join("; ")) : "扫描范围: ~/.agents / ~/.codex / ~/.claude / ~/.pi / AGY";

      const filtered = discovered.filter((s) =>
        !q || s.name.toLowerCase().includes(q) || s.source.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
      );
      if (filtered.length === 0) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.textContent = "没有匹配的技能，可在上方手动添加条目。";
        box.appendChild(empty);
        return;
      }

      for (const s of filtered) {
        const card = document.createElement("div");
        card.className = "disc-item";

        const top = document.createElement("div");
        top.className = "disc-top";
        const title = document.createElement("strong");
        title.className = "mono";
        title.textContent = s.trigger;
        const btn = document.createElement("button");
        btn.textContent = "导入";
        btn.onclick = () => importSkill(s);
        top.appendChild(title);
        top.appendChild(btn);

        const meta = document.createElement("div");
        meta.className = "muted";
        meta.textContent = "[" + s.source + "]" + (s.optIn ? " [EXPLICIT OPT-IN]" : "");

        const desc = document.createElement("div");
        desc.textContent = s.description || "(无简介)";

        card.appendChild(top);
        card.appendChild(meta);
        card.appendChild(desc);
        box.appendChild(card);
      }
    }

    function importSkill(s) {
      if (!state) return;
      if (state.groups.length === 0) {
        state.groups.push({ id: "grp-1", name: "默认分组", items: [] });
        state.activeGroupIndex = 0;
      }
      const g = state.groups[state.activeGroupIndex] || state.groups[0];
      g.items.push({
        id: "sk-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6),
        trigger: s.trigger,
        summary: s.description.slice(0, 60),
        source: s.source,
        optIn: s.optIn,
      });
      hasUnsavedGroupEdits = true;
      renderEditor();
    }

    function renderGroupTabs(tabs, editing) {
      // Reuse buttons so live telemetry updates don't steal keyboard focus.
      while (tabs.childElementCount > state.groups.length) tabs.lastElementChild.remove();
      state.groups.forEach((g, idx) => {
        const t = tabs.children[idx] || tabs.appendChild(document.createElement("button"));
        const active = idx === state.activeGroupIndex;
        const savedIndex = savedGroupIds.indexOf(g.id);
        t.className = "tab" + (active ? " active" : "");
        t.setAttribute("aria-pressed", String(active));
        const name = g.name || "分组 " + (idx + 1);
        const count = editing ? g.items.length + " 条" : Math.max(1, Math.ceil(g.items.length / ${ITEMS_PER_PAGE})) + " 页";
        t.textContent = name;
        t.dataset.count = count;
        t.setAttribute("aria-label", name + "，" + count);
        t.disabled = !editing && savedIndex < 0;
        t.title = savedIndex < 0 ? "保存清单后可在设备上查看" : "切换到该组第一页";
        t.onclick = async () => {
          try {
            if (savedIndex >= 0) await api("POST", "/api/navigate", { groupIndex: savedIndex, pageIndex: 0 });
            state.activeGroupIndex = idx;
            state.activePageIndex = 0;
            renderEditor();
            if (savedIndex >= 0) await refreshPreview();
          } catch (e) {
            $("previewWarnings").textContent = "切换分组失败 · " + e.message;
          }
        };
      });
    }

    function renderEditor() {
      if (!state) return;
      renderGroupTabs($("groupTabs"), true);
      renderGroupTabs($("commandGroups"), false);

      const cur = state.groups[state.activeGroupIndex];
      if (document.activeElement !== $("groupNameInput")) {
        $("groupNameInput").value = cur ? cur.name : "";
      }
      const list = $("skillEditorList");
      list.textContent = "";

      if (!cur) return;
      cur.items.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = "skill-row";
        row.draggable = true;

        row.ondragstart = (ev) => {
          dragSourceIndex = idx;
          if (ev.dataTransfer) {
            ev.dataTransfer.effectAllowed = "move";
            ev.dataTransfer.setData("text/plain", String(idx));
          }
        };
        row.ondragover = (ev) => {
          ev.preventDefault();
          row.classList.add("drag-over");
        };
        row.ondragleave = () => {
          row.classList.remove("drag-over");
        };
        row.ondrop = (ev) => {
          ev.preventDefault();
          row.classList.remove("drag-over");
          if (dragSourceIndex >= 0 && dragSourceIndex !== idx && dragSourceIndex < cur.items.length) {
            const moved = cur.items.splice(dragSourceIndex, 1)[0];
            cur.items.splice(idx, 0, moved);
            hasUnsavedGroupEdits = true;
            renderEditor();
          }
          dragSourceIndex = -1;
        };
        row.ondragend = () => {
          dragSourceIndex = -1;
          row.classList.remove("drag-over");
        };

        const handle = document.createElement("span");
        handle.className = "drag-handle";
        handle.title = "拖拽排序";
        handle.textContent = "⋮⋮";

        const inCmd = document.createElement("input");
        inCmd.className = "mono";
        inCmd.value = item.trigger;
        inCmd.placeholder = "触发词";
        inCmd.oninput = () => { item.trigger = inCmd.value; hasUnsavedGroupEdits = true; };

        const inDesc = document.createElement("input");
        inDesc.value = item.summary;
        inDesc.placeholder = "一句话中文简介";
        inDesc.oninput = () => { item.summary = inDesc.value; hasUnsavedGroupEdits = true; };

        const actions = document.createElement("div");
        actions.className = "row";

        const up = document.createElement("button");
        up.textContent = "↑";
        up.disabled = idx === 0;
        up.onclick = () => {
          const tmp = cur.items[idx - 1];
          cur.items[idx - 1] = cur.items[idx];
          cur.items[idx] = tmp;
          hasUnsavedGroupEdits = true;
          renderEditor();
        };

        const dn = document.createElement("button");
        dn.textContent = "↓";
        dn.disabled = idx === cur.items.length - 1;
        dn.onclick = () => {
          const tmp = cur.items[idx + 1];
          cur.items[idx + 1] = cur.items[idx];
          cur.items[idx] = tmp;
          hasUnsavedGroupEdits = true;
          renderEditor();
        };

        const del = document.createElement("button");
        del.className = "danger";
        del.textContent = "×";
        del.onclick = () => {
          cur.items.splice(idx, 1);
          hasUnsavedGroupEdits = true;
          renderEditor();
        };

        actions.appendChild(up);
        actions.appendChild(dn);
        actions.appendChild(del);

        row.appendChild(handle);
        row.appendChild(inCmd);
        row.appendChild(inDesc);
        row.appendChild(actions);
        list.appendChild(row);
      });
    }

    function renderCustomBalances() {
      const box = $("cbList");
      box.textContent = "";
      const cfgs = (state && state.customBalances) || [];
      const snaps = (monitoring && monitoring.quotas && monitoring.quotas.customBalances) || [];
      const snapMap = new Map(snaps.map((s) => [s.id, s]));
      for (const cfg of cfgs) {
        const row = document.createElement("div");
        row.className = "cb-item";
        const left = document.createElement("span");
        const sn = snapMap.get(cfg.id);
        const valTxt = sn
          ? (sn.value !== null ? ((sn.currency || "") + sn.value) : sn.status + (sn.error ? (" · " + sn.error) : ""))
          : "待拉取";
        left.textContent = cfg.name + " [" + cfg.valueJsonPath + "] → " + valTxt;
        const del = document.createElement("button");
        del.className = "danger";
        del.textContent = "删";
        del.onclick = async () => {
          await api("DELETE", "/api/balances/custom", { id: cfg.id });
          await loadAll(false);
        };
        row.appendChild(left);
        row.appendChild(del);
        box.appendChild(row);
      }
    }

    function renderStatus() {
      if (!state || !syncSummary || !deviceStatus) return;
      $("hdrLink").textContent = deviceStatus.connected ? "USB 已连接" : "设备离线";
      $("hdrLink").classList.toggle("on", deviceStatus.connected);
      $("hdrLink").title = deviceStatus.deviceId || "在设备与服务中连接开发板";
      $("hdrSync").textContent = syncSummary.deviceConfirmed
        ? ("已确认 v" + syncSummary.deviceConfirmedVersion)
        : (syncSummary.pendingSync ? ("待同步 v" + syncSummary.savedOnPcVersion) : ("已保存 PC v" + syncSummary.savedOnPcVersion));

      $("payloadSizeLabel").textContent = syncSummary.payloadBytes + " / " + syncSummary.maxBytes + " B";
      $("btnThemeAscii").className = state.theme === "ascii" ? "primary" : "";
      $("btnThemeCard").className = state.theme === "card" ? "primary" : "";
      $("btnThemeAscii").setAttribute("aria-pressed", String(state.theme === "ascii"));
      $("btnThemeCard").setAttribute("aria-pressed", String(state.theme === "card"));
      $("btnPageSkills").className = state.activePage === "skills" ? "primary" : "";
      $("btnPageQuotas").className = state.activePage === "quotas" ? "primary" : "";
      $("btnPagePerf").className = state.activePage === "performance" ? "primary" : "";
      $("btnPageTerm").className = state.activePage === "terminal" ? "primary" : "";
      if (document.activeElement !== $("tempOffsetInput")) {
        $("tempOffsetInput").value = String(state.shtc3TempOffsetC ?? 0);
      }

      const parts = [
        "已保存到 PC: v" + syncSummary.savedOnPcVersion + " (" + syncSummary.savedAt.slice(0, 19).replace("T", " ") + ")",
        "待同步: " + (syncSummary.pendingSync ? "是" : "否"),
        "设备已确认: " + (syncSummary.deviceConfirmed ? ("v" + syncSummary.deviceConfirmedVersion) : "否"),
      ];
      if (hasUnsavedGroupEdits) parts.push("有未保存编辑");
      if (syncSummary.lastSyncError) parts.push("失败原因: " + syncSummary.lastSyncError);
      $("syncStatusBox").textContent = parts.join(" ｜ ");
      $("syncStatusBox").className = syncSummary.lastSyncError ? "warn" : (syncSummary.deviceConfirmed ? "ok" : "muted");

      const sel = $("portSelect");
      const prevVal = sel.value;
      sel.textContent = "";
      const ports = deviceStatus.ports || [];
      if (ports.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "(未检测到 ESP32-S3 串口)";
        sel.appendChild(opt);
      } else {
        for (const p of ports) {
          const opt = document.createElement("option");
          opt.value = p.path;
          opt.textContent = p.path + " (" + (p.serialNumber || p.pnpId) + ")";
          sel.appendChild(opt);
        }
        if (prevVal && ports.some((p) => p.path === prevVal)) sel.value = prevVal;
      }

      const info = [];
      if (state.boundDevice) {
        info.push("已绑定设备: " + state.boundDevice.deviceId + " (" + (state.boundDevice.portHint || "") + ")");
      } else {
        info.push("未绑定设备，请选择开发板所在的 USB 串口。");
      }
      if (deviceStatus.telemetry) {
        const t = deviceStatus.telemetry;
        if (t.shtc3_valid) info.push("环境: " + Number(t.temp_c).toFixed(1) + "°C / " + Number(t.humidity_pct).toFixed(0) + "%");
      }
      $("deviceInfo").textContent = info.join(" ｜ ");

      if (monitoring) {
        const hs = monitoring.quotas.harnesses;
        const labels = {
          active: "活跃", idle: "空闲", login_required: "需登录", not_installed: "未安装",
          stale: "过期", unavailable: "不可用", ok: "可用", not_authorized: "未授权",
          not_configured: "未配置", not_integrated: "未接入",
        };
        const sources = document.createElement("div");
        sources.className = "sources";
        for (const id of ["agy", "codex", "claude", "dsh", "pi", "opencode", "cursor", "windsurf"]) {
          const h = hs[id];
          if (!h) continue;
          const badge = document.createElement("span");
          badge.textContent = h.shortLabel;
          badge.title = h.label;
          const status = document.createElement("b");
          status.textContent = labels[h.status] || h.status;
          status.classList.toggle("on", h.status === "active");
          badge.appendChild(status);
          sources.appendChild(badge);
        }
        const sys = monitoring.system;
        const gpuTxt = sys.gpu.status === "ok"
          ? ("GPU " + (sys.gpu.utilPercent ?? "--") + "% " + (sys.gpu.tempC ?? "--") + "°C")
          : "GPU 不可用";
        const metrics = document.createElement("span");
        metrics.textContent = sys.updatedAt
          ? "CPU " + sys.cpuPercent + "%　 RAM " + sys.ramPercent + "%　 " + gpuTxt
          : "等待系统采样";
        $("monSummary").replaceChildren(sources, metrics);
        for (const [name, item] of [["Codex", monitoring.quotas.codexQuota], ["AGY", monitoring.quotas.agyQuota],
                                   ["DeepSeek", monitoring.quotas.deepseek]]) {
          const row = document.createElement("div");
          row.className = "datasource";
          const source = document.createElement("span");
          source.textContent = name + " · " + (labels[item.status] || item.status);
          const time = document.createElement("span");
          time.textContent = [item.source, item.updatedAt ? new Date(item.updatedAt).toLocaleString() : "未更新"].join("  /  ");
          row.append(source, time);
          $("monSummary").appendChild(row);
        }

        const mcp = monitoring.quotas.mossMcp;
        const cbs = monitoring.quotas.customBalances || [];
        const cbTxt = cbs.length > 0
          ? ("自定义余额: " + cbs.length + " 项")
          : "未配置自定义 JSONPath 余额";
        const mcpTxt = mcp
          ? ("MOSS MCP · " + (mcp.status === "ok" ? (mcp.summaryText || "已授权") : labels[mcp.status] || mcp.status))
          : "MOSS MCP: 未授权";
        $("m4ExtraBox").textContent = cbTxt + " ｜ " + mcpTxt;
      }
      renderCustomBalances();

      if (state.terminal) {
        const ts = state.terminal;
        if (document.activeElement !== $("workspaceDirInput")) {
          $("workspaceDirInput").value = state.workspaceDir || ts.cwd || "";
        }
        $("termProfile").value = ts.profile;
        $("termFont").value = ts.fontSize;
        $("termInvert").checked = Boolean(ts.inverted);
        $("termBootPreset").checked = Boolean(ts.bootPresetEnabled);
        if (ts.screenControl) {
          const sc = ts.screenControl;
          $("scEnableChk").checked = Boolean(sc.enabled);
          $("scEdgeChk").checked = Boolean(sc.edgeCrossingEnabled);
          $("scEdgeSel").value = sc.edge || "bottom";
          if (document.activeElement !== $("scHotkeyInput")) $("scHotkeyInput").value = sc.hotkey || "Ctrl+Alt+Space";
          if (document.activeElement !== $("scDwellInput")) $("scDwellInput").value = String(sc.edgeDwellMs ?? 180);
          if (document.activeElement !== $("scSensInput")) $("scSensInput").value = String(sc.pointerSensitivity ?? 0.55);
        }
        const pSel = $("termPresetSel");
        pSel.textContent = "";
        for (const p of (ts.presets || [])) {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = p.label;
          pSel.appendChild(opt);
        }
        pSel.value = ts.activePresetId;
      }
      if (terminalStatus) {
        $("btnTermStart").className = terminalStatus.running ? "" : "primary";
        $("termStatus").textContent = terminalStatus.running
          ? ("运行中 PID=" + terminalStatus.pid + " · " + terminalStatus.cols + "x" + terminalStatus.rows + " · " + (terminalStatus.cwd || "") + (terminalStatus.altBuffer ? " [备用屏]" : ""))
          : ("已停止 · 工作区 " + (terminalStatus.cwd || "") + (terminalStatus.lastExitCode !== null ? (" · exit=" + terminalStatus.lastExitCode) : ""));
      }
      if (screenControlStatus) {
        $("btnScToggle").textContent = screenControlStatus.captured ? "释放控屏" : "立即接管";
        $("btnScToggle").className = screenControlStatus.captured ? "danger" : "primary";
        $("scStatusBox").textContent =
          "副屏键鼠: " + (screenControlStatus.captured ? "【接管中】" : "待命") +
          " ｜ 热键 " + screenControlStatus.hotkey + (screenControlStatus.hotkeyRegistered ? " (已注册)" : " (未注册)") +
          (screenControlStatus.lastError ? (" ｜ " + screenControlStatus.lastError) : "");
      }
      $("previewInteractiveHint").textContent = state && state.activePage === "terminal"
        ? (webTermFocused
            ? "网页直控已激活：键盘/中文输入法/滚轮/左键拖选复制/右键粘贴直通 PTY（点空白处失焦）"
            : "提示：点击上方 400×300 终端画面即可在网页内直控，或按全局热键把主屏键鼠切到实体 RLCD")
        : "";
      $("previewImg").style.outline = (state && state.activePage === "terminal" && webTermFocused)
        ? "2px solid #16a34a"
        : "none";

      if (voiceStatus) {
        $("voiceMuteChk").checked = Boolean(voiceStatus.muted);
        $("voiceSkinSel").value = voiceStatus.skin || "bot_emotion";
        $("voiceAecSel").value = String(voiceStatus.settings?.aecNlpLevel ?? 1);
        if (document.activeElement !== $("voiceIdleInput")) {
          $("voiceIdleInput").value = String(voiceStatus.settings?.idleTimeoutSec ?? 25);
        }
        if (document.activeElement !== $("voiceVolInput")) {
          $("voiceVolInput").value = String(voiceStatus.settings?.volumeDb ?? -6);
        }
        if (document.activeElement !== $("voiceInstInput")) {
          $("voiceInstInput").value = String(voiceStatus.settings?.instructions ?? "");
        }
        if (voiceStatus.settings?.agent) {
          $("voiceAgentEnableChk").checked = Boolean(voiceStatus.settings.agent.enabled);
          $("voiceAgentPersistChk").checked = Boolean(voiceStatus.settings.agent.persistSession);
          $("voiceAgentGuardSel").value = voiceStatus.settings.agent.guardMode || "tiered";
        }
        if (voiceStatus.agent) {
          const ag = voiceStatus.agent;
          const optInList = voiceStatus.pendingOptInConfirmations || [];
          const pendingList = ag.pendingConfirmations || [];
          const totalPending = pendingList.length + optInList.length;
          $("pendingCount").hidden = !totalPending;
          $("pendingCount").textContent = totalPending + " 待确认";
          $("piAgentStatusBox").textContent =
            "Pi RPC: " + (ag.running ? (ag.busy ? "执行中" : "常驻待命") : "按需冷启") +
            (ag.pid ? (" PID=" + ag.pid) : "") +
            " ｜ 会话: " + (ag.persistSession ? ("磁盘(" + ag.sessionDir + ")") : "仅内存(--no-session)") +
            " ｜ 护栏: " + ag.guardMode +
            (ag.pendingRestart ? " (待重启生效)" : "") +
            " ｜ 工作区: " + ag.workspaceDir +
            (totalPending > 0 ? (" ｜ 待本地确认: " + totalPending) : "") +
            (ag.lastError ? (" ｜ " + ag.lastError) : "");
          const pendingBox = $("piPendingBox");
          pendingBox.textContent = "";
          if (totalPending > 0) {
            pendingBox.style.display = "flex";
            const items = [
              ...pendingList.map((p) => ({
                id: p.id,
                title: "[" + p.toolName + "] " + p.summary,
                detail: p.reviewDetail || p.summary,
              })),
              ...optInList.map((o) => ({
                id: o.id,
                title: "[OPT-IN Skill] " + o.skillName,
                detail: "任务: " + o.task + " (" + o.skillPath + ")",
              })),
            ];
            for (const item of items) {
              const wrap = document.createElement("div");
              wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;border-bottom:1px dashed #e2c899;padding-bottom:4px";
              const titleEl = document.createElement("div");
              titleEl.style.fontWeight = "600";
              titleEl.textContent = item.title;
              const detailEl = document.createElement("div");
              detailEl.className = "mono muted";
              detailEl.style.fontSize = "11px";
              detailEl.textContent = item.detail;
              const actRow = document.createElement("div");
              actRow.className = "row";
              const btnOk = document.createElement("button");
              btnOk.className = "primary";
              btnOk.textContent = "确认执行";
              btnOk.onclick = async () => {
                try {
                  await api("POST", "/api/voice/agent/confirm", { pendingActionId: item.id, approve: true });
                  await loadAll(false);
                } catch (e) {
                  alert("确认执行失败: " + e.message);
                }
              };
              const btnNo = document.createElement("button");
              btnNo.className = "danger";
              btnNo.textContent = "拒绝取消";
              btnNo.onclick = async () => {
                try {
                  await api("POST", "/api/voice/agent/confirm", { pendingActionId: item.id, approve: false });
                  await loadAll(false);
                } catch (e) {
                  alert("取消失败: " + e.message);
                }
              };
              actRow.appendChild(btnOk);
              actRow.appendChild(btnNo);
              wrap.appendChild(titleEl);
              wrap.appendChild(detailEl);
              wrap.appendChild(actRow);
              pendingBox.appendChild(wrap);
            }
          } else {
            pendingBox.style.display = "none";
          }
          const auditBox = $("piAuditList");
          auditBox.textContent = "";
          const list = ag.recentAudit || [];
          if (list.length === 0) {
            auditBox.textContent = "尚无 Pi 工具执行记录（语音委托干活或查文件后会实时显示在此）";
          } else {
            for (const item of list.slice(0, 12)) {
              const row = document.createElement("div");
              const t = new Date(item.ts).toLocaleTimeString();
              row.textContent =
                "[" + t + "] " + item.toolName + " (" + item.status +
                (item.durationMs ? (" " + item.durationMs + "ms") : "") + ") " +
                item.argsSummary + (item.detail ? (" -> " + item.detail) : "");
              auditBox.appendChild(row);
            }
          }
        }
        const vParts = [
          "提供方: MOSS-Live-1.1",
          "状态: " + (voiceStatus.localPreviewActive ? "本地预览" : voiceStatus.state),
          "表情: " + voiceStatus.expression + (voiceStatus.lastEffect ? ("+" + voiceStatus.lastEffect) : ""),
          voiceStatus.mossConfigured ? "MOSS Key:已配置" : "MOSS Key:未配置",
          voiceStatus.muted ? "[已静音]" : "拾音允许",
        ];
        if (voiceStatus.lastError) vParts.push("异常: " + voiceStatus.lastError);
        $("voiceStatusBox").textContent = vParts.join(" ｜ ");
        $("voiceStatusBox").className = voiceStatus.billingAlert402 || voiceStatus.lastError ? "warn" : "muted";

        if (voiceStatus.kws) {
          const ks = voiceStatus.kws;
          $("kwsEnableChk").checked = Boolean(ks.enabled);
          if (document.activeElement !== $("kwsKeywordsInput") && voiceStatus.settings?.kws?.keywords) {
            $("kwsKeywordsInput").value = voiceStatus.settings.kws.keywords.map((k) => k.phrase).join("\\n");
          }
          const kParts = [
            "KWS: " + (ks.enabled ? (ks.modelLoaded ? "运行中" : "未加载") : "未启用"),
            "词数: " + (ks.activeKeywords ? ks.activeKeywords.length : 0),
            "命中: " + ks.detections,
            "CPU: " + Number(ks.cpuPercent || 0).toFixed(1) + "%",
          ];
          if (ks.lastDetectedKeyword) kParts.push("最近命中: " + ks.lastDetectedKeyword);
          $("kwsStatusBox").textContent = kParts.join(" ｜ ");
        }
      }
      if (mossUsage && mossUsage.summary) {
        const ms = mossUsage.summary;
        const durSec = Math.round(((ms.confirmedDurationMs || ms.localEstimatedDurationMs || 0) / 1000));
        const uParts = [
          "MOSS: " + ms.label,
          "累计时长: " + durSec + "s",
          "估算费用: ¥" + Number(ms.estimatedCostCny || 0).toFixed(3) + " (以账单为准)",
          ms.walletBalanceNote || "余额见账单",
        ];
        $("mossUsageBox").textContent = uParts.join(" ｜ ");
        $("mossUsageBox").className = ms.billingAlert402 ? "warn" : "muted";
        $("btnClear402").style.display = ms.billingAlert402 ? "inline-block" : "none";
      }
    }

    $("discFilter").oninput = renderDiscovery;
    $("btnRescan").onclick = scanPool;
    $("btnAddDir").onclick = async () => {
      const v = $("customDirInput").value.trim();
      if (!v || !state) return;
      const dirs = Array.from(new Set([...(state.customScanDirs || []), v]));
      await api("POST", "/api/scan-dirs", { dirs });
      $("customDirInput").value = "";
      await loadAll(false);
      await scanPool();
    };
    $("groupNameInput").oninput = () => {
      if (state && state.groups[state.activeGroupIndex]) {
        state.groups[state.activeGroupIndex].name = $("groupNameInput").value;
        hasUnsavedGroupEdits = true;
        renderEditor();
      }
    };
    $("btnAddGroup").onclick = () => {
      if (!state) return;
      state.groups.push({ id: "grp-" + Date.now(), name: "新分组 " + (state.groups.length + 1), items: [] });
      state.activeGroupIndex = state.groups.length - 1;
      state.activePageIndex = 0;
      hasUnsavedGroupEdits = true;
      renderEditor();
    };
    $("btnDelGroup").onclick = () => {
      if (!state || state.groups.length === 0) return;
      state.groups.splice(state.activeGroupIndex, 1);
      state.activeGroupIndex = Math.max(0, state.activeGroupIndex - 1);
      state.activePageIndex = 0;
      hasUnsavedGroupEdits = true;
      renderEditor();
    };
    $("btnAddManual").onclick = () => {
      if (!state) return;
      if (state.groups.length === 0) {
        state.groups.push({ id: "grp-" + Date.now(), name: "默认分组", items: [] });
        state.activeGroupIndex = 0;
      }
      state.groups[state.activeGroupIndex].items.push({
        id: "sk-" + Date.now(),
        trigger: "/cmd",
        summary: "手工条目说明",
        source: "manual",
      });
      hasUnsavedGroupEdits = true;
      renderEditor();
    };
    $("btnSavePc").onclick = async () => {
      try {
        await api("PUT", "/api/groups", { groups: state.groups, expectedVersion: state.skillsVersion });
        hasUnsavedGroupEdits = false;
        await loadAll(true);
      } catch (e) {
        alert("保存失败: " + e.message);
      }
    };
    $("btnSyncDevice").onclick = async () => {
      try {
        await api("PUT", "/api/groups", { groups: state.groups, expectedVersion: state.skillsVersion });
        hasUnsavedGroupEdits = false;
        const r = await api("POST", "/api/device/sync", {});
        await loadAll(true);
        if (!r.ok) alert("同步失败: " + (r.error || "未知错误"));
      } catch (e) {
        alert("同步失败: " + e.message);
        await loadAll(!hasUnsavedGroupEdits);
      }
    };
    $("btnThemeAscii").onclick = async () => { await api("POST", "/api/theme", { theme: "ascii" }); await loadAll(false); };
    $("btnThemeCard").onclick = async () => { await api("POST", "/api/theme", { theme: "card" }); await loadAll(false); };
    $("btnPageSkills").onclick = async () => { await api("POST", "/api/page", { page: "skills" }); await loadAll(false); };
    $("btnPageQuotas").onclick = async () => { await api("POST", "/api/page", { page: "quotas" }); await loadAll(false); };
    $("btnPagePerf").onclick = async () => { await api("POST", "/api/page", { page: "performance" }); await loadAll(false); };
    $("btnPageTerm").onclick = async () => { await api("POST", "/api/page", { page: "terminal" }); await loadAll(false); };
    $("btnTermStart").onclick = async () => {
      await api("POST", "/api/terminal/start", {});
      await api("POST", "/api/page", { page: "terminal" });
      await loadAll(false);
    };
    $("btnTermRestart").onclick = async () => {
      await api("POST", "/api/terminal/restart", {});
      await api("POST", "/api/page", { page: "terminal" });
      await loadAll(false);
    };
    $("btnTermStop").onclick = async () => { await api("POST", "/api/terminal/stop", {}); await loadAll(false); };
    async function saveTermSettings() {
      await api("POST", "/api/terminal/settings", {
        profile: $("termProfile").value,
        fontSize: $("termFont").value,
        inverted: $("termInvert").checked,
        bootPresetEnabled: $("termBootPreset").checked,
        activePresetId: $("termPresetSel").value,
      });
      await loadAll(false);
    }
    $("termProfile").onchange = saveTermSettings;
    $("termFont").onchange = saveTermSettings;
    $("termInvert").onchange = saveTermSettings;
    $("termBootPreset").onchange = saveTermSettings;
    $("termPresetSel").onchange = saveTermSettings;
    $("btnAddPreset").onclick = async () => {
      if (!state || !state.terminal) return;
      const label = $("presetLabelInput").value.trim();
      const rawSeq = $("presetSeqInput").value;
      if (!label || !rawSeq) return alert("请输入预设名称和发送序列");
      const seq = unescapeSeq(rawSeq);
      const id = "preset-" + Date.now().toString(36);
      const next = [...(state.terminal.presets || []), { id, label, sequence: seq }];
      await api("POST", "/api/terminal/settings", { presets: next, activePresetId: id });
      $("presetLabelInput").value = "";
      $("presetSeqInput").value = "";
      await loadAll(false);
    };
    $("btnDelPreset").onclick = async () => {
      if (!state || !state.terminal) return;
      const curId = $("termPresetSel").value;
      const list = (state.terminal.presets || []).filter((p) => p.id !== curId);
      if (list.length === 0) return alert("至少保留一条预设");
      await api("POST", "/api/terminal/settings", { presets: list, activePresetId: list[0].id });
      await loadAll(false);
    };
    async function sendTerminalCommand() {
      const txt = $("termCmdInput").value;
      if (!txt) return;
      try {
        if (!terminalStatus || !terminalStatus.running) {
          await api("POST", "/api/terminal/start", {});
          await api("POST", "/api/page", { page: "terminal" });
          await new Promise((r) => setTimeout(r, 600));
        } else if (state && state.activePage !== "terminal") {
          await api("POST", "/api/page", { page: "terminal" });
        }
        await api("POST", "/api/terminal/input", { data: txt + "\\r" });
        $("termCmdInput").value = "";
        await loadAll(false);
        setTimeout(refreshPreview, 260);
      } catch (e) {
        alert("发送终端命令失败: " + e.message);
      }
    }
    $("btnTermSend").onclick = sendTerminalCommand;
    $("termCmdInput").onkeydown = (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void sendTerminalCommand();
      }
    };
    // ---- D: Workspace & Native Win32 Screen Control handlers ----
    $("btnSaveWorkspace").onclick = async () => {
      const dir = $("workspaceDirInput").value.trim();
      if (!dir) return alert("请输入工作区路径");
      try {
        await api("POST", "/api/workspace", { dir });
        await loadAll(false);
      } catch (e) {
        alert("设置工作区失败: " + e.message);
      }
    };
    $("btnOpenWorkspace").onclick = async () => {
      try {
        await api("POST", "/api/workspace/open", {});
      } catch (e) {
        alert("打开工作区失败: " + e.message);
      }
    };
    async function saveScreenControl() {
      try {
        await api("POST", "/api/terminal/screen-control", {
          enabled: $("scEnableChk").checked,
          edgeCrossingEnabled: $("scEdgeChk").checked,
          edge: $("scEdgeSel").value,
          hotkey: $("scHotkeyInput").value.trim() || "Ctrl+Alt+Space",
          edgeDwellMs: Number($("scDwellInput").value),
          pointerSensitivity: Number($("scSensInput").value),
        });
        await loadAll(false);
      } catch (e) {
        alert("保存副屏键鼠设置失败: " + e.message);
      }
    }
    $("scEnableChk").onchange = saveScreenControl;
    $("scEdgeChk").onchange = saveScreenControl;
    $("scEdgeSel").onchange = saveScreenControl;
    $("btnSaveSc").onclick = saveScreenControl;
    $("btnScToggle").onclick = async () => {
      try {
        const want = !(screenControlStatus && screenControlStatus.captured);
        await api("POST", "/api/terminal/screen-control/capture", { capture: want });
        await loadAll(false);
      } catch (e) {
        alert("切换副屏接管失败: " + e.message);
      }
    };

    // ---- Interactive Web 400x300 Terminal Preview (Keyboard / Chinese IME / Mouse / Wheel) ----
    function sendWsTerminal(payload) {
      if (wsConn && wsConn.readyState === WebSocket.OPEN) {
        wsConn.send(JSON.stringify(payload));
      }
    }
    function previewCoords(ev) {
      const rect = $("previewImg").getBoundingClientRect();
      const x = Math.max(0, Math.min(399, Math.round(((ev.clientX - rect.left) / Math.max(1, rect.width)) * 400)));
      const y = Math.max(0, Math.min(299, Math.round(((ev.clientY - rect.top) / Math.max(1, rect.height)) * 300)));
      return { x, y };
    }
    $("previewImg").addEventListener("mousedown", (ev) => {
      if (!state || state.activePage !== "terminal") return;
      ev.preventDefault();
      webTermFocused = true;
      $("termLiveTrap").focus();
      renderStatus();
      const pt = previewCoords(ev);
      if (ev.button === 0) webTermDragging = true;
      sendWsTerminal({
        type: "terminal_mouse",
        action: "press",
        button: ev.button,
        x: pt.x,
        y: pt.y,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
      });
    });
    $("previewImg").addEventListener("mousemove", (ev) => {
      if (!state || state.activePage !== "terminal" || !webTermDragging) return;
      const pt = previewCoords(ev);
      sendWsTerminal({
        type: "terminal_mouse",
        action: "move",
        button: 0,
        x: pt.x,
        y: pt.y,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
      });
    });
    window.addEventListener("mouseup", (ev) => {
      if (!webTermDragging) return;
      webTermDragging = false;
      const pt = previewCoords(ev);
      sendWsTerminal({
        type: "terminal_mouse",
        action: "release",
        button: ev.button,
        x: pt.x,
        y: pt.y,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
      });
    });
    $("previewImg").addEventListener("contextmenu", (ev) => {
      if (state && state.activePage === "terminal") ev.preventDefault();
    });
    $("previewImg").addEventListener("wheel", (ev) => {
      if (!state || state.activePage !== "terminal") return;
      ev.preventDefault();
      const pt = previewCoords(ev);
      sendWsTerminal({
        type: "terminal_wheel",
        delta: ev.deltaY < 0 ? 120 : -120,
        x: pt.x,
        y: pt.y,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
      });
      schedulePreviewRefresh();
    }, { passive: false });
    $("termLiveTrap").addEventListener("blur", () => {
      webTermFocused = false;
      renderStatus();
    });
    $("termLiveTrap").addEventListener("compositionstart", () => { webTermComposing = true; });
    $("termLiveTrap").addEventListener("compositionend", (ev) => {
      webTermComposing = false;
      const text = ev.data || $("termLiveTrap").value;
      $("termLiveTrap").value = "";
      if (text) sendWsTerminal({ type: "terminal_text", text });
    });
    $("termLiveTrap").addEventListener("input", () => {
      if (webTermComposing) return;
      const val = $("termLiveTrap").value;
      if (val) {
        $("termLiveTrap").value = "";
        sendWsTerminal({ type: "terminal_text", text: val });
      }
    });
    $("termLiveTrap").addEventListener("paste", (ev) => {
      const txt = ev.clipboardData ? ev.clipboardData.getData("text") : "";
      if (txt) {
        ev.preventDefault();
        sendWsTerminal({ type: "terminal_paste", text: txt });
      }
    });
    $("termLiveTrap").addEventListener("keydown", (ev) => {
      if (webTermComposing || ev.key === "Process") return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "v") return; // let paste event handle Ctrl+V
      const special = ev.ctrlKey || ev.altKey || ev.key.length > 1;
      if (special) {
        ev.preventDefault();
        sendWsTerminal({
          type: "terminal_key",
          key: ev.key,
          ctrl: ev.ctrlKey,
          alt: ev.altKey,
          shift: ev.shiftKey,
        });
      }
    });

    // ---- Voice Pi Coding Harness & Skill Matcher test handlers ----
    async function saveVoiceAgentSettings() {
      try {
        await api("POST", "/api/voice/settings", {
          agent: {
            enabled: $("voiceAgentEnableChk").checked,
            persistSession: $("voiceAgentPersistChk").checked,
            guardMode: $("voiceAgentGuardSel").value,
          },
        });
        await loadAll(false);
      } catch (e) {
        alert("保存 Pi 语音代理设置失败: " + e.message);
      }
    }
    $("voiceAgentEnableChk").onchange = saveVoiceAgentSettings;
    $("voiceAgentPersistChk").onchange = saveVoiceAgentSettings;
    $("voiceAgentGuardSel").onchange = saveVoiceAgentSettings;
    $("btnPiReset").onclick = async () => {
      await api("POST", "/api/voice/agent/reset", { clearPersisted: true });
      await loadAll(false);
    };
    $("btnPiAbort").onclick = async () => {
      await api("POST", "/api/voice/agent/abort", {});
      await loadAll(false);
    };
    $("btnTestSkillMatch").onclick = async () => {
      const q = $("skillMatchQueryInput").value.trim();
      if (!q) return;
      try {
        const r = await api("GET", "/api/skills/match?q=" + encodeURIComponent(q) + "&topK=3");
        const list = r.matches || [];
        if (list.length === 0) {
          $("skillMatchResultBox").textContent = "扫描了 " + r.totalScanned + " 个技能，未找到高相关匹配。";
        } else {
          $("skillMatchResultBox").textContent =
            "共扫 " + r.totalScanned + " 个技能，Top 匹配：" +
            list.map((m, i) => (i + 1) + ". " + m.trigger + " [" + m.source + (m.optIn ? ",OPT-IN" : "") + "] (" + m.score + ")").join(" ｜ ");
        }
      } catch (e) {
        $("skillMatchResultBox").textContent = "匹配失败: " + e.message;
      }
    };
    $("btnRefreshMon").onclick = async () => {
      $("btnRefreshMon").disabled = true;
      try {
        await api("POST", "/api/monitoring/refresh", {});
        await loadAll(false);
        await refreshPreview();
      } catch (e) {
        $("previewWarnings").textContent = "刷新失败 · " + e.message;
      } finally {
        $("btnRefreshMon").disabled = false;
      }
    };
    $("btnBoardDiag").onclick = async () => {
      try {
        const r = await api("GET", "/api/device/stats");
        const s = r.stats || {};
        const d = s.display || {};
        const v = s.voice || {};
        const parts = [
          "固件: " + (s.fw_version || "--"),
          "DRAM空闲: " + Math.round((s.heap_internal_free || 0) / 1024) + "K (最大块 " + Math.round((s.heap_internal_largest || 0) / 1024) + "K)",
          "PSRAM空闲: " + Math.round((s.heap_psram_free || 0) / 1024) + "K",
          "刷屏完成: " + (d.completed || 0) + " (错帧 " + (d.decode_errors || 0) + ")",
          "音频欠载: " + (v.tx_underruns || 0),
        ];
        $("boardDiagBox").textContent = parts.join(" ｜ ");
      } catch (e) {
        $("boardDiagBox").textContent = "诊断查询失败: " + e.message;
      }
    };
    $("btnSaveDsKey").onclick = async () => {
      const k = $("dsKeyInput").value.trim();
      if (!k) return alert("请输入 DeepSeek API Key");
      try {
        await api("POST", "/api/credentials/deepseek", { apiKey: k });
        $("dsKeyInput").value = "";
        await loadAll(false);
      } catch (e) {
        alert("保存凭证失败: " + e.message);
      }
    };
    $("btnClearDsKey").onclick = async () => {
      await api("POST", "/api/credentials/deepseek", { apiKey: "" });
      await loadAll(false);
    };
    $("btnSaveMossKey").onclick = async () => {
      const k = $("mossKeyInput").value.trim();
      if (!k) return alert("请输入 MOSS API Key");
      try {
        await api("POST", "/api/credentials/moss", { apiKey: k });
        $("mossKeyInput").value = "";
        await loadAll(false);
      } catch (e) {
        alert("保存 MOSS 凭证失败: " + e.message);
      }
    };
    $("btnClearMossKey").onclick = async () => {
      await api("POST", "/api/credentials/moss", { apiKey: "" });
      await loadAll(false);
    };
    $("voiceSkinSel").onchange = async () => {
      await api("POST", "/api/voice/settings", { skin: $("voiceSkinSel").value });
      await loadAll(false);
    };
    $("voiceAecSel").onchange = async () => {
      await api("POST", "/api/voice/settings", { aecNlpLevel: Number($("voiceAecSel").value) });
      await loadAll(false);
    };
    $("voiceMuteChk").onchange = async () => {
      await api("POST", "/api/voice/mute", { muted: $("voiceMuteChk").checked });
      await loadAll(false);
    };
    $("btnSaveVoiceCfg").onclick = async () => {
      const sec = Number($("voiceIdleInput").value);
      const vol = Number($("voiceVolInput").value);
      const patch = {};
      if (Number.isFinite(sec)) patch.idleTimeoutSec = sec;
      if (Number.isFinite(vol)) patch.volumeDb = vol;
      await api("POST", "/api/voice/settings", patch);
      await loadAll(false);
    };
    $("btnSaveInst").onclick = async () => {
      await api("POST", "/api/voice/settings", { instructions: $("voiceInstInput").value });
      await loadAll(false);
    };
    function parseKwsLines() {
      return ($("kwsKeywordsInput").value || "")
        .split(/\\r?\\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((phrase) => ({ phrase }));
    }
    $("kwsEnableChk").onchange = async () => {
      $("kwsErrBox").textContent = "";
      try {
        await api("POST", "/api/voice/kws", {
          enabled: $("kwsEnableChk").checked,
          keywords: parseKwsLines(),
        });
        await loadAll(false);
      } catch (e) {
        $("kwsErrBox").textContent = "KWS 切换失败（原配置保持不变）: " + e.message;
        await loadAll(false);
      }
    };
    $("btnHotReloadKws").onclick = async () => {
      $("kwsErrBox").textContent = "";
      try {
        await api("POST", "/api/voice/kws", {
          enabled: $("kwsEnableChk").checked,
          keywords: parseKwsLines(),
        });
        await loadAll(false);
      } catch (e) {
        $("kwsErrBox").textContent = "热更新失败（原唤醒词继续生效）: " + e.message;
        await loadAll(false);
      }
    };
    $("btnVoiceWake").onclick = async () => {
      try {
        await api("POST", "/api/voice/wake", {});
        await loadAll(false);
      } catch (e) {
        alert("唤醒失败: " + e.message);
        await loadAll(false);
      }
    };
    $("btnPreviewExpr").onclick = async () => {
      try {
        await api("POST", "/api/voice/preview-expression", {
          name: $("exprPreviewSel").value,
          effect: $("fxPreviewSel").value || undefined,
        });
        await loadAll(false);
      } catch (e) {
        alert("表情预览失败: " + e.message);
      }
    };
    $("btnVoiceHangup").onclick = async () => {
      await api("POST", "/api/voice/hangup", {});
      await loadAll(false);
    };
    $("btnMossReconcile").onclick = async () => {
      await api("POST", "/api/voice/reconcile", {});
      await loadAll(false);
    };
    $("btnClear402").onclick = async () => {
      await api("POST", "/api/voice/clear-402", {});
      await loadAll(false);
    };
    $("btnSaveOffset").onclick = async () => {
      const off = Number($("tempOffsetInput").value);
      if (!Number.isFinite(off)) return;
      await api("POST", "/api/settings/sensor", { shtc3TempOffsetC: off });
      await loadAll(false);
    };
    $("btnPrevPage").onclick = async () => {
      await api("POST", "/api/navigate", { groupIndex: state.activeGroupIndex, pageIndex: Math.max(0, state.activePageIndex - 1) });
      await loadAll(false);
    };
    $("btnNextPage").onclick = async () => {
      await api("POST", "/api/navigate", { groupIndex: state.activeGroupIndex, pageIndex: state.activePageIndex + 1 });
      await loadAll(false);
    };
    $("btnRefreshPorts").onclick = () => loadAll(false);
    $("btnBind").onclick = async () => {
      const portPath = $("portSelect").value;
      if (!portPath) return alert("请先选择串口");
      try {
        await api("POST", "/api/device/bind", { portPath });
        await loadAll(false);
      } catch (e) {
        alert("绑定失败: " + e.message);
      }
    };
    $("btnUnbind").onclick = async () => { await api("POST", "/api/device/unbind", {}); await loadAll(false); };
    $("btnAddCb").onclick = async () => {
      const name = $("cbNameInput").value.trim();
      const url = $("cbUrlInput").value.trim();
      const valueJsonPath = $("cbPathInput").value.trim();
      const fixedCurrency = $("cbCurrInput").value.trim();
      const apiKey = $("cbKeyInput").value.trim();
      if (!name || !url || !valueJsonPath) return alert("请填写名称、URL 和 JSONPath");
      try {
        await api("POST", "/api/balances/custom", {
          id: "cb-" + Date.now().toString(36),
          name,
          url,
          valueJsonPath,
          fixedCurrency: fixedCurrency || undefined,
          apiKey: apiKey || undefined,
        });
        $("cbNameInput").value = "";
        $("cbUrlInput").value = "";
        $("cbPathInput").value = "";
        $("cbCurrInput").value = "";
        $("cbKeyInput").value = "";
        await loadAll(false);
      } catch (e) {
        alert("添加自定义余额失败: " + e.message);
      }
    };
    $("btnSaveMcpToken").onclick = async () => {
      const tok = $("mcpTokenInput").value.trim();
      if (!tok) return;
      try {
        await api("POST", "/api/credentials/moss-mcp", { token: tok });
        $("mcpTokenInput").value = "";
        await loadAll(false);
      } catch (e) {
        alert("保存 MCP 失败: " + e.message);
      }
    };
    $("btnClearMcpToken").onclick = async () => {
      await api("POST", "/api/credentials/moss-mcp", { token: "" });
      await loadAll(false);
    };
    $("autoStartChk").onchange = async () => {
      await api("POST", "/api/system/autostart", { enabled: $("autoStartChk").checked });
      await loadAll(false);
    };

    initSession();
  </script>
</body>
</html>`;
}
