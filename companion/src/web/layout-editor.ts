import { PAGE_CATALOG } from "../renderer/layout.js";

// Included in the same script as the existing session and preview handlers.
// Only the fixed catalog is interpolated. All user strings go through DOM properties.
export const LAYOUT_EDITOR = `
    const catalog = ${JSON.stringify(PAGE_CATALOG)};
    const pageButtons = { skills: "btnPageSkills", quotas: "btnPageQuotas", performance: "btnPagePerf", terminal: "btnPageTerm" };
    const shortcuts = {
      skills: ["skills", "编辑清单"], quotas: ["device", "管理余额"],
      performance: ["device", "设备设置"], terminal: ["terminal", "终端设置"],
    };
    const drafts = new Map();
    // Remember hidden rows in the editor so toggling a switch does not move it.
    const rowOrders = new Map();
    let lastLayoutKey = "";
    let previewRequest = 0;
    let saving = false;

    function showView(name) {
      document.querySelectorAll("[data-panel]").forEach((el) => { el.hidden = el.dataset.panel !== name; });
      document.querySelectorAll("[data-view]").forEach((el) => el.setAttribute("aria-pressed", String(el.dataset.view === name)));
      if (name === "skills" && !discovered.length) void scanPool().catch((e) => { $("customDirsList").textContent = e.message; });
      window.scrollTo(0, 0);
    }
    document.querySelectorAll("[data-view]").forEach((el) => { el.onclick = () => showView(el.dataset.view); });
    $("layoutShortcut").onclick = () => showView(shortcuts[state.activePage][0]);

    function feedback(message, kind = "muted") {
      $("layoutFeedback").textContent = message;
      $("layoutFeedback").className = kind;
    }

    function renderLayout(force = false) {
      if (!state) return;
      const page = state.activePage;
      const spec = catalog[page];
      const draft = drafts.get(page);
      const saved = state.layouts[page];
      const layout = draft || saved;
      const key = page + JSON.stringify(layout) + Boolean(draft);
      for (const [id, btn] of Object.entries(pageButtons)) {
        $(btn).setAttribute("aria-pressed", String(page === id));
      }
      $("pager").hidden = page !== "skills";
      $("commandGroupRow").hidden = page !== "skills" || state.groups.length < 2;
      $("previewState").className = draft ? "draft" : "";
      $("previewState").textContent = draft ? "草稿预览" : deviceStatus.connected ? "在线预览" : "本地预览";
      $("saveLayout").disabled = saving;
      $("undoLayout").disabled = !draft || saving;
      if (!force && key === lastLayoutKey) return;
      lastLayoutKey = key;
      $("layoutName").textContent = spec.title;
      $("layoutShortcut").querySelector("span").textContent = shortcuts[page][1];
      $("layoutTitle").placeholder = page === "skills" ? "跟随当前分组名称" : spec.title;
      if ($("layoutTitle").value !== layout.title) $("layoutTitle").value = layout.title;
      $("noteLabel").textContent = page === "terminal" ? "右侧提示" : "页脚文字";
      if ($("layoutNote").value !== layout.note) $("layoutNote").value = layout.note;
      $("layoutNote").placeholder = "留空使用默认提示";
      $("fieldHelp").textContent = page === "skills" ? "触发词和简介至少保留一项"
        : page === "terminal" ? "终端正文始终保留"
        : page === "quotas" ? "上下移动可调整行序" : "上下移动可调整仪表顺序";
      const box = $("layoutFields");
      box.classList.toggle("meters", page === "performance");
      box.replaceChildren();
      const sortable = spec.sortable;
      const ordered = layout.fields.filter((id) => sortable.includes(id));
      let order = rowOrders.get(page) || sortable;
      if (order.filter((id) => ordered.includes(id)).some((id, i) => id !== ordered[i])) {
        let i = 0;
        order = order.map((id) => ordered.includes(id) ? ordered[i++] : id);
      }
      rowOrders.set(page, order);
      const all = [...order, ...Object.keys(spec.fields).filter((id) => !sortable.includes(id))];
      for (const id of all) {
        const row = document.createElement("div");
        row.className = "field";
        if (sortable.includes(id)) {
          const moves = document.createElement("div");
          moves.className = "moves";
          const at = ordered.indexOf(id);
          for (const dir of [-1, 1]) {
            const button = document.createElement("button");
            button.textContent = dir === -1 ? "↑" : "↓";
            button.title = (dir === -1 ? "上移" : "下移") + spec.fields[id];
            button.setAttribute("aria-label", button.title);
            button.disabled = at < 0 || !ordered[at + dir];
            button.onclick = () => {
              const next = [...ordered];
              [next[at], next[at + dir]] = [next[at + dir], next[at]];
              changeLayout({ fields: next.concat(layout.fields.filter((k) => !sortable.includes(k))) });
            };
            moves.appendChild(button);
          }
          row.appendChild(moves);
        }
        const label = document.createElement("label");
        label.textContent = spec.fields[id];
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.checked = layout.fields.includes(id);
        toggle.dataset.field = id;
        toggle.onchange = () => {
          const selected = all.filter((k) => k === id ? toggle.checked : layout.fields.includes(k));
          if ((spec.required.length && !spec.required.some((k) => selected.includes(k))) ||
              (page !== "terminal" && !selected.length)) {
            toggle.checked = true;
            feedback(spec.required.length ? "触发词和简介至少保留一项" : "至少保留一项显示内容", "warn");
            return;
          }
          changeLayout({ fields: selected });
          box.querySelector('[data-field="' + id + '"]').focus({ preventScroll: true });
        };
        label.appendChild(toggle);
        row.appendChild(label);
        box.appendChild(row);
      }
      feedback(draft ? "正在预览草稿，应用后才会更改在线屏幕。" : "布局保存在电脑上，连接设备时生效。");
    }

    function changeLayout(patch) {
      if (!state) return;
      const page = state.activePage;
      const saved = state.layouts[page];
      const next = { ...(drafts.get(page) || saved), ...patch };
      if (JSON.stringify(next) === JSON.stringify(saved)) drafts.delete(page);
      else drafts.set(page, next);
      renderLayout();
      schedulePreviewRefresh();
    }

    $("layoutTitle").oninput = () => changeLayout({ title: $("layoutTitle").value });
    $("layoutNote").oninput = () => changeLayout({ note: $("layoutNote").value });
    $("resetLayout").onclick = () => {
      rowOrders.delete(state.activePage);
      changeLayout({ title: "", note: "", fields: Object.keys(catalog[state.activePage].fields) });
    };
    $("undoLayout").onclick = () => {
      drafts.delete(state.activePage);
      rowOrders.delete(state.activePage);
      renderLayout(true);
      schedulePreviewRefresh();
    };
    $("saveLayout").onclick = async () => {
      if (!state || saving) return;
      const page = state.activePage;
      const originalDraft = drafts.get(page);
      const layout = originalDraft || state.layouts[page];
      saving = true;
      renderLayout();
      try {
        const result = await api("PUT", "/api/layout", { page, layout });
        state.layouts[page] = result.layout;
        if (drafts.get(page) === originalDraft) drafts.delete(page);
        renderLayout();
        if (page === state.activePage && !drafts.has(page)) {
          feedback(deviceStatus.connected ? "已保存，设备在线时使用此布局。" : "已保存到电脑，连接设备后自动使用。", "ok");
        }
        schedulePreviewRefresh();
      } catch (err) {
        feedback("保存失败 · " + err.message, "warn");
      } finally {
        saving = false;
        renderLayout();
      }
    };
    window.addEventListener("beforeunload", (event) => {
      if (drafts.size || hasUnsavedGroupEdits) {
        event.preventDefault();
        event.returnValue = true;
      }
    });
`;
