import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SkillGroup, SkillItem } from "../skills/store.js";
import type { Command } from "./args.js";
import { readJson } from "./files.js";
import { CliError, positiveInt, requireInput } from "./protocol.js";

function unique<T>(results: T[], ref: string): T {
  if (!results.length) throw new CliError("NOT_FOUND", "找不到 " + ref);
  if (results.length !== 1) throw new CliError("AMBIGUOUS", ref + " 有多个匹配，请指定完整 ID");
  return results[0]!;
}

export function groupBy(groups: SkillGroup[], ref: string): SkillGroup {
  const id = ref.toLowerCase();
  const exact = groups.filter(g => g.id === ref);
  if (exact.length) return unique(exact, ref);
  const alias = id === "agy" ? "grp-quick" : "grp-" + id;
  return unique(groups.filter(g => g.id.toLowerCase() === alias || g.name.toLowerCase() === id), ref);
}

function text(value: unknown, max: number, field: string, allowEmpty = false): string {
  requireInput(typeof value === "string" && (allowEmpty || value.trim()) && value.trim().length <= max &&
    !/[\x00-\x1f\x7f]/.test(value), field + " 应为" + (allowEmpty ? "" : "非空") + "单行文本，最多 " + max + " 个字符");
  return value.trim();
}

function record(value: unknown): Record<string, unknown> {
  requireInput(value && typeof value === "object" && !Array.isArray(value), "清单中的分组和条目必须是 JSON 对象");
  return value as Record<string, unknown>;
}

function newId(prefix: string) {
  return prefix + "-" + randomBytes(6).toString("hex");
}

function putAt<T>(list: T[], target: T, position?: string) {
  const current = list.indexOf(target);
  if (current !== -1) {
    if (!position) return;
    list.splice(current, 1);
  }
  const index = position ? positiveInt(position, "--position") - 1 : list.length;
  requireInput(index <= list.length, "位置超出范围，可选 1 到 " + (list.length + 1));
  list.splice(index, 0, target);
}

function checkUnique(values: string[], field: string) {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new CliError("DUPLICATE", field + " 重复 " + value);
    seen.add(value);
  }
}

// Imports can update known IDs or merge by an exact trigger within one group.
// Preserve metadata and order unless the user explicitly requests replacement.
function mergeItems(base: SkillItem[], raw: unknown, replace: boolean): SkillItem[] {
  requireInput(Array.isArray(raw), "分组需要 items 数组");
  const items = replace ? [] : base.slice();
  const imported: SkillItem[] = [];
  for (const entry of raw) {
    const row = record(entry);
    const id = row.id === undefined ? undefined : text(row.id, 128, "条目 ID");
    const trigger = text(row.trigger ?? row.cmd, 48, "触发词");
    const summary = text(row.summary ?? row.desc, 120, "简介", true);
    const matches = base.filter(it => id ? it.id === id : it.trigger === trigger);
    const old = matches.length ? unique(matches, id ?? trigger) : undefined;
    const item: SkillItem = { ...old, id: id ?? old?.id ?? newId("sk"), trigger, summary };
    if (row.source !== undefined) item.source = text(row.source, 256, "来源");
    if (row.optIn !== undefined) {
      requireInput(typeof row.optIn === "boolean", "optIn 必须是布尔值");
      item.optIn = row.optIn;
    }
    imported.push(item);
    if (old && !replace) items[base.indexOf(old)] = item;
    else items.push(item);
  }
  checkUnique(imported.map(it => it.id), "导入条目 ID");
  checkUnique(imported.map(it => it.trigger), "导入触发词");
  checkUnique(items.map(it => it.trigger), "同组触发词");
  return items;
}

function importGroups(groups: SkillGroup[], input: unknown, ref: string | undefined, replace: boolean): SkillGroup[] {
  if (ref) {
    const target = groupBy(groups, ref);
    const raw = Array.isArray(input) ? input : record(input);
    let items: unknown;
    if (Array.isArray(raw)) items = raw;
    else if (Array.isArray(raw.groups)) {
      requireInput(raw.groups.length === 1, "--group 只能导入单组文件或条目数组");
      items = record(raw.groups[0]).items;
    } else items = raw.items;
    target.items = mergeItems(target.items, items, replace);
    return groups;
  }

  const rows = Array.isArray(input) ? input : record(input).groups;
  requireInput(Array.isArray(rows) && rows.length, "请提供非空 groups 数组，或用 --group 指定条目所属组");
  const output = replace ? [] : groups.slice();
  const imported: SkillGroup[] = [];
  for (const entry of rows) {
    const row = record(entry);
    requireInput(Array.isArray(row.items), "导入条目数组时请指定 --group");
    const id = row.id === undefined ? undefined : text(row.id, 128, "分组 ID");
    const name = text(row.name, 32, "组名");
    const matched = groups.filter(g => id ? g.id === id : g.name === name);
    const old = matched.length ? unique(matched, id ?? name) : undefined;
    const group = { id: id ?? old?.id ?? newId("grp"), name, items: mergeItems(old?.items ?? [], row.items, replace) };
    imported.push(group);
    if (old && !replace) output[groups.indexOf(old)] = group;
    else output.push(group);
  }
  checkUnique(imported.map(g => g.id), "导入分组 ID");
  checkUnique(imported.map(g => g.name), "导入组名");
  return output;
}

export async function editCatalog(before: SkillGroup[], { op, args, flags }: Command) {
  let groups = structuredClone(before);
  let groupId: string | undefined;
  let itemId: string | undefined;
  if (op === "skills import") {
    groups = importGroups(groups, await readJson(args[0]!), flags.group, !!flags.replace);
  } else if (op === "groups add") {
    groupId = flags.id ? text(flags.id, 128, "分组 ID") : newId("grp");
    putAt(groups, { id: groupId, name: text(args[0], 32, "组名"), items: [] }, flags.position);
  } else if (op.startsWith("groups ")) {
    const group = groupBy(groups, args[0]!);
    groupId = group.id;
    if (op === "groups rename") group.name = text(args[1], 32, "组名");
    if (op === "groups move") putAt(groups, group, flags.position);
    if (op === "groups remove") {
      requireInput(groups.length > 1, "请至少保留一个分组");
      groups.splice(groups.indexOf(group), 1);
    }
  } else {
    const group = groupBy(groups, flags.group!);
    groupId = group.id;
    const items = group.items;
    if (op === "skills add") {
      itemId = newId("sk");
      putAt(items, { id: itemId, trigger: text(flags.cmd, 48, "触发词"), summary: text(flags.desc, 120, "简介"),
        source: "manual" }, flags.position);
    } else {
      const ref = args[0]!;
      const item = unique(items.filter(it => it.id === ref || it.trigger === ref), ref);
      itemId = item.id;
      if (op === "skills remove") items.splice(items.indexOf(item), 1);
      else {
        if (flags.cmd !== undefined) item.trigger = text(flags.cmd, 48, "触发词");
        if (flags.desc !== undefined) item.summary = text(flags.desc, 120, "简介");
        putAt(items, item, flags.position);
      }
    }
    checkUnique(items.map(it => it.trigger), "同组触发词");
  }
  checkUnique(groups.map(g => g.id), "分组 ID");
  checkUnique(groups.map(g => g.name.toLowerCase()), "组名");
  checkUnique(groups.flatMap(g => g.items.map(it => it.id)), "条目 ID");
  const changes = groups.flatMap((g, i) => {
    const old = before.find(b => b.id === g.id);
    if (isDeepStrictEqual(old, g) && before[i]?.id === g.id) return [];
    return [{ id: g.id, name: g.name, before: old?.items.length ?? 0, after: g.items.length, position: i + 1 }];
  });
  for (const old of before) {
    if (!groups.some(g => g.id === old.id)) changes.push({ id: old.id, name: old.name, before: old.items.length, after: 0, position: 0 });
  }
  return { groups, changes, groupId, itemId };
}
