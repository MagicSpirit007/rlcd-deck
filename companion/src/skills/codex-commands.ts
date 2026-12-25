import type { SkillGroup, SkillItem } from "./store.js";

// The v1 offline LVGL layout has a fixed 99 px trigger column. These presets
// exceed it in Montserrat 14. Preserve cmd and show the full spelling on the
// second line of its 232 px description, without modifying the editable list.
const wideCommands = new Set([
  "/cloud-environment", "$skill-installer", "/mcp verbose",
  "/experimental", "/setup-default-sandbox", "/debug-config",
]);

export function offlineSummary(item: SkillItem): string {
  return item.source === "codex" && wideCommands.has(item.trigger) && !item.summary.includes(item.trigger)
    ? item.summary + "\n" + item.trigger
    : item.summary;
}

// See docs/DISPLAY.md for the desktop, CLI and skill references.
// Keep related commands together in rows of six. IDs follow the trigger, not its position.
function group(id: string, name: string, entries: [string, string][]): SkillGroup {
  return {
    id, name,
    items: entries.map(([trigger, summary]) => ({
      id: "codex-" + (trigger.slice(1).replaceAll(" ", "-") || "picker"),
      trigger, summary, source: "codex",
    })),
  };
}

export function createCodexGroups(): SkillGroup[] {
  return [
    group("grp-codex", "Codex 常用命令", [
      // Original first page, including its saved IDs.
      ["/init", "为项目生成 AGENTS.md 模板"],
      ["/review", "审查代码改动，找出潜在问题"],
      ["/fork", "复制当前对话，另试一种方案"],
      ["/side", "临时提问，不打断主任务"],
      ["/status", "查看上下文用量和额度"],
      ["$imagegen", "按描述生成图片或修改原图"],

      ["/plan", "先拆解任务，拟定多步计划"],
      ["/goal", "设定目标，持续推进任务"],
      ["/model", "为当前对话选择模型"],
      ["/fast", "切换快速模式，需模型支持"],
      ["/compact", "压缩长对话，腾出上下文"],
      ["/usage", "查看账户用量和限额"],

      ["/new", "在当前工作区新建对话"],
      ["/rename", "给当前对话改名"],
      ["/archive", "归档对话，保留历史记录"],
      ["/worktree", "在独立的 Git 工作树中开发"],
      ["/memories", "设置记忆的读取与生成"],
      ["/mcp", "查看已连接的 MCP 服务"],
    ]),
    group("grp-codex-desktop", "Codex 桌面端", [
      ["/project", "为新对话选择项目"],
      ["/chat", "新建不绑定项目的对话"],
      ["/local", "在所选本地项目中运行"],
      ["/cloud", "将任务交给云端环境运行"],
      ["/cloud-environment", "选择云端运行环境"],
      ["/ide-context", "切换编辑器上下文共享"],

      ["/persistent", "开启持续执行，需模型支持"],
      ["/reasoning", "调整当前对话的推理强度"],
      ["/pin", "置顶或取消置顶当前对话"],
      ["/pet", "唤醒桌宠或让它休息"],
      ["/approve", "允许重试一次被自动审批拒绝的操作"],
      ["/feedback", "反馈问题，可选择附带日志"],
    ]),
    group("grp-codex-tools", "Codex 技能与扩展", [
      ["$", "输入后按名称选用已启用的技能"],
      ["$openai-docs", "查阅 OpenAI 官方开发文档"],
      ["$skill-creator", "创建技能或修改已有技能"],
      ["$skill-installer", "从目录或 GitHub 安装技能"],
      ["/skills", "CLI  选择要使用的技能"],
      ["/plugins", "CLI  浏览和管理插件"],

      ["/apps", "CLI  选择应用并插入引用"],
      ["/presets", "CLI  保存和调用常用提示词"],
      ["/hooks", "CLI  检查和管理事件钩子"],
      ["/mcp verbose", "CLI  展开 MCP 服务诊断信息"],
      ["/mcp login", "CLI  后接服务名以登录"],
      ["/import", "CLI  从 Claude Code 或 Cursor 导入"],
    ]),
    group("grp-codex-sessions", "Codex CLI 会话", [
      ["/resume", "从历史列表恢复对话"],
      ["/agents", "浏览和切换智能体会话"],
      ["/subagents", "查看或接续子智能体任务"],
      ["/btw", "临时插问，同 /side"],
      ["/recap", "回顾对话，保留完整上下文"],
      ["/app", "切到桌面端继续当前对话"],

      ["/diff", "查看 Git 改动和未跟踪文件"],
      ["/mention", "后接文件路径，引入上下文"],
      ["/ide", "引入编辑器中的文件和选区"],
      ["/cd", "空闲时切换工作目录"],
      ["/pwd", "显示当前工作目录"],
      ["/cwd", "查看工作目录，同 /pwd"],

      ["/goal edit", "修改当前任务目标"],
      ["/goal pause", "暂停推进，保留目标"],
      ["/goal resume", "继续执行暂停的目标"],
      ["/goal clear", "移除当前目标"],
      ["/ps", "查看后台终端及最近输出"],
      ["/stop", "停止本次会话的所有后台终端"],

      ["/copy", "复制回答、代码块或引文"],
      ["/export", "将对话导出为 Markdown"],
      ["/clear", "清空终端画面并开始新对话"],
      ["/delete", "永久删除当前会话及子会话"],
      ["/quit", "退出 Codex 命令行"],
      ["/exit", "退出命令行，同 /quit"],
    ]),
    group("grp-codex-settings", "Codex CLI 设置", [
      ["/config", "搜索并修改终端偏好"],
      ["/keymap", "查看和修改键盘快捷键"],
      ["/vim", "切换输入框的 Vim 模式"],
      ["/raw", "切换原始回滚视图，便于复制"],
      ["/tui", "选择下次启动时的终端模式"],
      ["/theme", "预览并更换代码高亮主题"],

      ["/statusline", "选择和排列底部状态栏信息"],
      ["/title", "设置终端窗口的标题内容"],
      ["/pets", "选择或隐藏终端宠物"],
      ["/voice", "开始或结束语音对话"],
      ["/experimental", "管理实验功能开关"],
      ["/daybreak", "切换 Daybreak，需获准使用"],

      ["/permissions", "设置权限与审批方式"],
      ["/setup-default-sandbox", "配置 Windows 沙箱"],
      ["/debug-config", "排查配置来源与限制"],
      ["/warnings", "回看警告和诊断记录"],
      ["/daemon", "管理本机后台服务"],
      ["/logout", "退出并清除本地凭据"],
    ]),
  ];
}
