import { parseArgs } from "node:util";
import { CliError, positiveInt, requireInput } from "./protocol.js";

// One specification for help and validation. Reject accidental flags such as --group on a full replacement.
const commands = {
  status: "",
  doctor: "",
  "groups list": "",
  "groups add": "<名称> [--id ID] [--position N]",
  "groups rename": "<组> <新名称>",
  "groups move": "<组> --position N",
  "groups remove": "<组> --yes",
  "skills list": "[--group 组] [--page N]",
  "skills add": "--group 组 --cmd 触发词 --desc 简介 [--position N]",
  "skills edit": "<条目> --group 组 [--cmd 触发词] [--desc 简介] [--position N]",
  "skills remove": "<条目> --group 组 --yes",
  "skills export": "[--group 组] [--output 文件.json] [--force]",
  "skills import": "<文件.json> [--group 组] [--replace --yes]",
  "skills discover": "",
  "skills match": "<关键词> [--limit N]",
  page: "<工作页> [--group 组] [--page N]",
  preview: "[工作页] [--group 组] [--page N] [--output 文件.png] [--force]",
  theme: "<card|ascii>",
  "layout get": "<工作页>",
  "layout set": "<工作页> <文件.json>",
  sync: "",
};

export const help = [
  "RLCD Deck  ·  本机命令行",
  ...Object.entries(commands).map(([name, usage]) => ("  rlcd " + name + " " + usage).trimEnd()),
  "",
  "通用选项  --json  --port N  --dry-run  --if-version N  --help",
  "工作页    skills / quotas / performance / terminal",
  "分组      完整 ID、唯一组名或短名（codex、codex-tools、agy 等）",
  "条目      ID 或组内唯一触发词。页码和位置从 1 开始。",
  "清单保存到电脑，rlcd sync 更新设备。--dry-run 不保存、不切页、不写文件。",
  "示例      rlcd preview --group codex --page 2 --output screen.png",
  "          rlcd skills add --group agy --cmd /demo --desc 演示 --dry-run --json",
].join("\n");

const options = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  "dry-run": { type: "boolean" }, "if-version": { type: "string" },
  port: { type: "string" }, group: { type: "string" }, page: { type: "string" },
  cmd: { type: "string" }, desc: { type: "string" }, id: { type: "string" },
  limit: { type: "string" }, position: { type: "string" }, output: { type: "string", short: "o" },
  yes: { type: "boolean" }, replace: { type: "boolean" }, force: { type: "boolean" },
} as const;

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  } catch (e) {
    throw new CliError("INVALID_INPUT", (e as Error).message);
  }
}

export function readArgs(argv: string[]) {
  const { values: flags, positionals, tokens } = parse(argv);
  if (flags.help || !argv.length || positionals[0] === "help") return null;
  const root = positionals.shift() ?? "";
  const name = ["groups", "skills", "layout"].includes(root) ? root + " " + (positionals.shift() ?? "") : root;
  requireInput(Object.hasOwn(commands, name), "未知命令 " + name + "，请运行 rlcd --help");
  const op = name as keyof typeof commands;
  const usage = commands[op];
  const hint = "用法 rlcd " + op + " " + usage;
  const count = usage.match(/<[^>]+>/g)?.length ?? 0;
  requireInput(positionals.length === count || (op === "preview" && positionals.length === 1), hint);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const key = token.name;
    requireInput(!seen.has(key), "选项重复 --" + key);
    seen.add(key);
    requireInput(["json", "dry-run", "port", "if-version"].includes(key) || usage.includes("--" + key), hint);
    if (token.value !== undefined) requireInput(token.value.trim(), "--" + key + " 不能为空");
  }
  for (const key of usage.split("[")[0]!.matchAll(/--(\w+)/g)) {
    if (key[1] !== "yes") requireInput(seen.has(key[1]!), hint);
  }
  if (flags.force) requireInput(flags.output, "--force 需要 --output");
  if (flags.yes && op === "skills import") requireInput(flags.replace, "--yes 仅与 --replace 一起使用");
  if (!flags["dry-run"] && (op.endsWith(" remove") || flags.replace) && !flags.yes) {
    throw new CliError("CONFIRM_REQUIRED", "删除或替换需要 --yes，可先用 --dry-run 查看变化");
  }
  if (op === "skills edit") requireInput(flags.cmd || flags.desc || flags.position, hint);
  if (op === "skills list" && flags.page) requireInput(flags.group, "--page 需要指定 --group");
  const port = positiveInt(flags.port ?? process.env.RLCD_DECK_PORT ?? "18420", "--port");
  requireInput(port <= 65535, "端口应在 1 到 65535 之间");
  return { op, flags, args: positionals, port, dryRun: !!flags["dry-run"],
    ifVersion: flags["if-version"] ? positiveInt(flags["if-version"], "--if-version") : undefined };
}

export type Command = NonNullable<ReturnType<typeof readArgs>>;
