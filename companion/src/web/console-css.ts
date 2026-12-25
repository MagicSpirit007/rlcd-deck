export const CONSOLE_CSS = `
:root {
  --bg: #f4f5f3; --panel: #fff; --ink: #191c1b; --muted: #666c69; --line: #e3e6e3;
  --edge: #d4d9d6; --danger: #a12e25; --ok: #137052; --focus: #247664;
  --mono: "Cascadia Mono", Consolas, monospace;
  font: 14px/1.55 "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  color: var(--ink); background: var(--bg); accent-color: var(--ink);
}
* { box-sizing: border-box; }
[hidden] { display:none !important; }
body, h1, h2, h3 { margin: 0; }
button, input, select, textarea {
  font: inherit; font-size: 13px; color: inherit; border: 1px solid var(--edge);
  border-radius: 8px; background: var(--panel); min-width: 0; max-width: 100%;
}
button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  cursor: pointer; font-weight: 500; min-height: 35px; padding: 6px 13px;
  transition: background 120ms, border-color 120ms, color 120ms;
}
button:not(:disabled):hover { border-color: #9ea4a1; background: #f0f2ef; }
button:disabled { opacity: .48; cursor: not-allowed; }
button.primary, button.tab.active { background: var(--ink); border-color: var(--ink); color: white; }
button.primary:not(:disabled):hover { background: #353936; border-color: #353936; }
button.danger { color: var(--danger); }
button.danger:not(:disabled):hover { border-color: #e7b7ad; background:#fff7f6; }
button.plain { border-color: transparent; color: var(--muted); background: transparent; padding: 4px 8px; }
button.plain svg { width: 16px; }
button svg { flex-shrink: 0; }
input:not([type=checkbox]), select, textarea { padding: 8px 11px; }
input::placeholder, textarea::placeholder { color: #777d7a; }
textarea { resize: vertical; }
input[type=checkbox] { margin: 0 4px 0 0; width: 16px; height: 16px; vertical-align: middle; }
input[type=number] { min-width: 78px; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.row, .tabs { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; min-width: 0; }
.row > input[style*="flex:1"], .row > textarea { flex-basis: 145px !important; }
.row > select[style*="flex:1"] { flex-basis: 160px !important; }
.mono, .spec { font-family: var(--mono); }
.muted, .ok, .warn, #previewState { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.warn { color: var(--danger); }
.ok { color: var(--ok); }
.muted:empty, .warn:empty, .ok:empty { display: none; }
header { background: #fff; border-bottom: 1px solid var(--line); }
.wrap, .grid { max-width: 1216px; margin: 0 auto; padding-inline: 28px; }
.top, .brand, .status, nav, .section-heading, h2, .layout-heading, .fields-title, .save-row {
  display: flex; align-items: center;
}
.top { justify-content: space-between; min-height: 76px; gap: 20px; }
.brand { gap: 12px; }
.brand img { width: 38px; height: 38px; image-rendering: pixelated; }
.brand h1 { font-size: 23px; font-weight: 700; letter-spacing: -.9px; white-space: nowrap; }
.brand span { border-left: 1px solid var(--edge); padding-left: 15px; margin-left: 4px; color: var(--muted); font-size: 14px; }
.status { gap: 20px; color: #545b57; font-size: 13px; }
.status > span { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
#hdrWs::before, #hdrLink::before, #previewState::before {
  content: ""; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #979d9a;
}
#hdrWs.on::before, #hdrLink.on::before { background: #1b946c; box-shadow: 0 0 0 3px #e5f4ec; }
.status .sync { border-left: 1px solid var(--line); padding-left: 20px; }
nav { gap: 34px; overflow-x: auto; }
nav button {
  border: 0; border-radius: 0; background: none; font-size: 14px; color: var(--muted);
  white-space: nowrap; padding: 10px 2px 14px; gap: 8px; border-bottom: 3px solid transparent;
}
nav button[aria-pressed=true], nav button:not(:disabled):hover {
  color: var(--ink); font-weight: 600; border-color: var(--ink); background: transparent;
}
nav button:focus-visible { outline-offset: -2px; }
#pendingCount { background: var(--danger); color: white; padding: 1px 6px; font-size: 11px; border-radius: 6px; }
.grid { display: grid; grid-template-columns: minmax(466px, 1fr) minmax(0, 1.09fr); align-items: start; gap: 24px; padding-block: 30px 48px; }
.card, .login-box {
  min-width: 0; border: 1px solid var(--line); background: var(--panel); border-radius: 18px;
  box-shadow: 0 2px 4px #20252005, 0 6px 20px #20252003;
}
.login-box { display: flex; flex-direction: column; max-width: 400px; margin: 10vh auto; padding: 32px; gap: 18px; }
.login-box img { width: 52px; image-rendering: pixelated; }
.login-box h2 { font-size: 21px; }
.login-box input, .login-box button { min-height: 44px; }
.panels { min-width: 0; display: grid; gap: 20px; }
h2 { gap: 10px; font-size: 17px; font-weight: 600; }
h2 svg { width: 20px; height: 20px; }
.section-heading { min-height: 66px; justify-content: space-between; gap: 12px; padding: 0 24px; border-bottom: 1px solid var(--line); }
.preview { position: sticky; top: 18px; overflow: hidden; }
.spec { font-size: 12px; letter-spacing: .04em; color: var(--muted); margin-left: auto; }
#btnRefreshMon, #pager button, .moves button { width: 32px; min-height: 32px; padding: 0; }
.stage {
  display: grid; justify-items: center; align-items: center; padding: 38px 18px;
  background: radial-gradient(#cfd3cf .85px, transparent 1px) center / 12px 12px, #eef0ed;
  border-bottom: 1px solid var(--line); grid-template-columns: minmax(0,1fr);
  container-type: inline-size;
}
.housing {
  max-width: 100%; width: 434px; padding: 16px 16px 0; border-radius: 16px;
  border: 1px solid #121413; background: #252826;
  box-shadow: inset 0 2px 0 #ffffff30, inset 0 -2px 0 #0005, 0 2px 0 #151816, 0 12px 16px -6px #15191538;
}
.preview-frame {
  display: block; width: 100%; height: auto; aspect-ratio: 4/3; background: white;
  image-rendering: pixelated; border-radius: 2px; box-shadow: 0 0 0 2px #111; user-select: none;
}
/* Rounding to nearest-neighbour drops entire strokes below the native size. */
@container (width < 434px) { .preview-frame { image-rendering: auto; } }
.faceplate { height: 32px; display: flex; align-items: center; gap: 9px; color: #babebb; }
.faceplate strong { font: bold 10px var(--mono); letter-spacing: 2px; margin-right: auto; }
.faceplate i { display: block; width: 23px; height: 5px; background: #101210; border-radius: 5px; box-shadow: 0 1px 0 #ffffff29; }
#termLiveTrap { position: fixed; left: -9999px; top: -9999px; width: 1px; height: 1px; opacity: 0; }
.page-strip { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 8px; padding: 20px 22px 0; }
.page-strip button { min-height: 42px; gap: 9px; padding: 6px; font-size: 14px; }
.page-strip small { font: 12px var(--mono); color: #737b76; }
.page-strip .primary small { color: #d3d9d5; }
.preview-tools { padding: 18px 22px 22px; justify-content: space-between; }
#pager { font-size: 13px; gap: 7px; }
#pager button { width: 24px; min-height: 28px; border-color: transparent; }
#previewState { font-size: 12px; }
#previewState::before { margin-right: 7px; vertical-align: 1px; }
#previewState.draft::before { background: #b97512; }
.themes { display: flex; padding: 3px; border-radius: 9px; background: #f0f2f0; }
.themes button { background: transparent; border: 0; color: var(--muted); font-size: 12px; padding: 4px 10px; min-height: 29px; border-radius: 6px; }
.themes button.primary { background: #fff; color: var(--ink); box-shadow: 0 1px 4px #10161021; }
.themes button.primary:not(:disabled):hover { background: white; }
.themes button svg { width: 15px; }
#previewWarnings { margin: -4px 24px 20px; font-size: 12px; }
#previewInteractiveHint { margin: 12px 24px 0; font-size: 12px; }
.edit-body { padding: 20px 26px 0; }
.layout-heading, .fields-title { justify-content: space-between; gap: 8px; }
.layout-heading { margin-bottom: 18px; }
.layout-heading h3 { font-size: 21px; letter-spacing: -.35px; font-weight: 600; }
#layoutShortcut { color: var(--ink); }
.text-row { display: grid; grid-template-columns: 84px minmax(0,1fr); align-items: center; margin: 12px 0; }
.text-row input { width: 100%; min-height: 40px; }
#commandGroups, #groupTabs { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,158px),1fr)); }
.tabs .tab { min-height: 38px; height: 100%; padding-inline: 10px; justify-content: space-between; text-align: left; overflow-wrap: anywhere; }
.tabs .tab::after { content: attr(data-count); font-size: 12px; opacity: .8; white-space: nowrap; }
.fields-title { margin: 25px 0 6px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
.fields-title .muted { font-size: 12px; }
.field { min-height: 44px; display: flex; align-items: center; gap: 12px; }
.field + .field { border-top: 1px solid #eef0ee; }
.layout-editor { container-type: inline-size; }
@container (width >= 465px) {
  #layoutFields.meters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 28px; }
  #layoutFields.meters .field:nth-child(2) { border-top: 0; }
  #layoutFields.meters .field { min-height: 48px; }
  #layoutFields.meters .field:nth-child(5) { grid-column: 1; }
}
.field label { flex: 1; display: flex; align-items: center; justify-content: space-between; padding-block: 10px; cursor: pointer; }
.field input[type=checkbox] { appearance: none; margin: 0; width: 36px; height: 21px; border-radius: 16px; border: 0; background: #cfd3d0; padding: 3px; cursor: pointer; }
.field input::after { content: ""; display:block; background: white; width: 15px; height: 15px; border-radius: 50%; box-shadow: 0 1px 2px #0001; }
.field input:checked { background: var(--ink); }
.field input:checked::after { transform: translateX(15px); }
.moves { display: flex; gap: 2px; }
.moves button { width: 28px; min-height: 28px; font: 16px var(--mono); color: #575f5a; border-color: transparent; }
#layoutFeedback { font-size: 12px; margin: 14px 0 18px; min-height: 19px; }
.save-row { border-top: 1px solid var(--line); padding: 16px 24px; justify-content: flex-end; gap: 12px; }
#saveLayout { min-width: 134px; min-height: 40px; }
.settings { display: flex; flex-direction: column; gap: 16px; padding: 22px; }
.settings h2 { justify-content: space-between; flex-wrap: wrap; font-size: 16px; border-bottom: 1px solid var(--line); padding-bottom: 14px; }
.settings h3 { font-size: 14px; border-top: 1px solid var(--line); padding-top: 18px; margin-top: 4px; }
.settings .row, .tabs { gap: 8px; }
.settings .row label { color: #424845; }
#monSummary { display: grid; gap: 10px; }
#monSummary .sources { display: grid; grid-template-columns: repeat(auto-fit, minmax(105px, 1fr)); gap: 6px; }
#monSummary .sources span {
  display: flex; justify-content: space-between; padding: 6px 10px; border-radius: 6px;
  background: var(--bg); color: var(--ink); font: 12px/1.6 var(--mono);
}
#monSummary .sources b { font: 12px/1.6 "Microsoft YaHei UI", sans-serif; color: var(--muted); }
#monSummary .sources b.on { color: var(--ok); font-weight: bold; }
.datasource { display: flex; flex-wrap: wrap; gap: 4px; justify-content: space-between; }
.datasource span:first-child { color: var(--ink); }
.datasource span:last-child { margin-left: auto; }
.scroll { max-height: 490px; overflow: auto; display: flex; flex-direction: column; gap: 6px; }
.disc-item { display: flex; flex-direction: column; gap: 5px; padding: 10px 4px; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.disc-top, .cb-item { display: flex; justify-content: space-between; align-items: center; gap: 8px; overflow-wrap: anywhere; }
.cb-item { padding: 8px; font-size: 13px; background: var(--bg); border-radius: 8px; }
.skill-row { display: grid; grid-template-columns: 16px minmax(70px,1fr) minmax(120px,2fr) auto; gap: 6px; align-items: center; padding: 4px; }
.skill-row input { width: 100%; }
.skill-row.drag-over { outline: 1px dashed #141716; outline-offset: -1px; background: var(--bg); }
.drag-handle { cursor: grab; user-select:none; color: #757b77; }
.skill-row .row { gap: 3px; }
.skill-row button { padding: 2px; min-width: 27px; min-height: 30px; }
@media (max-width: 1030px) {
  .wrap, .grid { padding-inline: 16px; }
  .grid { gap: 16px; grid-template-columns: minmax(392px, 1fr) minmax(0, 1.1fr); }
  .stage { padding: 30px 12px; }
  .settings, .edit-body { padding-inline: 16px; }
  .preview-tools { padding-inline: 14px; gap: 6px; }
  .skill-row { grid-template-columns: 14px minmax(0,1fr) auto; }
  .skill-row > input:nth-of-type(2) { grid-column: 2/-1; grid-row: 2; }
}
@media (max-width: 860px) {
  .grid { grid-template-columns: minmax(0, 1fr); max-width: 660px; padding-block: 18px; }
  .preview { position: static; }
  .brand span, .status .sync { display: none; }
  .top { min-height: 64px; }
  nav { gap: 22px; }
  .stage { padding: 22px 14px; }
  .login-box { margin: 8vh auto; }
}
@media (max-width: 530px) {
  .wrap, .grid { padding-inline: 12px; }
  .top, .status { gap: 10px; }
  .status, .fields-title .muted { font-size: 11px; }
  .brand { gap: 7px; }
  .brand h1 { font-size: 18px; }
  .brand img { width: 30px; height: 30px; }
  nav { gap: 16px; }
  nav button { font-size: 13px; gap: 4px; }
  nav svg { display: none; }
  .section-heading { padding: 0 14px; min-height: 56px; gap: 8px; }
  .section-heading h2 { font-size: 15px; }
  .page-strip { padding: 14px 12px 0; gap: 5px; }
  .page-strip button { font-size: 13px; gap: 4px; min-height: 38px; }
  .page-strip small { font-size: 10px; }
  .preview-tools { padding: 12px; }
  .themes button { padding: 4px 7px; }
  .themes svg { display: none; }
  .login-box { margin-inline: 14px; }
  #previewState { font-size: 11px; }
  .save-row { padding: 14px; }
  .text-row { grid-template-columns: 76px minmax(0,1fr); }
}
@media (min-width: 861px) and (max-height: 820px) {
  .preview { top: 8px; }
  .stage { padding-block: 20px; }
  .top { min-height: 62px; }
  .grid { padding-block: 18px; }
  .section-heading { min-height: 54px; }
  .edit-body { padding-top: 14px; }
  .layout-heading { margin-bottom: 12px; }
  .fields-title { margin-top: 17px; }
  .preview-tools { padding-block: 14px; }
  .save-row { padding-block: 12px; }
  #layoutFeedback { margin-block: 12px; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;
