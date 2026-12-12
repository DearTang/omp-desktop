// 遥测编译期配置的解析：build.rs 经 include! 引入，lib 测试经 #[path] 引入同一份源码。

/// 遥测编译期配置的本地回退文件（已被 .gitignore 覆盖）：地址与密钥不进仓库，也不进命令行历史。
pub const TELEMETRY_LOCAL_FILE: &str = ".env.telemetry.local";
pub const TELEMETRY_KEYS: [&str; 5] = [
    "OMP_TELEMETRY_ENDPOINT",
    "OMP_TELEMETRY_KEY",
    "OMP_TELEMETRY_CA_PATH",
    "OMP_TELEMETRY_SPKI_SHA256",
    "OMP_TELEMETRY_ALLOW_TEST",
];

/// 解析 KEY=VALUE 行：跳过空行与 `#` 注释，值去掉首尾空白与成对引号。
pub fn parse_env_file(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            let (key, value) = line.split_once('=')?;
            let value = value.trim();
            let unquoted = |quote: char| {
                value
                    .strip_prefix(quote)
                    .and_then(|value| value.strip_suffix(quote))
            };
            let value = unquoted('"').or_else(|| unquoted('\'')).unwrap_or(value);
            Some((key.trim().to_string(), value.to_string()))
        })
        .collect()
}

/// 进程环境变量优先，未设置时取本地文件里的值；空白值视同未设置。
pub fn telemetry_settings(local: &[(String, String)]) -> Vec<(&'static str, String)> {
    TELEMETRY_KEYS
        .iter()
        .filter_map(|key| {
            let from_env = std::env::var(key)
                .ok()
                .filter(|value| !value.trim().is_empty());
            let value = from_env
                .or_else(|| {
                    local
                        .iter()
                        .find(|(name, _)| name == key)
                        .map(|(_, value)| value.clone())
                })
                .filter(|value| !value.trim().is_empty())?;
            Some((*key, value.clone()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_env_file_parsing_skips_comments_and_strips_quotes() {
        let parsed = parse_env_file(
            "# comment\n\n  A=https://example.com \nB=\"x=y\" \nC='z' \nD=\nNO_EQUALS_SIGN\n",
        );
        assert_eq!(
            parsed,
            vec![
                ("A".to_string(), "https://example.com".to_string()),
                ("B".to_string(), "x=y".to_string()),
                ("C".to_string(), "z".to_string()),
                ("D".to_string(), String::new()),
            ]
        );
    }

    #[test]
    fn telemetry_settings_drop_unknown_and_blank_values() {
        let settings = telemetry_settings(&[
            ("OMP_TELEMETRY_ALLOW_TEST".to_string(), "  ".to_string()),
            ("UNKNOWN".to_string(), "x".to_string()),
            (
                "OMP_TELEMETRY_ENDPOINT".to_string(),
                "https://example.com".to_string(),
            ),
        ]);
        assert!(settings
            .iter()
            .all(|(key, value)| TELEMETRY_KEYS.contains(key) && !value.trim().is_empty()));
        let endpoint = std::env::var("OMP_TELEMETRY_ENDPOINT")
            .unwrap_or_else(|_| "https://example.com".to_string());
        assert!(settings.contains(&("OMP_TELEMETRY_ENDPOINT", endpoint)));
    }
}
