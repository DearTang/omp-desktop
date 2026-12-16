//! 核心命令的结构化错误：保留给用户看的中文文案，同时带稳定 ASCII 错误码。
//!
//! 前端 `invokeCommand` 会把 `{ code, message }` 规整为 Error（保留 message 兼容现有提示），
//! 并把 code 作为遥测 `errorCode`，让服务端不靠原始报错字符串也能归类。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    /// 配额/登录态查询：按上游文案归入稳定错误码（顺序从具体到宽泛）。
    pub fn quota(message: impl Into<String>) -> Self {
        let message = message.into();
        let lower = message.to_lowercase();
        let code = if contains_any(&lower, &[
            "未配置", "请先填写", "尚未获取", "尚未登录", "尚未捕获", "请先登录", "请先在",
            "不是合法的 url", "只支持 http/https", "还是空的", "missing config",
            "query address", "relative url without a base",
        ]) {
            "QUOTA_CONFIG_MISSING"
        } else if contains_any(&lower, &["未订阅 coding plan", "no active token plan subscription"]) {
            "QUOTA_SUBSCRIPTION_MISSING"
        } else if contains_any(&lower, &[
            "身份验证失败", "认证失败", "鉴权失败", "未授权", "unauthorized", "forbidden",
            "invalid token", "invalid_token", "token expired", "401", "403", "登录已过期",
            "登录失效",
        ]) {
            "QUOTA_AUTH_FAILED"
        } else if contains_any(&lower, &["超时", "timed out", "etimedout", "timeout"]) {
            "QUOTA_TIMEOUT"
        } else if contains_any(&lower, &["429", "too many requests", "rate limit", "限流", "过于频繁"]) {
            "QUOTA_RATE_LIMITED"
        } else if contains_any(&lower, &[
            "error sending request", "连接失败", "connection refused", "econnrefused",
            "econnreset", "enotfound", "dns", "network", "请求失败",
        ]) {
            "QUOTA_NETWORK"
        } else if contains_any(&lower, &[
            "配额响应缺少 data", "解析失败", "parse error", "invalid json", "缺少 data",
            "响应格式", "反序列化失败",
        ]) {
            "QUOTA_RESPONSE_INVALID"
        } else {
            "QUOTA_FAILED"
        };
        Self::new(code, message)
    }

    /// git 命令失败：从 git 原生报错/超时文案提取稳定错误码。
    pub fn git(message: impl Into<String>) -> Self {
        let message = message.into();
        let lower = message.to_lowercase();
        let code = if lower.contains("invalid path") || lower.contains("unable to add") {
            "GIT_INVALID_PATH"
        } else if lower.contains("not a git repository") || message.contains("不是 git 仓库") {
            "GIT_NOT_REPOSITORY"
        } else if message.contains("工作区目录不存在或不可访问") {
            "GIT_WORKTREE_MISSING"
        } else if lower.contains("超时") || lower.contains("timed out") {
            "GIT_TIMEOUT"
        } else if lower.contains("index.lock") || lower.contains("another git process")
            || lower.contains("lock file") || message.contains("被占用")
        {
            "GIT_LOCKED"
        } else if lower.contains("hook") || message.contains("钩子") {
            "GIT_HOOK_FAILED"
        } else {
            "GIT_COMMAND_FAILED"
        };
        Self::new(code, message)
    }

    /// 项目文件/文件树命令失败。
    pub fn file(message: impl Into<String>) -> Self {
        let message = message.into();
        let code = if message.contains("目录不存在或不可访问") {
            "FILE_MISSING_DIRECTORY"
        } else if message.contains("项目根目录之外") || message.contains("根目录之外") {
            "FILE_OUTSIDE_ROOT"
        } else if message.contains("路径不可访问")
            || message.contains("不存在")
            || message.contains("找不到")
            || message.to_lowercase().contains("os error 2")
        {
            "FILE_MISSING_FILE"
        } else {
            "FILE_OPERATION_FAILED"
        };
        Self::new(code, message)
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {}

fn contains_any(text: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| text.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_classification_prefers_specific_categories() {
        let auth = CommandError::quota("配额响应缺少 data（code=Some(1000) msg=Some(\"身份验证失败。\")）");
        assert_eq!(auth.code, "QUOTA_AUTH_FAILED");
        let config = CommandError::quota("尚未获取 stepfun 的 MiniMax 登录信息");
        assert_eq!(config.code, "QUOTA_CONFIG_MISSING");
        let net = CommandError::quota("配额请求失败：error sending request for url (https://x/api)");
        assert_eq!(net.code, "QUOTA_NETWORK");
        let sub = CommandError::quota("no active token plan subscription");
        assert_eq!(sub.code, "QUOTA_SUBSCRIPTION_MISSING");
        let resp = CommandError::quota("配额响应缺少 data（code=Some(500)）");
        assert_eq!(resp.code, "QUOTA_RESPONSE_INVALID");
        assert_eq!(CommandError::quota("奇怪的失败").code, "QUOTA_FAILED");
        assert_eq!(auth.message, "配额响应缺少 data（code=Some(1000) msg=Some(\"身份验证失败。\")）");
    }

    #[test]
    fn git_and_file_classification() {
        assert_eq!(CommandError::git("error: invalid path 'nul'").code, "GIT_INVALID_PATH");
        assert_eq!(CommandError::git("git 命令超时（超过 180 秒），已终止").code, "GIT_TIMEOUT");
        assert_eq!(CommandError::git("fatal: not a git repository").code, "GIT_NOT_REPOSITORY");
        assert_eq!(CommandError::git("fatal: Unable to create .../.git/index.lock: File exists").code, "GIT_LOCKED");
        assert_eq!(CommandError::file("目录不存在或不可访问：docs").code, "FILE_MISSING_DIRECTORY");
        assert_eq!(CommandError::file("路径指向项目根目录之外：C:/x").code, "FILE_OUTSIDE_ROOT");
        assert_eq!(CommandError::file("路径不可访问：F:/a（系统找不到指定的文件）").code, "FILE_MISSING_FILE");
    }
}
