// Small, static line icons. Scanned labels and user text never enter these templates.
const paths = {
  layout: "M3 4h18v16H3zM3 10h18M11 10v10",
  skills: "M4 5q4-2 8 0 4-2 8 0v15q-4-2-8 0-4-2-8 0zM12 5v15",
  terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
  voice: "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0m-7 7v3m-3 0h6",
  device: "M6 3v4m6-4v4M4 7h10v3a5 5 0 0 1-10 0zM9 15v1a4 4 0 0 0 8 0v-3m-2 0h4V9h-4z",
  screen: "M3 4h18v13H3zM12 17v4m-4 0h8",
  reload: "M20 9a8.5 8.5 0 1 0 .1 6M20 4v5h-5",
  left: "M15 6l-6 6 6 6",
  right: "M9 6l6 6-6 6",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  reset: "M4 10a8 8 0 1 1 1 6M4 4v6h6",
  check: "M4 12l5 5L20 6",
  sliders: "M4 7h4m4 0h8M4 17h8m4 0h4M8 5h4v4H8zM12 15h4v4h-4z",
  dark: "M3 4h18v16H3zM3 7h18M3 9h18M7 13h4m-4 3h8",
  light: "M3 4h18v16H3zM7 8h6m-6 4h10m-10 4h10",
  sync: "M4 8h16l-4-4m4 12H4l4 4",
};

export function icon(name: keyof typeof paths): string {
  return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

export const NAV = ([
  ["layout", "屏幕布局"], ["skills", "技能清单"], ["terminal", "终端"],
  ["voice", "语音助手"], ["device", "设备与服务"],
] as const).map(([id, name]) =>
  `<button data-view="${id}" aria-pressed="${id === "layout"}">${icon(id)}${name}${id === "voice" ? '<b id="pendingCount" hidden></b>' : ""}</button>`
).join("");

export const PREVIEW = `
  <aside class="preview card" aria-label="屏幕预览">
    <div class="section-heading">
      <h2>${icon("screen")}屏幕预览</h2>
      <span class="spec">400 × 300 · 1 BIT</span>
      <button id="btnRefreshMon" aria-label="刷新监控" title="刷新监控">${icon("reload")}</button>
    </div>
    <div class="stage">
      <div class="housing">
        <img id="previewImg" class="preview-frame" alt="400×300 黑白屏预览" tabindex="0" title="终端页点击画面即可控制" />
        <div class="faceplate" aria-hidden="true"><strong>RLCD DECK</strong><i></i><i></i><i></i></div>
      </div>
      <input id="termLiveTrap" type="text" aria-label="终端键盘输入" tabindex="-1" autocomplete="off" spellcheck="false" />
    </div>
    <div class="page-strip" aria-label="切换工作页">
      <button id="btnPageSkills"><small>01</small>技能</button>
      <button id="btnPageQuotas"><small>02</small>额度</button>
      <button id="btnPagePerf"><small>03</small>性能</button>
      <button id="btnPageTerm"><small>04</small>终端</button>
    </div>
    <div id="previewInteractiveHint" class="muted"></div>
    <div class="preview-tools row">
      <div id="pager" class="row">
        <button id="btnPrevPage" aria-label="技能上一页">${icon("left")}</button>
        <span id="pageLabel" class="mono">1/1</span>
        <button id="btnNextPage" aria-label="技能下一页">${icon("right")}</button>
      </div>
      <span id="previewState" role="status"></span>
      <div class="themes" aria-label="全局主题">
        <button id="btnThemeAscii" title="全局主题 · ASCII 终端">${icon("dark")}终端风</button>
        <button id="btnThemeCard" title="全局主题 · 极简卡片">${icon("light")}卡片风</button>
      </div>
    </div>
    <div id="previewWarnings" class="warn"></div>
  </aside>`;

export const LAYOUT_PANEL = `
  <section class="card layout-editor" data-panel="layout">
    <div class="section-heading">
      <h2>${icon("sliders")}页面设置</h2>
      <button id="resetLayout" class="plain">${icon("reset")}恢复默认</button>
    </div>
    <div class="edit-body">
      <div class="layout-heading">
        <h3 id="layoutName"></h3>
        <button id="layoutShortcut" class="plain"><span></span>${icon("arrow")}</button>
      </div>
      <div id="commandGroupRow" class="text-row" hidden>
        <span id="commandGroupLabel">命令分组</span>
        <div id="commandGroups" class="tabs" role="group" aria-labelledby="commandGroupLabel"></div>
      </div>
      <label class="text-row">页面标题<input id="layoutTitle" type="text" maxlength="24" autocomplete="off"></label>
      <label class="text-row"><span id="noteLabel">页脚文字</span><input id="layoutNote" type="text" maxlength="48" autocomplete="off"></label>
      <div class="fields-title"><strong>显示内容</strong><span id="fieldHelp" class="muted"></span></div>
      <div id="layoutFields"></div>
      <div id="layoutFeedback" role="status" class="muted"></div>
    </div>
    <div class="save-row">
      <button id="undoLayout" class="plain">撤销修改</button>
      <button id="saveLayout" class="primary">${icon("check")}应用布局</button>
    </div>
  </section>`;
