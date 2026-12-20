//! 应用控制动作框架：动作注册表、参数校验、风险与确认策略、按会话审批档授权、
//! 长任务、脱敏审计日志，以及主窗确认/密钥/活跃会话检查的往返通道。
//!
//! 授权点只有这里：模型走扩展工具、bash 直调本地桥端点，都经过同一套校验与确认。
//! 读取结果一律由领域实现返回脱敏视图；密钥永不进入参数、返回值与审计日志。
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};

use crate::lock_util::lock;

const UI_TIMEOUT_SECS: u64 = 120;
const AUDIT_MAX_BYTES: u64 = 5 * 1024 * 1024;
const AUDIT_TAIL_DEFAULT: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionRisk {
    Read,
    Write,
    Destructive,
    Admin,
}

impl ActionRisk {
    fn as_str(self) -> &'static str {
        match self {
            ActionRisk::Read => "read",
            ActionRisk::Write => "write",
            ActionRisk::Destructive => "destructive",
            ActionRisk::Admin => "admin",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ParamSpec {
    pub name: &'static str,
    pub kind: &'static str,
    pub required: bool,
    pub description: &'static str,
    pub enum_values: &'static [&'static str],
}

#[derive(Clone, Debug)]
pub struct ActionSpec {
    pub id: &'static str,
    pub domain: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub risk: ActionRisk,
    /// 敏感写：任何审批档位（含完全访问）都要桌面确认。
    pub sensitive: bool,
    /// 敏感读：返回内容敏感，即使 read 也要确认。
    pub sensitive_read: bool,
    /// 长耗时：确认后立即返回任务 id。
    pub long_running: bool,
    /// 生效时机：immediate / new_session / requires_restart。
    pub effect: &'static str,
    pub params: Vec<ParamSpec>,
}

#[allow(non_snake_case)]
const fn P(name: &'static str, kind: &'static str, required: bool, description: &'static str) -> ParamSpec {
    ParamSpec {
        name,
        kind,
        required,
        description,
        enum_values: &[],
    }
}

#[allow(non_snake_case)]
const fn PE(
    name: &'static str,
    kind: &'static str,
    required: bool,
    description: &'static str,
    enum_values: &'static [&'static str],
) -> ParamSpec {
    ParamSpec {
        name,
        kind,
        required,
        description,
        enum_values,
    }
}

const CHAT_MODE_ENUM: &[&str] = &["plan", "confirm", "edit", "full"];
const SCOPE_ENUM: &[&str] = &["user", "project"];

#[allow(clippy::too_many_arguments)]
fn extra(
    id: &'static str,
    domain: &'static str,
    title: &'static str,
    description: &'static str,
    risk: ActionRisk,
    sensitive: bool,
    sensitive_read: bool,
    long_running: bool,
    effect: &'static str,
    params: Vec<ParamSpec>,
) -> ActionSpec {
    ActionSpec {
        id,
        domain,
        title,
        description,
        risk,
        sensitive,
        sensitive_read,
        long_running,
        effect,
        params,
    }
}

static ACTIONS: LazyLock<Vec<ActionSpec>> = LazyLock::new(|| {
    vec![
        ActionSpec {
            id: "schedules.list",
            domain: "schedules",
            title: "列出定时任务",
            description: "返回全部定时任务定义与最近执行记录（最多 50 条）。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("scheduleId", "string", false, "只看某个任务的执行记录")],
        },
        ActionSpec {
            id: "schedules.save",
            domain: "schedules",
            title: "新建或更新定时任务",
            description:
                "按 id 更新，不传 id 新建；cron 为 5 字段（分 时 日 月 周），在归属项目 cwd 下按计划自动起会话执行 prompt。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("id", "string", false, "已有任务 id；省略即新建"),
                P("name", "string", true, "任务名称，也用作产生的会话名"),
                P("cwd", "string", true, "归属项目工作区绝对路径"),
                P("cron", "string", true, "5 字段 cron，如 0 9 * * 1-5"),
                P("prompt", "string", true, "执行内容（发送给 omp 的提示词正文）"),
                P("model", "string", false, "模型选择器 provider/id；空表示跟随默认"),
                P("thinking", "string", false, "思考强度；空表示跟随默认"),
                PE("mode", "string", false, "会话模式", CHAT_MODE_ENUM),
                P("attachments", "string[]", false, "附件绝对路径清单"),
                P("enabled", "boolean", false, "是否启用，默认 true"),
                P("lastFiredAt", "number", false, "触发锚点（毫秒），一般不传"),
            ],
        },
        ActionSpec {
            id: "schedules.delete",
            domain: "schedules",
            title: "删除定时任务",
            description: "删除任务定义及其执行记录；不会打断正在执行的那一次运行。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("id", "string", true, "定时任务 id")],
        },
        ActionSpec {
            id: "schedules.run",
            domain: "schedules",
            title: "立即触发定时任务",
            description: "让桌面端的定时任务引擎立刻手动执行一次该任务。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("id", "string", true, "定时任务 id")],
        },
        ActionSpec {
            id: "projects.list",
            domain: "projects",
            title: "列出已登记项目",
            description: "返回全部已登记项目（含归档状态）与回收站中的会话条目。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![],
        },
        ActionSpec {
            id: "projects.register",
            domain: "projects",
            title: "登记项目",
            description: "把一个本机绝对路径目录登记为项目；已归档的同路径项目会重新启用。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("path", "string", true, "项目目录绝对路径"),
                P("name", "string", false, "显示名"),
                P("type", "string", false, "业务类型，默认 dev"),
                P("tags", "string[]", false, "项目标签"),
            ],
        },
        ActionSpec {
            id: "projects.update",
            domain: "projects",
            title: "修改项目信息",
            description: "更新已登记项目的显示名、业务类型或标签。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("path", "string", true, "项目目录绝对路径"),
                P("name", "string", false, "显示名"),
                P("type", "string", false, "业务类型"),
                P("tags", "string[]", false, "项目标签（整表替换）"),
            ],
        },
        ActionSpec {
            id: "projects.archive",
            domain: "projects",
            title: "归档项目",
            description:
                "把项目下的会话逐条归档进回收站并把项目标记为归档（可逆）；excludeIds 保留运行中会话且不设项目归档标记。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("path", "string", true, "项目目录绝对路径"),
                P("excludeIds", "string[]", false, "保留（不归档）的会话 id 清单"),
            ],
        },
        ActionSpec {
            id: "projects.restore",
            domain: "projects",
            title: "恢复已归档项目",
            description: "仅清除项目归档标记；已归档的会话仍留在回收站。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("path", "string", true, "项目目录绝对路径")],
        },
        ActionSpec {
            id: "projects.delete",
            domain: "projects",
            title: "彻底删除已归档项目",
            description:
                "不可逆：仅允许已归档项目；删除归档时点之前产生的会话文件并移除项目登记，需桌面原生确认。",
            risk: ActionRisk::Destructive,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("path", "string", true, "已归档项目目录绝对路径")],
        },
        ActionSpec {
            id: "sessions.list",
            domain: "sessions",
            title: "列出会话",
            description: "按项目或关键词查询会话；默认返回最新 200 条，可要求同时返回回收站条目。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("cwd", "string", false, "项目工作区绝对路径"),
                P("query", "string", false, "按会话 id 或标题模糊过滤"),
                P("includeArchived", "boolean", false, "是否包含回收站中的已归档会话"),
                P("limit", "number", false, "返回条数上限 1-1000，默认 200"),
            ],
        },
        ActionSpec {
            id: "sessions.open",
            domain: "sessions",
            title: "打开会话",
            description: "在主窗口工作台打开指定会话（与桌面提醒卡片点击同一链路）；不新建进程，已归档会话拒绝，归档需先恢复。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("id", "string", true, "会话 id")],
        },
        ActionSpec {
            id: "sessions.archive",
            domain: "sessions",
            title: "归档会话",
            description: "按显式 id 清单把会话归档进回收站（可逆，不动会话文件）；先查询再传入 id。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("ids", "string[]", true, "会话 id 清单")],
        },
        ActionSpec {
            id: "sessions.restore",
            domain: "sessions",
            title: "恢复已归档会话",
            description: "按显式 id 清单把会话移出回收站。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("ids", "string[]", true, "会话 id 清单")],
        },
        ActionSpec {
            id: "sessions.delete",
            domain: "sessions",
            title: "彻底删除会话",
            description:
                "不可逆：按显式 id 清单删除会话文件（仅限会话目录内 .jsonl），运行中的会话会被拒绝，需桌面原生确认。",
            risk: ActionRisk::Destructive,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("ids", "string[]", true, "会话 id 清单")],
        },
        ActionSpec {
            id: "flows.list",
            domain: "flows",
            title: "列出流程库条目",
            description: "返回流程库编目条目，可按类型或关键词过滤。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("kind", "string", false, "skill / command / workflow / schedule"),
                P("keyword", "string", false, "按名称或描述过滤"),
            ],
        },
        ActionSpec {
            id: "flows.save",
            domain: "flows",
            title: "保存技能到流程库",
            description:
                "写入一个用户/项目作用域的技能（SKILL.md）并登记到流程库；复用 save_skill 的备份与校验，新会话可见。",
            risk: ActionRisk::Write,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "new_session",
            params: vec![
                P("name", "string", true, "技能名"),
                P("description", "string", false, "技能描述（进模型发现清单）"),
                P("content", "string", true, "SKILL.md 正文"),
                P("hidden", "boolean", false, "仅手动调用（hide: true）"),
                PE("scope", "string", false, "作用域，默认 user", SCOPE_ENUM),
                P("cwd", "string", false, "scope=project 时的项目目录"),
            ],
        },
        ActionSpec {
            id: "providers.list",
            domain: "providers",
            title: "列出供应商与模型",
            description: "返回 models.yml 中登记的供应商及其模型清单；只标记是否已配置密钥，永不返回密钥明文。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![],
        },
        ActionSpec {
            id: "providers.save",
            domain: "providers",
            title: "新建或更新供应商",
            description:
                "写入 models.yml 的自定义供应商与模型；密钥不通过参数传递，缺失时由桌面原生输入框收集；新会话生效。",
            risk: ActionRisk::Write,
            sensitive: true,
            sensitive_read: false,
            long_running: false,
            effect: "new_session",
            params: vec![
                P("id", "string", true, "供应商标识"),
                P("alias", "string", false, "别名"),
                P("baseUrl", "string", false, "接口 Base URL"),
                P("api", "string", false, "线协议，如 openai-completions / anthropic-messages"),
                P("auth", "string", false, "鉴权模式 apiKey / none / oauth"),
                P("authHeader", "boolean", false, "apiKey 是否注入 Authorization: Bearer"),
                P("headers", "object", false, "附加请求头（不含密钥）"),
                P("models", "array", false, "模型清单 [{id, alias, name, contextWindow, maxTokens, reasoning, supportsTools, input, thinking}]"),
                P("promptKey", "boolean", false, "为 true 时总是弹出原生密钥输入框"),
                P("skipKey", "boolean", false, "不弹密钥框、允许无密钥（本地服务）"),
            ],
        },
        ActionSpec {
            id: "providers.delete",
            domain: "providers",
            title: "删除供应商",
            description: "从 models.yml 删除指定供应商；新会话生效。",
            risk: ActionRisk::Write,
            sensitive: true,
            sensitive_read: false,
            long_running: false,
            effect: "new_session",
            params: vec![P("id", "string", true, "供应商标识")],
        },
        ActionSpec {
            id: "models.list",
            domain: "models",
            title: "查询可用模型目录",
            description: "查询 omp 模型目录（provider/id），可按供应商或关键词过滤。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![
                P("provider", "string", false, "按供应商 id 过滤"),
                P("keyword", "string", false, "按模型 id/名称过滤"),
                P("limit", "number", false, "默认 100，上限 500"),
                P("cwd", "string", false, "可选的上下文工作区"),
            ],
        },
        ActionSpec {
            id: "models.set_roles",
            domain: "models",
            title: "设置角色模型",
            description: "整表写入 omp 配置的 modelRoles（角色名到模型选择器）；新会话生效。",
            risk: ActionRisk::Write,
            sensitive: true,
            sensitive_read: false,
            long_running: false,
            effect: "new_session",
            params: vec![P("roles", "object", true, "角色名 -> provider/id 选择器的映射（整表替换）")],
        },
        ActionSpec {
            id: "skills.list",
            domain: "skills",
            title: "列出技能与命令",
            description: "列出 omp 已发现技能与命令（名称、来源、状态）。",
            risk: ActionRisk::Read,
            sensitive: false,
            sensitive_read: false,
            long_running: false,
            effect: "immediate",
            params: vec![P("cwd", "string", false, "可选的项目工作区")],
        },
        extra("capabilities.list", "capabilities", "列出全部 Agent 能力配置",
            "返回技能、斜杠命令、钩子、自定义工具、子智能体、MCP 服务器的完整清单（脱敏元数据）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", false, "可选的项目工作区")]),
        extra("skills.delete", "skills", "删除技能", "删除技能目录（受管目录边界校验，敏感写）。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("dir", "string", true, "技能目录绝对路径（来自 capabilities.list）"), P("cwd", "string", false, "可选的工作区")]),
        extra("skills.set_enabled", "skills", "启用或停用技能", "把技能名写入或移出 disabledExtensions。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("name", "string", true, "技能名"), P("enabled", "boolean", true, "是否启用")]),
        extra("skills.rollback", "skills", "回滚技能到历史备份", "把技能目录恢复到指定备份（覆盖前自动备份当前版本）。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("name", "string", true, "技能名"), P("backup", "string", true, "备份 id"), P("cwd", "string", false, "可选的工作区")]),
        extra("skills.read", "skills", "读取技能/命令文本", "读取能力目录白名单内文本（≤256KB）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("path", "string", true, "文件绝对路径"), P("cwd", "string", false, "可选的工作区")]),
        extra("resources.delete", "resources", "删除命令/钩子/工具资源", "删除能力目录内的资源文件或目录。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("path", "string", true, "资源路径"), P("cwd", "string", false, "可选的工作区")]),
        extra("resources.set_enabled", "resources", "启用或停用资源", "按 extensionId 启停命令/钩子/工具。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("extensionId", "string", true, "extensionId（来自 capabilities.list）"), P("enabled", "boolean", true, "是否启用")]),
        extra("commands.save", "commands", "保存斜杠命令", "写入命令 markdown（commands/<name>.md）。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("name", "string", true, "命令名"), P("description", "string", false, "描述"), P("argumentHint", "string", false, "参数提示"), P("content", "string", true, "命令正文"), PE("scope", "string", false, "作用域", SCOPE_ENUM), P("cwd", "string", false, "项目作用域工作区")]),
        extra("hooks.save", "hooks", "保存钩子脚本", "写入 hooks/<pre|post>/<tool>.sh。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![PE("hookType", "string", true, "pre 或 post", &["pre", "post"]), P("tool", "string", true, "目标工具名或 *"), P("content", "string", true, "脚本正文"), PE("scope", "string", false, "作用域", SCOPE_ENUM), P("cwd", "string", false, "项目作用域工作区")]),
        extra("tools.save", "tools", "保存自定义工具", "写入 tools/<name>.(json|md|ts)。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "工具名"), PE("kind", "string", true, "定义类型", &["json", "md", "script"]), P("description", "string", false, "描述"), P("content", "string", true, "内容"), PE("scope", "string", false, "作用域", SCOPE_ENUM), P("cwd", "string", false, "项目作用域工作区")]),
        extra("subagents.save", "subagents", "保存子智能体", "新建或覆盖文件定义的子智能体。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "子智能体名"), P("description", "string", true, "描述"), P("systemPrompt", "string", true, "系统提示词"), P("tools", "string[]", false, "允许工具"), P("model", "string", false, "模型选择器"), P("thinkingLevel", "string", false, "思考档位"), P("spawns", "string", false, "可派发的子智能体"), P("mcp", "string", false, "MCP 白名单"), P("skills", "string", false, "技能白名单")]),
        extra("subagents.delete", "subagents", "删除子智能体", "删除文件定义的子智能体（内置项只能禁用）。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("name", "string", true, "子智能体名")]),
        extra("subagents.set_enabled", "subagents", "启用或停用子智能体", "修改 task.disabledAgents。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("name", "string", true, "子智能体名"), P("enabled", "boolean", true, "是否启用")]),
        extra("subagents.set_model", "subagents", "设置子智能体模型覆盖", "写入或清除 task.agentModelOverrides 中的条目。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "子智能体名"), P("model", "string", true, "模型选择器；空串清除覆盖")]),
        extra("mcp.save", "mcp", "保存 MCP 服务器", "写入 mcp.json 的服务器定义；env/headers 中的密钥必须通过设置界面填写，不接受工具参数。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "服务器名"), P("transport", "string", true, "stdio / http / sse"), P("command", "string", false, "stdio 命令"), P("arguments", "string[]", false, "stdio 参数"), P("url", "string", false, "HTTP/SSE URL"), PE("scope", "string", false, "作用域", SCOPE_ENUM), P("cwd", "string", false, "项目作用域工作区")]),
        extra("mcp.delete", "mcp", "删除 MCP 服务器", "从用户级与项目级 mcp.json 移除服务器定义。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("name", "string", true, "服务器名"), P("cwd", "string", false, "可选的工作区")]),
        extra("mcp.set_enabled", "mcp", "启用或停用 MCP 服务器", "修改 mcp.json 中的 enabled 字段。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("name", "string", true, "服务器名"), P("enabled", "boolean", true, "是否启用"), P("cwd", "string", false, "可选的工作区")]),
        extra("context.list", "context", "列出上下文文件", "列出 agents/rules/system/appendSystem 上下文文件元数据（不含正文）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", false, "可选的工作区")]),
        extra("context.read", "context", "读取上下文文件", "按 kind 与 scope 返回上下文文件正文与 revision。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("kind", "string", true, "agents / rules / system / appendSystem"), P("scope", "string", false, "user 或 project，默认 user"), P("cwd", "string", false, "可选的工作区")]),
        extra("context.save", "context", "保存上下文文件", "写入上下文文件，可带 baseRevision 做并发冲突检测。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("kind", "string", true, "上下文文件类型"), P("scope", "string", false, "user 或 project"), P("content", "string", true, "文件正文"), P("cwd", "string", false, "项目作用域工作区"), P("baseRevision", "string", false, "读取时返回的 revision")]),
        extra("context.backups.list", "context", "列出上下文文件备份", "返回秒级快照列表（新到旧）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("kind", "string", true, "上下文文件类型"), P("scope", "string", false, "user 或 project"), P("cwd", "string", false, "可选的工作区")]),
        extra("context.backups.read", "context", "读取上下文备份内容", "读取一份历史快照正文。",
            ActionRisk::Read, false, true, false, "immediate",
            vec![P("kind", "string", true, "上下文文件类型"), P("scope", "string", false, "user 或 project"), P("backup", "string", true, "备份 id"), P("cwd", "string", false, "可选的工作区")]),
        extra("context.backups.restore", "context", "回滚上下文文件", "恢复到指定备份（回滚前自动快照当前内容）。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("kind", "string", true, "上下文文件类型"), P("scope", "string", false, "user 或 project"), P("backup", "string", true, "备份 id"), P("cwd", "string", false, "可选的工作区")]),
        extra("context.backups.prune", "context", "清理上下文备份", "只保留最近若干份备份，返回删除数量。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("kind", "string", true, "上下文文件类型"), P("scope", "string", false, "user 或 project"), P("cwd", "string", false, "可选的工作区")]),
        extra("evolution.status", "evolution", "查询自进化状态", "返回自进化开关、上次扫描与建议数量。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("evolution.suggestions", "evolution", "列出演化建议", "返回待处理与已应用的演化建议。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("evolution.set_enabled", "evolution", "启用或停用自进化", "切换自进化总开关。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("enabled", "boolean", true, "是否启用")]),
        extra("evolution.scan", "evolution", "扫描会话生成演化建议", "扫描会话记录并产出候选习惯建议（不自动写入）。",
            ActionRisk::Write, false, false, false, "immediate", vec![]),
        extra("evolution.apply", "evolution", "应用演化建议", "把一条建议写入上下文文件（可覆盖正文），写入前校验与备份。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("id", "string", true, "建议 id"), P("cwd", "string", false, "项目作用域工作区"), P("textOverride", "string", false, "覆盖建议正文")]),
        extra("evolution.reject", "evolution", "拒绝演化建议", "把建议标为 rejected 并加入永久黑名单。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "建议 id")]),
        extra("workflows.list", "workflows", "列出工作流定义", "列出用户级与项目级已保存的工作流定义。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", false, "项目工作区")]),
        extra("workflows.get", "workflows", "读取工作流定义", "按 id 读取一个已保存的工作流定义。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("id", "string", true, "工作流定义 id")]),
        extra("workflows.save", "workflows", "保存工作流定义", "校验并保存工作流 JSON 定义（项目级或用户级）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("definition", "object", true, "工作流定义 JSON"), PE("scope", "string", false, "保存作用域；省略按定义 id/工作区默认", &["user", "project"])]),
        extra("workflows.delete", "workflows", "删除工作流定义", "删除指定作用域下的工作流定义文件。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("id", "string", true, "工作流定义 id"), PE("scope", "string", false, "作用域", &["user", "project"])]),
        extra("workflows.start", "workflows", "启动工作流运行", "按定义 id 与参数启动一次工作流执行，返回 runId。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("definitionId", "string", true, "工作流定义 id"), P("args", "object", false, "工作流参数对象")]),
        extra("workflows.runs", "workflows", "列出工作流运行记录", "返回指定工作区的运行快照（新到旧）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", false, "项目工作区")]),
        extra("workflows.get_run", "workflows", "读取工作流运行详情", "按 runId 返回运行快照与步骤状态。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("runId", "string", true, "运行 id")]),
        extra("workflows.stop", "workflows", "停止工作流运行", "取消正在运行的工作流及其 actor 进程。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("runId", "string", true, "运行 id")]),
        extra("workflows.resume", "workflows", "恢复工作流运行", "恢复一个未完成的工作流运行，返回 runId。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区"), P("runId", "string", true, "运行 id")]),
        extra("config.read", "config", "读取 omp 全局配置", "返回脱敏后的全局配置视图（不含 config.yml 原文与凭据）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", false, "可选的工作区")]),
        extra("config.patch", "config", "修改 omp 全局配置", "只改白名单内的非密钥配置项（主题、记忆后端、审批档、任务等）；密钥类请走设置界面。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("themeDark", "string", false, "深色主题"), P("themeLight", "string", false, "浅色主题"), P("symbolPreset", "string", false, "symbolPreset"), P("memoryBackend", "string", false, "记忆后端"), P("approvalMode", "string", false, "审批档位 always-ask/write/yolo"), P("marketplaceAutoUpdate", "string", false, "插件自动更新 off/notify/auto"), P("startupQuiet", "boolean", false, "启动静默"), P("startupShowSplash", "boolean", false, "启动画面"), P("webSearchEnabled", "boolean", false, "联网搜索"), P("enabledModels", "string[]", false, "模型白名单整表替换"), P("taskPerCallModel", "string", false, "task.perCallModel"), P("taskMaxEffort", "string", false, "task.maxEffort")]),
        extra("config.entries.list", "config", "列出 omp 全部设置项", "调用 omp config list 返回可设置项（敏感项已脱敏）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("cwd", "string", false, "可选的工作区")]),
        extra("config.entries.set", "config", "按 dotted key 修改设置项", "白名单键集合写回设置项；拒绝写入密钥/凭据类键，敏感项仅可删除。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("entries", "array", true, "数组 [{key, kind, value}]"), P("cwd", "string", false, "可选的工作区")]),
        extra("usage.get", "usage", "读取使用统计", "返回本机用量统计快照。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("omp.info", "omp", "读取 omp 安装信息", "返回 omp 版本与配置目录。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("omp.check", "omp", "检查 omp 安装状态", "返回 omp 是否安装及版本检测结果。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("omp.gc.preview", "omp", "预览 omp 清理项", "调用 omp gc 的只读预览，列出可清理内容。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("flags", "string[]", false, "可选 gc 标志")]),
        extra("omp.gc.apply", "omp", "执行 omp 清理", "执行 omp gc 清理，可能删除缓存与旧数据。",
            ActionRisk::Destructive, false, false, false, "immediate",
            vec![P("flags", "string[]", false, "可选 gc 标志")]),
        extra("system.autostart_get", "system", "查询开机自启动", "返回开机自启动是否开启。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("system.autostart_set", "system", "设置开机自启动", "开启或关闭开机自启动（系统级，默认关闭）。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("enabled", "boolean", true, "是否开启")]),
        extra("proxy.status", "proxy", "查询代理配置", "返回脱敏后的代理配置（不返回代理密码）。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("logs.tail", "logs", "读取应用日志尾部", "读取日志文件末尾片段（敏感读，需确认）。",
            ActionRisk::Read, false, true, false, "immediate",
            vec![P("bytes", "number", false, "读取字节数上限（默认 64KB，最大 256KB）")]),
        extra("remote_hosts.list", "remote_hosts", "列出远程开发主机", "返回已登记远程主机（含地址、用户、密钥路径，敏感读）。",
            ActionRisk::Read, false, true, false, "immediate", vec![]),
        extra("plugins.list", "plugins", "列出插件", "返回已安装插件、npm 模块与市场状态清单。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("plugins.install", "plugins", "安装插件", "调用 omp plugin install 安装插件（敏感写，长任务）。",
            ActionRisk::Write, true, false, true, "new_session",
            vec![P("target", "string", true, "插件名或包规格"), P("scope", "string", false, "作用域"), P("force", "boolean", false, "强制覆盖")]),
        extra("plugins.uninstall", "plugins", "卸载插件", "调用 omp plugin uninstall 卸载插件（敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "插件名"), P("scope", "string", false, "作用域")]),
        extra("plugins.set_enabled", "plugins", "启用或停用插件", "调用 omp plugin enable/disable（敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "插件名"), P("enabled", "boolean", true, "是否启用"), P("scope", "string", false, "作用域")]),
        extra("window.show_main", "window", "显示并聚焦主窗口", "把桌面主窗口从托盘唤出（系统级，默认关闭）。",
            ActionRisk::Admin, false, false, false, "immediate", vec![]),
        extra("sessions.active.list", "sessions", "列出运行中的会话", "列出主窗当前持有进程的运行中会话（tabId、sessionId、标题、模型、忙碌状态）。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("sessions.active.send", "sessions", "向运行中的会话发送消息", "向指定 tabId 的活跃会话发送一条用户消息（followUp）；会话需由主窗持有。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("message", "string", true, "发送的正文")]),
        extra("sessions.active.stop", "sessions", "停止运行中的会话回合", "中止指定活跃会话当前回合及其 bash 子命令。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId")]),
        extra("sessions.active.set_model", "sessions", "切换运行中会话的模型", "对指定活跃会话执行 set_model。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("selector", "string", true, "模型选择器 provider/id")]),
        extra("sessions.active.set_thinking", "sessions", "切换运行中会话的思考等级", "对指定活跃会话执行 set_thinking_level。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("level", "string", true, "思考等级")]),
        extra("sessions.active.set_mode", "sessions", "切换运行中会话的对话模式", "切换会话模式并同步引擎审批档位（plan/confirm/edit/full）。切到 full 会把审批档提到 yolo，因此按敏感写任何档位都需要确认。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), PE("mode", "string", true, "对话模式", CHAT_MODE_ENUM)]),
        extra("sessions.active.rename", "sessions", "重命名运行中会话", "设置会话名（RPC set_session_name + 侧栏覆盖名）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("name", "string", true, "新名称")]),
        extra("prompts.list", "prompts", "列出提示词库", "返回全局/按类型/按项目提示词、内置启停与编辑覆盖、业务类型与会话内排序。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("prompts.save", "prompts", "保存提示词", "在指定作用域新建或更新提示词（scope=global、project:<cwd> 或业务类型编码）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("scope", "string", false, "作用域，默认 global"), P("id", "string", false, "更新已有条目时的 id"), P("label", "string", true, "显示名"), P("prompt", "string", true, "提示词正文"), P("icon", "string", false, "图标名"), P("enabled", "boolean", false, "更新时是否启用")]),
        extra("prompts.delete", "prompts", "删除提示词", "按作用域与 id 删除自定义提示词。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("scope", "string", false, "作用域，默认 global"), P("id", "string", true, "提示词 id")]),
        extra("personas.list", "personas", "列出人格库", "返回全部人格与当前无人值守默认人格 id。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("personas.save", "personas", "保存人格", "新建或更新人格（名称与正文必填，可带简介）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", false, "更新已有条目时的 id"), P("name", "string", true, "人格名称"), P("body", "string", true, "人格正文"), P("summary", "string", false, "一句话简介")]),
        extra("personas.delete", "personas", "删除人格", "删除人格并解除相关会话引用。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "人格 id")]),
        extra("personas.set_enabled", "personas", "启用或停用内置人格", "切换人格启用状态；停用会清掉当前选中与会话引用。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "人格 id"), P("enabled", "boolean", true, "是否启用")]),
        extra("personas.set_active", "personas", "设置无人值守默认人格", "设为定时任务与工作流使用的默认人格。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "人格 id")]),
        extra("sessions.copy", "sessions", "复制会话", "把一条历史会话复制为独立新会话文件（新 id、无父会话）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("ids", "string[]", true, "会话 id 列表（仅一条）")]),
        extra("flows.dismiss", "flows", "从流程库移出条目", "记录 dismissed 并移除编目条目，后续扫描不再加回。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "流程库条目 id")]),
        extra("flows.drafts.list", "flows", "列出流程库待审核草稿", "返回 pendingDrafts 列表。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("flows.drafts.save", "flows", "保存流程库待审核草稿", "写入一条 skill 或 workflow 草稿（不落技能/工作流目录，待审核后才生效）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![PE("kind", "string", true, "草稿类型", &["skill", "workflow"]), P("name", "string", true, "名称"), P("title", "string", false, "标题"), P("description", "string", false, "描述"), P("content", "string", false, "技能正文（skill）"), P("definition", "object", false, "工作流定义（workflow）"), P("sessionId", "string", false, "来源会话 id"), P("instruction", "string", false, "用途说明")]),
        extra("flows.drafts.delete", "flows", "删除流程库草稿", "按 id 删除一条待审核草稿。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "草稿 id")]),
        extra("skills.files", "skills", "列出技能目录文件", "返回技能目录内文件路径/大小/时间。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("name", "string", true, "技能名"), P("cwd", "string", false, "可选工作区")]),
        extra("skills.file.copy", "skills", "复制本地文件为技能附件", "把本机文件复制进技能目录（scripts/assets/references）；敏感写，需确认。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "技能名"), P("relPath", "string", true, "技能目录内相对路径"), P("sourcePath", "string", true, "源文件绝对路径"), P("cwd", "string", false, "可选工作区")]),
        extra("mcp.probe", "mcp", "MCP 服务器探活", "对已配置服务器发起 initialize 握手并返回结果。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("name", "string", true, "服务器名"), P("cwd", "string", false, "可选工作区"), P("timeoutMs", "number", false, "超时毫秒")]),
        extra("mcp.set_session_override", "mcp", "临时解禁 MCP 服务器", "把服务器名写入/移出 enabledServers，供当前会话临时解禁。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("name", "string", true, "服务器名"), P("enabled", "boolean", true, "是否解禁")]),
        extra("workflows.capabilities", "workflows", "查询工作流引擎能力", "返回工作流 schema 版本、支持步骤类型与并发上限。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("workflows.script_runs", "workflows", "列出脚本工作流运行记录", "列出 .pi/workflows 下的脚本运行记录摘要。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("workflows.export_artifacts", "workflows", "导出脚本工作流产物", "把指定脚本运行记录的产物写入其项目目录，返回导出路径列表。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("runId", "string", true, "脚本运行 id")]),
        extra("evolution.auto_state", "evolution", "查询自进化自动运行状态", "返回自动写入开关、上次运行日期与摘要。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("evolution.set_auto_enabled", "evolution", "开关自进化自动写入", "开启后自进化可在后台自动把建议写入上下文文件；敏感写。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("enabled", "boolean", true, "是否开启自动写入")]),
        extra("evolution.blocklist", "evolution", "列出演化指纹黑名单", "返回被永久拒绝的失败模式指纹与样本。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("evolution.block", "evolution", "拉黑演化指纹", "把指纹加入永久黑名单并移除对应已应用规则。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("fp", "string", true, "失败模式指纹"), P("cwd", "string", false, "项目工作区")]),
        extra("evolution.unblock", "evolution", "解除演化黑名单", "从永久黑名单移除一个指纹。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("fp", "string", true, "失败模式指纹")]),
        extra("evolution.delete", "evolution", "删除演化建议", "删除一条建议记录，已写入的规则一并撤回。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("id", "string", true, "建议 id"), P("cwd", "string", false, "项目工作区")]),
        extra("proxy.set", "proxy", "修改应用代理配置", "白名单字段更新代理设置；密码只能通过原生密钥输入框提供，系统级默认关闭。",
            ActionRisk::Admin, false, false, false, "new_session",
            vec![P("enabled", "boolean", false, "是否启用代理"), P("scheme", "string", false, "http/https/socks5/socks5h"), P("host", "string", false, "代理主机"), P("port", "number", false, "代理端口"), P("username", "string", false, "用户名"), P("promptPassword", "boolean", false, "为 true 时弹出原生输入框填写密码")]),
        extra("remote_hosts.save", "remote_hosts", "保存远程开发主机", "登记或更新远程主机（id 省略即新建）；系统级动作。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("id", "string", false, "已有主机 id"), P("name", "string", true, "显示名"), P("host", "string", true, "主机名或 SSH 别名"), P("user", "string", false, "用户名"), P("port", "number", false, "端口，默认 22"), P("identityFile", "string", false, "私钥路径"), P("workspace", "string", false, "默认远端工作区"), P("profile", "string", false, "SSH profile")]),
        extra("remote_hosts.remove", "remote_hosts", "移除远程开发主机", "删除主机登记（不触碰服务器）。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("id", "string", true, "主机 id")]),
        extra("remote_hosts.probe", "remote_hosts", "探测远程主机", "测试远程主机 SSH 连通性并返回结果（敏感读）。",
            ActionRisk::Read, false, true, false, "immediate",
            vec![P("id", "string", true, "主机 id")]),
        extra("system.migrate_config_dir", "system", "迁移 omp 配置目录", "把 ~/.omp 配置目录迁移到新位置（8 GB 级长任务，系统级）。",
            ActionRisk::Admin, false, false, true, "requires_restart",
            vec![P("target", "string", true, "目标目录绝对路径")]),
        extra("logs.settings", "logs", "读取日志保留设置", "返回日志保留天数与允许范围。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("logs.set_retention", "logs", "设置日志保留天数", "修改日志保留天数并立即巡检一次。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("days", "number", true, "保留天数")]),
        extra("logs.diagnostics_preview", "logs", "生成诊断包预览", "只读采集日志与遥测摘要生成诊断预览（敏感读）。",
            ActionRisk::Read, false, true, false, "immediate", vec![]),
        extra("logs.diagnostics_export", "logs", "导出诊断包", "把诊断日志打包到下载目录（敏感写，需确认）。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("cancelled", "array", false, "排除的日志 id 下标数组")]),
        extra("quota.refresh", "quota", "刷新全部配额", "触发桌面端配额源立即刷新并广播结果。",
            ActionRisk::Write, false, false, false, "immediate", vec![]),
        extra("plugins.upgrade", "plugins", "升级插件", "调用 omp plugin upgrade 升级指定或全部插件（敏感写，长任务）。",
            ActionRisk::Write, true, false, true, "new_session",
            vec![P("name", "string", false, "插件名；省略升级全部"), P("scope", "string", false, "作用域")]),
        extra("plugins.check_updates", "plugins", "检查插件更新", "返回可升级插件清单。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("plugins.features", "plugins", "查询插件可开关能力", "返回插件的已启用与可用 feature 列表。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("name", "string", true, "插件名")]),
        extra("plugins.set_features", "plugins", "修改插件能力开关", "启用或停用插件的 feature（敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("name", "string", true, "插件名"), P("enable", "string[]", false, "启用的 feature"), P("disable", "string[]", false, "停用的 feature")]),
        extra("plugins.doctor", "plugins", "插件体检", "运行 omp plugin doctor 返回检查项。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("plugins.doctor_fix", "plugins", "自动修复插件问题", "运行 omp plugin doctor --fix（敏感写）。",
            ActionRisk::Write, true, false, false, "new_session", vec![]),
        extra("plugins.marketplaces", "plugins", "列出插件市场源", "返回已配置插件市场源。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("plugins.market_list", "plugins", "列出市场插件", "列出指定或全部插件市场中的插件条目。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("marketplace", "string", false, "市场名；省略全部")]),
        extra("market.skills.search", "market", "搜索技能市场", "在 modelscope 或 skillhub 搜索技能并返回分页结果。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![PE("source", "string", true, "市场来源", &["modelscope", "skillhub"]), P("query", "string", true, "搜索词"), P("page", "number", false, "页码")]),
        extra("market.skills.install", "market", "安装市场技能", "按暂存 id 安装已预览的技能（敏感写，长任务）。",
            ActionRisk::Write, true, false, true, "new_session",
            vec![P("stagingId", "string", true, "市场暂存 id"), P("scope", "string", false, "作用域"), P("cwd", "string", false, "项目工作区"), P("acceptRisky", "boolean", false, "接受风险项"), P("force", "boolean", false, "覆盖已存在技能")]),
        extra("window.float_ball", "window", "显示或隐藏悬浮球", "切换悬浮球窗口可见性（系统级）。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("visible", "boolean", true, "是否显示")]),
        extra("window.pet", "window", "显示或隐藏桌宠", "切换桌宠窗口可见性（系统级）。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("visible", "boolean", true, "是否显示")]),
        extra("window.activity_show", "window", "显示桌面操作提示小窗", "在右下角显示来源会话、动作与目标应用提示（系统级）。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("session", "string", true, "来源会话"), P("action", "string", true, "动作"), P("target", "string", true, "目标应用")]),
        extra("app.restart", "app", "重启应用", "清理子进程并重启桌面应用（系统级，确认后 400ms 执行）。",
            ActionRisk::Admin, false, false, false, "immediate", vec![]),
        extra("omp.update", "omp", "更新 omp CLI", "调用 omp 更新通道升级引擎（系统级，长任务，重启生效）。",
            ActionRisk::Admin, false, false, true, "requires_restart",
            vec![P("channel", "string", true, "更新通道 stable/canary 等"), P("targetVersion", "string", false, "指定版本")]),
        extra("omp.install", "omp", "安装或修复 omp CLI", "调用 omp 安装/修复（系统级，长任务）。",
            ActionRisk::Admin, false, false, true, "requires_restart",
            vec![P("mode", "string", true, "install 或 repair")]),
        extra("memories.list", "memories", "列出项目会话记忆与路径护栏", "返回指定 projectPath 下的会话记忆与路径护栏条目。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("projectPath", "string", true, "项目工作区绝对路径")]),
        extra("memories.save", "memories", "保存会话记忆", "在项目下新建或更新一条会话记忆（新会话启动时注入）。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("projectPath", "string", true, "项目工作区绝对路径"), P("id", "string", false, "更新已有记忆 id"), P("name", "string", true, "名称"), P("body", "string", true, "正文")]),
        extra("memories.delete", "memories", "删除会话记忆", "删除一条项目会话记忆。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("projectPath", "string", true, "项目工作区绝对路径"), P("id", "string", true, "记忆 id")]),
        extra("guardrails.save", "guardrails", "保存路径护栏", "在项目下新建或更新路径护栏（允许写入的路径模式清单）。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("projectPath", "string", true, "项目工作区绝对路径"), P("id", "string", false, "更新已有护栏 id"), P("name", "string", true, "名称"), P("allow", "string[]", true, "允许的路径模式清单")]),
        extra("guardrails.delete", "guardrails", "删除路径护栏", "删除一条项目路径护栏。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("projectPath", "string", true, "项目工作区绝对路径"), P("id", "string", true, "护栏 id")]),
        extra("sessions.memories.bind", "sessions", "绑定会话的记忆与护栏", "按 sessionId（默认待创建会话）设置挂载的记忆 id 与护栏 id 清单。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("sessionId", "string", false, "目标会话 id；省略为待创建会话"), P("memoryIds", "string[]", false, "挂载的记忆 id 清单"), P("guardrailIds", "string[]", false, "挂载的护栏 id 清单")]),
        extra("autoswitch.list", "autoswitch", "列出模型自动切换规则", "返回自动切换规则与最近执行日志。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("autoswitch.save", "autoswitch", "保存模型自动切换规则", "新建或更新一条自动切换规则（配额耗尽/定时/启动触发）；敏感写。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("id", "string", false, "更新已有规则 id"), P("name", "string", true, "规则名"), PE("kind", "string", true, "触发方式", &["quotaDrain", "schedule", "appStart"]), P("enabled", "boolean", false, "是否启用"), P("time", "string", false, "schedule 专用 HH:mm"), P("weekdays", "number[]", false, "schedule 专用 1-7"), P("fromSelector", "string", false, "源模型选择器；空=任意"), P("toSelector", "string", false, "目标模型选择器"), P("switchPrimary", "boolean", false, "同时设为默认模型")]),
        extra("autoswitch.delete", "autoswitch", "删除模型自动切换规则", "删除一条自动切换规则。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("id", "string", true, "规则 id")]),
        extra("autoswitch.set_enabled", "autoswitch", "启用或停用自动切换规则", "切换规则启用状态。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("id", "string", true, "规则 id"), P("enabled", "boolean", true, "是否启用")]),
        extra("autoswitch.clear_logs", "autoswitch", "清空自动切换日志", "清空自动切换执行日志。",
            ActionRisk::Write, false, false, false, "immediate", vec![]),
        extra("settings.get", "settings", "读取桌面端常用设置", "返回白名单内的桌面设置（模式、默认模型、重试、跨项目等）。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("settings.patch", "settings", "修改桌面端设置", "白名单简单字段批量修改；复杂对象（降级链/分档）继续走界面；敏感写。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("values", "object", true, "键值对，仅允许 settings.get 中的白名单字段")]),
        extra("sessions.active.branch", "sessions", "从条目分支新会话", "对活跃会话执行 omp RPC branch，新建会话文件并切换；返回新 sessionId 与回填文本。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("entryId", "string", true, "转录条目 id")]),
        extra("sessions.active.fork", "sessions", "分叉活跃会话", "对活跃会话执行 omp RPC fork（复制历史与产物到新会话文件）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("entryId", "string", false, "到该条目为止；省略为整会话")]),
        extra("sessions.active.export_html", "sessions", "导出会话 HTML", "调用 omp RPC export_html 把会话导出为独立 HTML 文件；敏感写（可落到任意路径）。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId"), P("outputPath", "string", true, "输出 HTML 绝对路径")]),
        extra("sessions.active.continue", "sessions", "继续异常会话", "向活跃会话发送异常继续提示，触发续跑。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("tabId", "string", true, "目标会话 tabId")]),
        extra("sessions.queue.list", "sessions", "查看待提交消息队列", "列出指定或当前作用域（会话）的排队消息摘要。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("scope", "string", false, "队列作用域，默认当前")]),
        extra("sessions.queue.enqueue", "sessions", "加入待提交消息", "向指定会话作用域队尾追加一条待发送消息。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("scope", "string", false, "队列作用域，默认当前"), P("text", "string", true, "下发的正文载荷"), P("preview", "string", false, "列表预览，默认同 text"), P("attachments", "string[]", false, "附件路径清单")]),
        extra("sessions.queue.update", "sessions", "修改排队消息正文", "按 id 修改队列项的 text 与 preview。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("scope", "string", false, "队列作用域，默认当前"), P("id", "string", true, "队列项 id"), P("text", "string", true, "新的正文载荷"), P("preview", "string", false, "新的列表预览")]),
        extra("sessions.queue.remove", "sessions", "删除排队消息", "按 id 从队列移除待发送消息。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("scope", "string", false, "队列作用域，默认当前"), P("id", "string", true, "队列项 id")]),
        extra("sessions.queue.clear", "sessions", "清空待提交队列", "清空指定或当前作用域的整个待发送队列。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("scope", "string", false, "队列作用域，默认当前")]),
        extra("sessions.sync.state", "sessions", "查看会话同步状态", "返回项目同步配置、远端目录映射、自动同步开关与已推送数量。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("sessions.sync.configure", "sessions", "配置会话同步", "修改自动同步开关/间隔，或指定项目的 projectKey 与 auto 标记。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("cwd", "string", false, "项目工作区"), P("projectKey", "string", false, "项目同步 key"), P("auto", "boolean", false, "该项目是否参与自动同步"), P("autoEnabled", "boolean", false, "全局自动同步开关"), P("autoIntervalMinutes", "number", false, "自动同步间隔分钟")]),
        extra("sessions.sync.remote_list", "sessions", "列出远端会话包", "读取远端会话同步清单（敏感读：暴露项目名与会话标题）。",
            ActionRisk::Read, false, true, false, "immediate", vec![]),
        extra("sessions.sync.push_project", "sessions", "推送项目会话到远端", "打包并把指定项目的本机会话推送到同步远端（敏感写，数据离开本机）。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("cwd", "string", true, "项目工作区")]),
        extra("sessions.sync.pull", "sessions", "拉取远端会话", "把指定远端会话包解包落到本机目录并刷新任务列表。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("sessionId", "string", true, "远端会话 id"), P("localPath", "string", true, "本机落地目录绝对路径")]),
        extra("sessions.sync.enabled_set", "sessions", "开关会话同步", "开关远端会话同步通道（密钥仍只在界面设置，敏感写）。",
            ActionRisk::Write, true, false, false, "immediate",
            vec![P("enabled", "boolean", true, "是否开启")]),
        extra("memories.clear_project", "memories", "清空项目会话记忆与护栏", "删除指定 projectPath 下的全部会话记忆与路径护栏（不可恢复）。",
            ActionRisk::Write, false, false, false, "new_session",
            vec![P("projectPath", "string", true, "项目工作区绝对路径")]),
        extra("appearance.get", "appearance", "读取外观设置", "返回主题、背景、材质、实心度、字号缩放、正文风格等外观字段。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("appearance.patch", "appearance", "修改外观设置", "批量修改白名单外观字段并即时生效（亮度/色相/缩放有范围校验）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("values", "object", true, "外观字段键值对，仅限 appearance.get 返回的键")]),
        extra("shortcuts.get", "shortcuts", "读取快捷键绑定", "返回用户自定义快捷键绑定表。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("shortcuts.set", "shortcuts", "修改快捷键绑定", "为指定快捷键 id 设置按键序列；传空字符串恢复默认。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![PE("id", "string", true, "快捷键 id", &["search", "newSession", "fontIncrease", "fontDecrease", "fontReset"]), P("keys", "string", false, "按键序列；空串恢复默认")]),
        extra("evolution.auto_scan", "evolution", "执行自进化自动扫描", "运行一次自动扫描并更新自动运行状态与摘要。",
            ActionRisk::Write, false, false, false, "immediate", vec![]),
        extra("evolution.auto_apply", "evolution", "自动应用指定演化建议", "按建议 id 应用自进化建议（要求已开启自动写入；敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("ids", "string[]", true, "建议 id 列表"), P("cwd", "string", false, "项目工作区")]),
        extra("quota.sources.list", "quota", "列出配额源（脱敏）", "返回配额源 id、名称、预设、启用状态与脱敏 baseUrl；凭据字段不返回。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("telemetry.get", "telemetry", "读取遥测状态", "返回遥测开关、同意状态、待发送数量与最后发送信息。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("telemetry.set", "telemetry", "开关匿名遥测", "设置匿名遥测开关（需用户确认）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("enabled", "boolean", true, "是否开启匿名遥测")]),
        extra("models.sync.set_enabled", "models", "开关模型配置同步", "开关共享模型配置同步（同步密钥仍只在界面设置；敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("enabled", "boolean", true, "是否开启")]),
        extra("models.sync.pull", "models", "拉取共享模型配置", "从远端同步拉取并合并写入本机 models.yml（敏感写，长任务）。",
            ActionRisk::Write, true, false, true, "new_session", vec![]),
        extra("models.sync.push", "models", "推送共享模型配置", "把本机 models.yml 加密推送到同步远端；需提供远端 baseRevision（敏感写，长任务）。",
            ActionRisk::Write, true, false, true, "immediate",
            vec![P("baseRevision", "number", true, "远端当前版本号"), P("force", "boolean", false, "强制覆盖远端")]),
        extra("skills.security.state", "skills", "读取技能安检状态", "返回技能安全审查状态、黑名单与修复记录摘要。",
            ActionRisk::Read, false, false, false, "immediate", vec![]),
        extra("skills.security.scan_plugin", "skills", "审查插件源码", "调用模型审查指定插件源码并记录结果（长任务写）。",
            ActionRisk::Write, false, false, true, "immediate",
            vec![P("pluginId", "string", true, "插件 id"), P("model", "string", false, "审查模型选择器")]),
        extra("skills.security.release", "skills", "解除技能安全黑名单", "把技能从安全黑名单移除（敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("skill", "string", true, "技能名")]),
        extra("skills.security.repair_prompt", "skills", "读取技能修复提示词", "生成并返回该技能的修复提示词（不执行修改）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("skill", "string", true, "技能名")]),
        extra("skills.repair.run", "skills", "执行技能自动修复", "备份技能后用模型修复其安检问题（敏感写，长任务）。",
            ActionRisk::Write, true, false, true, "new_session",
            vec![P("skill", "string", true, "技能名"), P("model", "string", false, "修复模型选择器")]),
        extra("skills.repair.rollback", "skills", "回滚技能修复", "按备份目录恢复被修复前的技能（敏感写）。",
            ActionRisk::Write, true, false, false, "new_session",
            vec![P("backupPath", "string", true, "修复备份目录路径")]),
        extra("market.skills.preview", "market", "预览市场技能", "按来源与市场 id 生成技能安装预览与安全审查建议。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![PE("source", "string", true, "市场来源", &["modelscope", "skillhub"]), P("id", "string", true, "市场技能 id"), P("scope", "string", false, "安装作用域"), P("cwd", "string", false, "项目工作区")]),
        extra("app.update.download", "app", "下载应用更新包", "从受信发布页下载并校验应用更新安装包（系统级，长任务）。",
            ActionRisk::Admin, false, false, true, "immediate",
            vec![P("url", "string", true, "安装包下载 URL（仅受信域名）")]),
        extra("app.update.install", "app", "安装应用更新包", "执行已下载固定的安装包并重启应用（系统级）。",
            ActionRisk::Admin, false, false, false, "immediate",
            vec![P("installer", "string", true, "安装包路径（必须是应用下载的固定文件）")]),
        extra("flows.run_entry", "flows", "运行流程库条目", "按条目 id 启动一次流程库运行（技能/命令走工作台新建会话；workflow/schedule 请用对应动作）。",
            ActionRisk::Write, false, false, false, "immediate",
            vec![P("entryId", "string", true, "流程库条目 id"), P("args", "string", false, "附加参数文本"), P("mode", "string", false, "send（默认发送）或 prefill"), P("cwd", "string", false, "覆盖工作区")]),
        extra("resources.read", "resources", "读取能力文件内容", "按能力文件路径读取技能/命令/钩子/工具正文（受能力目录白名单约束）。",
            ActionRisk::Read, false, false, false, "immediate",
            vec![P("path", "string", true, "能力文件相对/绝对路径"), P("cwd", "string", false, "可选工作区")]),
    ]
});

pub fn registry() -> &'static [ActionSpec] {
    &ACTIONS
}

pub fn spec_by_id(id: &str) -> Option<&'static ActionSpec> {
    ACTIONS.iter().find(|spec| spec.id == id)
}

pub fn validate_args(spec: &ActionSpec, args: &Value) -> Result<(), String> {
    let map = match args {
        Value::Object(map) => map,
        _ => return Err("args 必须是 JSON 对象".into()),
    };
    for param in &spec.params {
        let value = map.get(param.name);
        if param.required && value.map(Value::is_null).unwrap_or(true) {
            return Err(format!("缺少必填参数 {}", param.name));
        }
        let Some(value) = value else { continue };
        if value.is_null() {
            continue;
        }
        let ok = match param.kind {
            "string" => value.is_string(),
            "boolean" => value.is_boolean(),
            "number" => value.is_number(),
            "string[]" => value
                .as_array()
                .map(|list| list.iter().all(Value::is_string))
                .unwrap_or(false),
            "number[]" => value
                .as_array()
                .map(|list| list.iter().all(Value::is_number))
                .unwrap_or(false),
            "array" => value.is_array(),
            "object" => value.is_object(),
            _ => true,
        };
        if !ok {
            return Err(format!(
                "参数 {} 类型应为 {}，收到 {}",
                param.name, param.kind, type_name(value)
            ));
        }
        if !param.enum_values.is_empty() {
            let text = value.as_str().unwrap_or("");
            if !param.enum_values.contains(&text) {
                return Err(format!(
                    "参数 {} 只能是 {}，收到 {text}",
                    param.name,
                    param.enum_values.join(" / ")
                ));
            }
        }
    }
    for key in map.keys() {
        if !spec.params.iter().any(|p| p.name == key) {
            let allowed: Vec<&str> = spec.params.iter().map(|p| p.name).collect();
            return Err(format!(
                "未知参数 {key}（可用参数：{}）",
                if allowed.is_empty() {
                    "无".to_string()
                } else {
                    allowed.join(", ")
                }
            ));
        }
    }
    Ok(())
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/* ---------- 设置 ---------- */

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppControlSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub write_enabled: bool,
    #[serde(default)]
    pub admin_enabled: bool,
}

impl Default for AppControlSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            write_enabled: true,
            admin_enabled: false,
        }
    }
}

fn fail_closed_settings() -> AppControlSettings {
    // 文件损坏 / schema 不兼容时宁可关闭写权限并保留只读能力，也不能静默恢复默认开启写。
    AppControlSettings {
        enabled: true,
        write_enabled: false,
        admin_enabled: false,
    }
}

fn settings_from_read(result: Result<Value, String>) -> AppControlSettings {
    match result {
        // 文件不存在是全新安装：按默认值（开启）处理。
        Ok(value) if value.is_null() => AppControlSettings::default(),
        Ok(value) => serde_json::from_value(value).unwrap_or_else(|error| {
            log::warn!("应用接口设置解析失败，按写操作关闭处理：{error}");
            fail_closed_settings()
        }),
        Err(error) => {
            log::warn!("应用接口设置读取失败，按写操作关闭处理：{error}");
            fail_closed_settings()
        }
    }
}

pub fn read_settings() -> AppControlSettings {
    settings_from_read(crate::app_state::read_data("settings"))
}

#[tauri::command]
pub fn app_control_settings_get() -> AppControlSettings {
    read_settings()
}

#[tauri::command]
pub fn app_control_settings_set(
    app: AppHandle,
    settings: AppControlSettings,
) -> Result<AppControlSettings, String> {
    let value = serde_json::to_value(&settings).map_err(|e| format!("序列化设置失败：{e}"))?;
    crate::app_state::write_data(Some(&app), "settings", value)?;
    Ok(settings)
}

/* ---------- 审批档与确认策略 ---------- */

/// 会话审批档：`yolo`（全部自动/完全访问）之外一律从严处理；未知会话按 `always-ask`。
pub fn tier_for_tab(app: &AppHandle, tab_id: &str) -> String {
    if tab_id.trim().is_empty() || is_excluded_tab(tab_id) {
        return "always-ask".to_string();
    }
    crate::approval_overlay::approval_mode_for_tab(app, tab_id)
        .unwrap_or_else(|| "always-ask".to_string())
}

fn is_excluded_tab(tab_id: &str) -> bool {
    let tab = tab_id.trim();
    tab.is_empty()
        || tab.starts_with("sched-")
        || crate::agent::is_workflow_actor_tab_id(tab)
}

pub fn requires_confirm(spec: &ActionSpec, tier: &str) -> bool {
    match spec.risk {
        ActionRisk::Read => spec.sensitive_read,
        // 敏感写任何档位都确认；普通写只在完全访问档（yolo）免确认
        ActionRisk::Write => spec.sensitive || tier != "yolo",
        ActionRisk::Destructive | ActionRisk::Admin => true,
    }
}

fn sensitive_key_name(lower: &str) -> bool {
    [
        "apikey", "api_key", "api-key", "secret", "token", "password", "authorization",
        "cookie", "credential", "privatekey", "private_key", "private-key", "x-auth",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        && !lower.contains("configured")
}

/// 请求头 / 环境变量整块脱敏：header 名任意，不能只按常见密钥名匹配。
fn mask_all_strings(value: &Value) -> Value {
    match value {
        Value::String(_) => Value::String("***".into()),
        Value::Array(list) => Value::Array(list.iter().map(mask_all_strings).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| (key.clone(), mask_all_strings(item)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// 脱敏审计与确认共用的参数视图。`max_chars = Some(200)` 用于审计落盘限长；
/// 确认弹窗传 `None`，避免长正文只显示前 200 字导致用户不知情批准。
fn mask_value(value: &Value, max_chars: Option<usize>) -> Value {
    match value {
        Value::Object(map) => {
            // config.entries.set 的条目：[{ key, kind, value }]，key 命中敏感词时 value 也脱敏
            let secret_entry = map
                .get("key")
                .and_then(Value::as_str)
                .map(crate::app_domain::is_secret_config_key)
                .unwrap_or(false);
            let mut out = Map::new();
            for (key, item) in map {
                let lower = key.to_lowercase();
                if sensitive_key_name(&lower) || (secret_entry && lower == "value") {
                    out.insert(key.clone(), Value::String("***".into()));
                } else if (lower == "headers" || lower == "env") && item.is_object() {
                    out.insert(key.clone(), mask_all_strings(item));
                } else {
                    out.insert(key.clone(), mask_value(item, max_chars));
                }
            }
            Value::Object(out)
        }
        Value::Array(list) => Value::Array(
            list.iter()
                .map(|item| mask_value(item, max_chars))
                .collect(),
        ),
        Value::String(text) => match max_chars {
            Some(limit) if text.chars().count() > limit => {
                let cut: String = text.chars().take(limit).collect();
                Value::String(format!("{cut}…"))
            }
            _ => Value::String(text.clone()),
        },
        other => other.clone(),
    }
}

/* ---------- 主窗往返：确认 / 密钥 / 活跃会话 ---------- */

#[derive(Clone, Debug)]
pub struct UiReply {
    pub approved: bool,
    pub value: Value,
}

static PENDING_UI: LazyLock<Mutex<HashMap<String, tokio::sync::oneshot::Sender<UiReply>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn rand_token() -> String {
    let mut bytes = [0u8; 6];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn request_ui(app: &AppHandle, kind: &str, payload: Value) -> Result<UiReply, String> {
    let request_id = format!("ui-{}-{}", now_ms(), rand_token());
    let (tx, rx) = tokio::sync::oneshot::channel();
    lock(&PENDING_UI).insert(request_id.clone(), tx);
    // 需要人点确认/输入密钥时唤醒主窗；活跃会话检查是静默的，不弹窗不抢焦点
    if matches!(kind, "confirm" | "secret") {
        crate::focus_main_window(app);
    }
    let _ = app.emit_to(
        "main",
        "app-control-ui-request",
        json!({ "requestId": request_id, "kind": kind, "payload": payload }),
    );
    match tokio::time::timeout(Duration::from_secs(UI_TIMEOUT_SECS), rx).await {
        Ok(Ok(reply)) => Ok(reply),
        Ok(Err(_)) => Err("主窗已关闭该请求".into()),
        Err(_) => {
            lock(&PENDING_UI).remove(&request_id);
            Err(format!(
                "等待桌面确认超时（{UI_TIMEOUT_SECS} 秒），已按拒绝处理"
            ))
        }
    }
}

#[tauri::command]
pub fn app_control_ui_resolve(
    request_id: String,
    approved: bool,
    value: Option<Value>,
) -> Result<(), String> {
    let sender = lock(&PENDING_UI)
        .remove(&request_id)
        .ok_or("确认请求已过期或不存在")?;
    sender
        .send(UiReply {
            approved,
            value: value.unwrap_or(Value::Null),
        })
        .map_err(|_| "主窗请求通道已关闭".to_string())
}

/// 主窗收到确认/密钥请求后没渲染出界面（例如前端异常）时也能主动取消。
#[tauri::command]
pub fn app_control_ui_cancel(request_id: String) -> Result<(), String> {
    let sender = lock(&PENDING_UI)
        .remove(&request_id)
        .ok_or("确认请求已过期或不存在")?;
    let _ = sender.send(UiReply {
        approved: false,
        value: Value::Null,
    });
    Ok(())
}

/* ---------- 长任务 ---------- */

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobState {
    id: String,
    /// 发起任务的会话：/job 查询只能看自己会话的任务
    #[serde(skip_serializing)]
    tab_id: String,
    action: String,
    status: &'static str,
    result: Option<Value>,
    error: Option<String>,
    started_at: u64,
    finished_at: u64,
}

static JOBS: LazyLock<Mutex<HashMap<String, JobState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// 只保留最近这么多条已完成任务，防止长任务反复调用把结果永久堆在内存里。
const MAX_FINISHED_JOBS: usize = 100;

fn prune_finished_jobs(jobs: &mut HashMap<String, JobState>) {
    let mut finished: Vec<(u64, String)> = jobs
        .iter()
        .filter(|(_, job)| job.status != "running")
        .map(|(id, job)| (job.finished_at, id.clone()))
        .collect();
    if finished.len() <= MAX_FINISHED_JOBS {
        return;
    }
    finished.sort_by_key(|(finished_at, _)| *finished_at);
    let excess = finished.len().saturating_sub(MAX_FINISHED_JOBS);
    for (_, id) in finished.into_iter().take(excess) {
        jobs.remove(&id);
    }
}

pub fn get_job(id: &str, tab_id: &str) -> Option<Value> {
    lock(&JOBS)
        .get(id)
        .filter(|job| job.tab_id == tab_id)
        .and_then(|job| serde_json::to_value(job).ok())
}

fn spawn_job(app: &AppHandle, tab_id: &str, spec: &'static ActionSpec, args: Value) -> Value {
    let id = format!("job-{}-{}", now_ms(), rand_token());
    {
        let mut jobs = lock(&JOBS);
        prune_finished_jobs(&mut jobs);
        jobs.insert(
            id.clone(),
            JobState {
                id: id.clone(),
                tab_id: tab_id.to_string(),
                action: spec.id.to_string(),
                status: "running",
                result: None,
                error: None,
                started_at: now_ms(),
                finished_at: 0,
            },
        );
    }
    let app_clone = app.clone();
    let tab = tab_id.to_string();
    let action = spec.id;
    let job_id = id.clone();
    let started = Instant::now();
    tauri::async_runtime::spawn(async move {
        let result = crate::app_domain::execute(&app_clone, &tab, action, &args).await;
        let (status, result_value, error) = match result {
            Ok(data) => ("succeeded", Some(data), None),
            Err(error) => ("failed", None, Some(error)),
        };
        append_audit(
            &tab,
            action,
            spec.risk,
            if error.is_none() { "ok" } else { "error" },
            error.as_deref(),
            &args,
            started.elapsed().as_millis() as u64,
        );
        if let Some(job) = lock(&JOBS).get_mut(&job_id) {
            job.status = status;
            job.result = result_value;
            job.error = error;
            job.finished_at = now_ms();
        }
    });
    json!({
        "jobId": id,
        "status": "running",
        "effect": spec.effect,
        "pollWith": "app_job",
    })
}

/* ---------- 审计日志 ---------- */

fn audit_path() -> Option<std::path::PathBuf> {
    crate::app_state::state_dir().ok().map(|dir| dir.join("audit.jsonl"))
}

fn append_audit(
    tab_id: &str,
    action: &str,
    risk: ActionRisk,
    outcome: &str,
    error: Option<&str>,
    args: &Value,
    duration_ms: u64,
) {
    let Some(path) = audit_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > AUDIT_MAX_BYTES {
            let backup = path.with_extension("jsonl.1");
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&path, &backup);
        }
    }
    let entry = json!({
        "ts": now_ms(),
        "tabId": tab_id,
        "action": action,
        "risk": risk.as_str(),
        "outcome": outcome,
        "error": error,
        "args": mask_value(args, Some(200)),
        "durationMs": duration_ms,
    });
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{}", entry);
    }
}

#[tauri::command]
pub fn app_control_audit_tail(limit: Option<usize>) -> Result<Vec<Value>, String> {
    let path = audit_path().ok_or("无法定位状态目录")?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取审计日志失败：{e}"))?;
    let take = limit.unwrap_or(AUDIT_TAIL_DEFAULT).clamp(1, 500);
    let lines: Vec<&str> = raw.lines().collect();
    let start = lines.len().saturating_sub(take);
    Ok(lines[start..]
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect())
}

#[tauri::command]
pub fn app_control_audit_clear() -> Result<(), String> {
    let path = audit_path().ok_or("无法定位状态目录")?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("清空审计日志失败：{e}"))?;
    }
    Ok(())
}

/* ---------- 能力目录与调用 ---------- */

fn action_view(spec: &ActionSpec, tier: &str) -> Value {
    let params: Vec<Value> = spec
        .params
        .iter()
        .map(|param| {
            json!({
                "name": param.name,
                "type": param.kind,
                "required": param.required,
                "description": param.description,
                "enum": param.enum_values,
            })
        })
        .collect();
    json!({
        "id": spec.id,
        "domain": spec.domain,
        "title": spec.title,
        "description": spec.description,
        "risk": spec.risk.as_str(),
        "sensitive": spec.sensitive,
        "sensitiveRead": spec.sensitive_read,
        "longRunning": spec.long_running,
        "effect": spec.effect,
        "confirmRequired": requires_confirm(spec, tier),
        "params": params,
    })
}

pub fn capabilities(
    settings: &AppControlSettings,
    tier: &str,
    domain: Option<&str>,
    keyword: Option<&str>,
) -> Vec<Value> {
    if !settings.enabled {
        return Vec::new();
    }
    let needle = keyword.map(|k| k.to_lowercase());
    registry()
        .iter()
        .filter(|spec| {
            if spec.risk == ActionRisk::Admin && !settings.admin_enabled {
                return false;
            }
            if spec.risk != ActionRisk::Read && !settings.write_enabled {
                return false;
            }
            if let Some(domain) = domain {
                if spec.domain != domain {
                    return false;
                }
            }
            if let Some(q) = needle.as_deref() {
                let hay = format!(
                    "{} {} {} {}",
                    spec.id, spec.domain, spec.title, spec.description
                )
                .to_lowercase();
                if !hay.contains(q) {
                    return false;
                }
            }
            true
        })
        .map(|spec| action_view(spec, tier))
        .collect()
}

async fn call_inner(
    app: &AppHandle,
    tab_id: &str,
    spec: &'static ActionSpec,
    args: &Value,
) -> Result<Value, String> {
    if is_excluded_tab(tab_id) {
        return Err("当前会话类型不开放应用接口（定时任务、工作流或来源不明）".into());
    }
    let settings = read_settings();
    if !settings.enabled {
        return Err("应用接口已在设置中关闭".into());
    }
    if spec.risk != ActionRisk::Read && !settings.write_enabled {
        return Err("应用接口的写操作已在设置中关闭".into());
    }
    if spec.risk == ActionRisk::Admin && !settings.admin_enabled {
        return Err("系统级（admin）应用动作默认关闭，请在设置中开启".into());
    }
    validate_args(spec, args)?;
    let tier = tier_for_tab(app, tab_id);
    if requires_confirm(spec, &tier) {
        let reply = request_ui(
            app,
            "confirm",
            json!({
                "action": spec.id,
                "title": spec.title,
                "description": spec.description,
                "risk": spec.risk.as_str(),
                "sensitive": spec.sensitive,
                "effect": spec.effect,
                "args": mask_value(args, None),
            }),
        )
        .await?;
        if !reply.approved {
            return Err("用户拒绝了该操作".into());
        }
    }
    if spec.long_running {
        return Ok(json!({ "ok": true, "data": spawn_job(app, tab_id, spec, args.clone()) }));
    }
    let data = crate::app_domain::execute(app, tab_id, spec.id, args).await?;
    Ok(json!({ "ok": true, "data": data, "effect": spec.effect }))
}

/// 统一调用入口：参数校验、授权、确认、执行与脱敏审计都在这里。
pub async fn call_action(
    app: &AppHandle,
    tab_id: &str,
    action: &str,
    args: &Value,
) -> Result<Value, String> {
    let Some(spec) = spec_by_id(action) else {
        return Err(format!("未知动作：{action}（先用 app_capabilities 查询可用动作）"));
    };
    let started = Instant::now();
    let result = call_inner(app, tab_id, spec, args).await;
    append_audit(
        tab_id,
        spec.id,
        spec.risk,
        if result.is_ok() { "ok" } else { "error" },
        result.as_ref().err().map(String::as_str),
        args,
        started.elapsed().as_millis() as u64,
    );
    match result {
        Ok(mut value) => {
            if let Some(obj) = value.as_object_mut() {
                obj.insert("effect".into(), Value::String(spec.effect.into()));
            }
            Ok(value)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_ids_are_unique_and_snake_domains() {
        let mut seen = std::collections::BTreeSet::new();
        for spec in registry() {
            assert!(seen.insert(spec.id), "重复动作 id：{}", spec.id);
            assert!(spec.id.starts_with(spec.domain), "{} 前缀不属于 {}", spec.id, spec.domain);
            assert!(!spec.description.is_empty());
            assert!(matches!(spec.effect, "immediate" | "new_session" | "requires_restart"));
            let mut params = std::collections::BTreeSet::new();
            for param in &spec.params {
                assert!(params.insert(param.name), "{} 参数重复：{}", spec.id, param.name);
            }
        }
    }

    #[test]
    fn confirmation_matrix_matches_policy() {
        let write = spec_by_id("schedules.save").unwrap();
        let sensitive_write = spec_by_id("providers.save").unwrap();
        let destructive = spec_by_id("sessions.delete").unwrap();
        let read = spec_by_id("projects.list").unwrap();
        assert!(requires_confirm(write, "always-ask"));
        assert!(requires_confirm(write, "write"));
        assert!(!requires_confirm(write, "yolo"));
        assert!(requires_confirm(sensitive_write, "yolo"));
        assert!(requires_confirm(destructive, "yolo"));
        assert!(!requires_confirm(read, "always-ask"));
    }

    #[test]
    fn validation_enforces_types_required_and_unknown_keys() {
        let save = spec_by_id("schedules.save").unwrap();
        let ok = json!({
            "name": "日报",
            "cwd": "C:\\work",
            "cron": "0 9 * * 1-5",
            "prompt": "总结昨天的提交"
        });
        assert!(validate_args(save, &ok).is_ok());
        let missing = json!({ "name": "x" });
        assert!(validate_args(save, &missing).is_err());
        let wrong_type = json!({
            "name": "x",
            "cwd": "C:\\work",
            "cron": "0 9 * * *",
            "prompt": "p",
            "enabled": "yes"
        });
        assert!(validate_args(save, &wrong_type).is_err());
        let unknown = json!({
            "name": "x",
            "cwd": "C:\\work",
            "cron": "0 9 * * *",
            "prompt": "p",
            "extra": 1
        });
        assert!(validate_args(save, &unknown).is_err());
        let enums = json!({
            "name": "x",
            "cwd": "C:\\work",
            "cron": "0 9 * * *",
            "prompt": "p",
            "mode": "nope"
        });
        assert!(validate_args(save, &enums).is_err());
    }

    #[test]
    fn audit_masks_secrets_and_truncates() {
        let masked = mask_value(
            &json!({
                "id": "p1",
                "apiKey": "sk-secret",
                "nested": { "token": "abc", "apiKeyConfigured": true },
                "long": "x".repeat(300)
            }),
            Some(200),
        );
        assert_eq!(masked["apiKey"], "***");
        assert_eq!(masked["nested"]["token"], "***");
        assert_eq!(masked["nested"]["apiKeyConfigured"], true);
        assert!(masked["long"].as_str().unwrap().chars().count() <= 201);
    }

    #[test]
    fn mask_covers_headers_and_config_entry_values() {
        let masked = mask_value(
            &json!({
                "headers": { "X-Api-Key": "sk-1", "X-Custom": "secret-value" },
                "entries": [
                    { "key": "providers.foo.apiKey", "kind": "string", "value": "sk-live" },
                    { "key": "theme.dark", "kind": "string", "value": "titanium" }
                ]
            }),
            Some(200),
        );
        assert_eq!(masked["headers"]["X-Api-Key"], "***");
        assert_eq!(masked["headers"]["X-Custom"], "***");
        assert_eq!(masked["entries"][0]["value"], "***");
        assert_eq!(masked["entries"][1]["value"], "titanium");
    }

    #[test]
    fn confirm_view_keeps_full_text_while_audit_truncates() {
        let long = "y".repeat(300);
        let confirm = mask_value(&json!({ "content": long }), None);
        assert_eq!(confirm["content"].as_str().unwrap().chars().count(), 300);
        let audit = mask_value(&json!({ "content": long }), Some(200));
        assert!(audit["content"].as_str().unwrap().chars().count() <= 201);
    }

    #[test]
    fn settings_read_failure_fails_closed() {
        let missing = settings_from_read(Ok(Value::Null));
        assert!(missing.enabled && missing.write_enabled && !missing.admin_enabled);
        let broken = settings_from_read(Err("状态文件损坏".into()));
        assert!(broken.enabled && !broken.write_enabled && !broken.admin_enabled);
        let malformed = settings_from_read(Ok(json!({ "enabled": "yes" })));
        assert!(!malformed.write_enabled);
    }

    #[test]
    fn finished_jobs_are_pruned_but_running_jobs_stay() {
        let mut jobs: HashMap<String, JobState> = HashMap::new();
        for index in 0..(MAX_FINISHED_JOBS + 5) {
            jobs.insert(
                format!("done-{index}"),
                JobState {
                    id: format!("done-{index}"),
                    tab_id: "tab-a".into(),
                    action: "demo".into(),
                    status: "succeeded",
                    result: None,
                    error: None,
                    started_at: 0,
                    finished_at: index as u64 + 1,
                },
            );
        }
        jobs.insert(
            "running".into(),
            JobState {
                id: "running".into(),
                tab_id: "tab-a".into(),
                action: "demo".into(),
                status: "running",
                result: None,
                error: None,
                started_at: 0,
                finished_at: 0,
            },
        );
        prune_finished_jobs(&mut jobs);
        assert_eq!(jobs.len(), MAX_FINISHED_JOBS + 1);
        assert!(jobs.contains_key("running"));
        assert!(!jobs.contains_key("done-0"));
        assert!(jobs.contains_key(&format!("done-{}", MAX_FINISHED_JOBS + 4)));
    }

    #[test]
    fn job_lookup_is_scoped_to_bound_tab() {
        lock(&JOBS).insert(
            "job-scope".into(),
            JobState {
                id: "job-scope".into(),
                tab_id: "tab-a".into(),
                action: "demo".into(),
                status: "succeeded",
                result: None,
                error: None,
                started_at: 0,
                finished_at: 1,
            },
        );
        assert!(get_job("job-scope", "tab-a").is_some());
        assert!(get_job("job-scope", "tab-b").is_none());
        lock(&JOBS).remove("job-scope");
    }

    #[test]
    fn capabilities_hide_disabled_admin_and_writes() {
        let settings = AppControlSettings::default();
        let all = capabilities(&settings, "yolo", None, None);
        assert!(all.iter().all(|v| v["risk"] != "admin"));
        assert!(all.iter().any(|v| v["id"] == "schedules.list"));

        let read_only = AppControlSettings {
            enabled: true,
            write_enabled: false,
            admin_enabled: false,
        };
        let listed = capabilities(&read_only, "yolo", None, None);
        assert!(listed.iter().all(|v| v["risk"] == "read"));

        let disabled = AppControlSettings {
            enabled: false,
            ..Default::default()
        };
        assert!(capabilities(&disabled, "yolo", None, None).is_empty());
    }

    #[test]
    fn excluded_tabs_are_rejected() {
        assert!(is_excluded_tab(""));
        assert!(is_excluded_tab("sched-123"));
        assert!(!is_excluded_tab("tab-normal"));
    }
}
