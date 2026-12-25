import { isWorkPage, PAGE_CATALOG, parseLayout } from "../renderer/layout.js";
import type { SkillGroup } from "../skills/store.js";
import type { DiscoveredSkill } from "../skills/scanner.js";
import type { SkillMatchCandidate } from "../skills/matcher.js";
import { help, readArgs, type Command } from "./args.js";
import { editCatalog, groupBy } from "./catalog.js";
import { connect, type ReadCredential } from "./client.js";
import { outputFile, readJson } from "./files.js";
import { CliError, positiveInt, requireInput, type CliState } from "./protocol.js";

function result(data: object, message?: string) {
  return { data, message: message ?? JSON.stringify(data, null, 2) };
}

function groupInfo(g: SkillGroup, size: number) {
  return { id: g.id, name: g.name, count: g.items.length, pages: Math.max(1, Math.ceil(g.items.length / size)) };
}

function skillPage(group: SkillGroup, size: number, requested?: string, current = 0) {
  const pages = groupInfo(group, size).pages;
  const page = requested ? positiveInt(requested, "--page") : Math.min(current + 1, pages);
  requireInput(page <= pages, group.name + " 只有 " + pages + " 页");
  return page;
}

function status(state: CliState, command: Command) {
  const { version, page, theme, device, sync, groups, itemsPerPage, groupIndex, pageIndex } = state;
  const active = groups[groupIndex];
  const current = active && { ...groupInfo(active, itemsPerPage), page: skillPage(active, itemsPerPage, undefined, pageIndex) };
  const count = groups.reduce((n, g) => n + g.items.length, 0);
  const warnings: string[] = [];
  if (!device.bound) warnings.push("尚未绑定设备，可在控制台绑定");
  else if (!device.connected) warnings.push("设备未连接，仍可管理电脑清单和预览");
  if (sync.exceedsLimit) warnings.push("清单超出板载容量");
  if (sync.pendingSync) warnings.push("有待同步的修改");
  if (sync.lastSyncError) warnings.push(sync.lastSyncError);
  const diagnostic = command.op === "doctor" ? { port: command.port, authenticated: true, warnings,
    canSync: device.connected && device.bound && !sync.exceedsLimit } : {};
  const display = page === "skills" && current ? current.name + "  第 " + current.page + "/" + current.pages + " 页" : page;
  return result({ version, page, theme, current, groupCount: groups.length, itemCount: count,
    itemsPerPage, device, sync, ...diagnostic }, [
    "RLCD Deck  127.0.0.1:" + command.port + "  " + (device.connected ? device.transport + " 已连接" : "离线"),
    display + "  ·  " + theme,
    groups.length + " 组  " + count + " 条  v" + version + "  " + sync.payloadBytes + "/" + sync.maxBytes + " B  " +
      (sync.deviceConfirmed ? "设备已确认" : "设备未确认"),
    ...(command.op === "doctor" ? (warnings.length ? warnings : ["本机授权、设备连接和清单容量正常"]) : []),
  ].join("\n"));
}

async function execute(command: Command, read?: ReadCredential) {
  const { op, flags, args, port, dryRun, ifVersion } = command;
  const api = await connect(port, read);
  const state = await api.json<CliState>("cli/state");
  const { groups, version, itemsPerPage: size } = state;
  if (ifVersion !== undefined && ifVersion !== version) {
    throw new CliError("VERSION_CONFLICT", "期望 v" + ifVersion + "，当前 v" + version + "，请重新读取清单");
  }
  const selected = flags.group ? [groupBy(groups, flags.group)] : groups;

  switch (op) {
    case "doctor":
    case "status":
      return status(state, command);
    case "groups list": {
      const rows = groups.map((g, i) => ({ ...groupInfo(g, size), position: i + 1, active: i === state.groupIndex }));
      return result({ version, groups: rows }, rows.map(g => (g.active ? "* " : "  ") + g.position + "  " +
        g.id + "  " + g.name + "  " + g.count + " 条 / " + g.pages + " 页").join("\n"));
    }
    case "skills list": {
      const items = selected.flatMap(g => {
        const page = flags.page && skillPage(g, size, flags.page);
        return g.items.map((item, i) => ({ ...item, groupId: g.id, position: i + 1, page: Math.floor(i / size) + 1 }))
          .filter(item => !page || item.page === page);
      });
      const lines: string[] = [];
      for (const g of selected) {
        lines.push(g.name + "  (" + g.id + ")");
        for (const item of items.filter(i => i.groupId === g.id)) {
          lines.push("  " + item.position + "  " + item.trigger + "  " + item.summary + "  [" + item.id + "]");
        }
      }
      return result({ version, items }, lines.join("\n"));
    }
    case "skills discover": {
      const { skills } = await api.json<{ skills: DiscoveredSkill[] }>("discover");
      return result({ skills }, skills.map(s => s.trigger + "  " + s.name + "  (" + s.source + ")").join("\n") || "未发现技能");
    }
    case "skills match": {
      const limit = positiveInt(flags.limit ?? "3", "--limit");
      requireInput(limit <= 20 && args[0]!.trim(), "请提供关键词，--limit 可选 1 到 20");
      const query = new URLSearchParams({ q: args[0]!, topK: String(limit) });
      const data = await api.json<{ matches: SkillMatchCandidate[] }>("skills/match?" + query);
      return result(data, data.matches.map(s => s.trigger + "  " + s.summary).join("\n") || "无匹配技能");
    }
    case "skills export": {
      const bundle = { groups: selected };
      if (!flags.output) return result(bundle);
      const file = await outputFile(flags.output, JSON.stringify(bundle, null, 2) + "\n", dryRun, !!flags.force);
      return result({ ...file, version, groupCount: selected.length }, (dryRun ? "拟导出 " : "已导出 ") + file.output);
    }
    case "page":
    case "preview": {
      const page = args[0] ?? (flags.group || flags.page ? "skills" : state.page);
      requireInput(isWorkPage(page), "工作页可选 skills、quotas、performance、terminal");
      requireInput(page === "skills" || !(flags.group || flags.page), "只有 skills 支持 --group 和 --page");
      const group = page === "skills" ? (flags.group ? selected[0] : groups[state.groupIndex]) : undefined;
      requireInput(page !== "skills" || group, "未找到当前分组");
      const pageNumber = group && skillPage(group, size, flags.page, flags.group ? 0 : state.pageIndex);
      const target = { page, groupId: group?.id, pageNumber };
      const body = { page, expectedVersion: version, ...(group && pageNumber ?
        { groupIndex: groups.indexOf(group), pageIndex: pageNumber - 1 } : {}) };
      const title = group ? group.name + "  第 " + pageNumber + " 页" : PAGE_CATALOG[page].title;
      if (op === "page") {
        if (!dryRun) await api.json("page", "POST", body);
        return result(target, (dryRun ? "拟切换到 " : "已选择 ") + title);
      }
      const query = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)]));
      const { png, ...meta } = await api.preview(query);
      const file = await outputFile(flags.output ?? "screen.png", png, dryRun, !!flags.force);
      return result({ ...target, ...file, ...meta }, [
        title + "  ·  " + (dryRun ? "拟输出 " : "") + file.output,
        "截断 " + meta.truncated + " 条" + (meta.missingOfflineChars ? "，离线缺字 " + meta.missingOfflineChars : ""),
      ].join("\n"));
    }
    case "theme": {
      const theme = args[0];
      requireInput(theme === "card" || theme === "ascii", "主题可选 card 或 ascii");
      if (!dryRun) await api.json("theme", "POST", { theme });
      return result({ theme }, (dryRun ? "拟切换主题 " : "已选择主题 ") + theme);
    }
    case "layout get":
    case "layout set": {
      const page = args[0];
      requireInput(isWorkPage(page), "工作页可选 skills、quotas、performance、terminal");
      if (op === "layout get") return result({ page, ...state.layouts[page], available: PAGE_CATALOG[page].fields });
      const layout = parseLayout(page, await readJson(args[1]!));
      requireInput(layout, "布局无效，请用 rlcd layout get " + page + " 查看可用字段");
      if (!dryRun) await api.json("layout", "PUT", { page, layout });
      return result({ page, layout }, (dryRun ? "拟保存布局 " : "已保存布局 ") + page);
    }
    case "sync": {
      const { sync, device } = state;
      if (dryRun) {
        const canSync = device.connected && device.bound && !sync.exceedsLimit;
        return result({ ...sync, device, canSync, sent: false }, "清单 v" + version + "  " + sync.payloadBytes + "/" +
          sync.maxBytes + " B  " + (!canSync ? "暂不可同步，请运行 rlcd doctor" : sync.deviceConfirmed ? "设备已确认" : "可以同步"));
      }
      const data = await api.json("device/sync", "POST", { expectedVersion: version });
      return result(data, (data.alreadyUpToDate ? "设备已是最新版本 v" : "设备已确认 v") + data.version);
    }
    default: {
      const { groups: updated, ...diff } = await editCatalog(groups, command);
      const changed = diff.changes.length > 0;
      const saved = changed
        ? await api.json("groups", "PUT", { groups: updated, expectedVersion: version, dryRun })
        : { saved: false, version, payloadBytes: state.sync.payloadBytes, maxBytes: state.sync.maxBytes };
      const summary = !changed ? "无变化" : dryRun ? "拟保存到电脑" : "已保存到电脑";
      return result({ ...saved, ...diff, changed, previousVersion: version,
        groupCount: updated.length, itemCount: updated.reduce((n, g) => n + g.items.length, 0) },
        [summary + "  v" + saved.version + "  " + saved.payloadBytes + "/" + saved.maxBytes + " B",
          ...diff.changes.map(g => g.name + "  " + g.before + " → " + g.after + " 条  " +
            (g.position ? "第 " + g.position + " 组" : "删除分组"))].join("\n"));
    }
  }
}

export async function runCli(argv: string[], read?: ReadCredential) {
  const json = argv.includes("--json");
  try {
    const command = readArgs(argv);
    const { data, message } = command ? await execute(command, read) : result({ help }, help);
    const dry = command?.dryRun ? { dryRun: true } : {};
    return { exitCode: 0, text: json ? JSON.stringify({ ok: true, ...data, ...dry }) : message };
  } catch (e) {
    const error = e as NodeJS.ErrnoException;
    const code = error.code ?? "CLI_ERROR";
    return { exitCode: code === "INVALID_INPUT" || code === "CONFIRM_REQUIRED" ? 2 : 1,
      text: json ? JSON.stringify({ ok: false, error: { code, message: error.message } }) : code + "  " + error.message };
  }
}
