use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

const INSTALL_HINT: &str = "未找到 CC Safety Net，请先安装 cc-safety-net@2.9.2，并确保命令在 PATH 中或位于 ~/.omp/plugins/node_modules/.bin。";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSafetyNetState {
    pub installed: bool,
    pub version: Option<String>,
    pub level: Option<String>,
    pub policy_path: Option<String>,
    pub executable_path: Option<String>,
    pub key_configured: bool,
    pub signing_key_path: Option<String>,
    pub probe_allowed: bool,
    pub exact_allow_path: bool,
    pub rule_id: Option<String>,
    pub reason: Option<String>,
    pub detail: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSafetyNetProposal {
    pub proposal_path: String,
    pub apply_command: String,
    pub check_output: String,
}

struct Executable {
    path: PathBuf,
    node: Option<PathBuf>,
}

impl Executable {
    fn command_line(&self, args: &[&str]) -> String {
        // 复制到终端执行时，cmd 的元字符（& | ^ ( ) < > %）即使没有空格也会
        // 截断命令或展开变量——用户名里带 & 的路径就是典型。
        let quote = |arg: &str| {
            if arg
                .chars()
                .any(|c| c.is_whitespace() || c == '"' || "&|^()<>%".contains(c))
            {
                format!("\"{}\"", arg.replace('"', "\\\""))
            } else {
                arg.to_string()
            }
        };
        let mut parts = vec![quote(&self.path.to_string_lossy())];
        if let Some(node) = &self.node {
            parts.insert(0, quote(&node.to_string_lossy()));
        }
        parts.extend(args.iter().map(|arg| quote(arg)));
        parts.join(" ")
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = match &self.node {
            Some(node) => {
                let mut command = Command::new(node);
                command.arg(&self.path);
                command
            }
            None => Command::new(&self.path),
        };
        command.args(args);
        no_console(&mut command);
        command
    }
}

fn no_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn key_path() -> Option<PathBuf> {
    home_dir().map(|home| home.join(".omp-update-key.pem"))
}

fn signing_key_path() -> Option<PathBuf> {
    std::env::var_os("OMP_UPDATE_SIGNING_KEY_FILE")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .or_else(|| key_path().filter(|path| path.is_file()))
}

fn key_configured_from(
    inline: Option<&str>,
    file: Option<&Path>,
    default_key: Option<&Path>,
) -> bool {
    inline.is_some_and(|value| !value.trim().is_empty())
        || file.is_some_and(|path| path.is_file())
        || default_key.is_some_and(|path| path.is_file())
}

fn policy_path() -> Option<PathBuf> {
    select_policy_path(std::env::var_os("CC_SAFETY_NET_HOME"), home_dir())
}

fn select_policy_path(home_override: Option<OsString>, home: Option<PathBuf>) -> Option<PathBuf> {
    match home_override {
        Some(home) if !home.is_empty() => Some(PathBuf::from(home).join("policy.json")),
        _ => home.map(|home| home.join(".cc-safety-net").join("policy.json")),
    }
}

fn executable_in_path(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths).find_map(|dir| {
        let path = dir.join(name);
        path.is_file().then_some(path)
    })
}

fn find_executable() -> Option<Executable> {
    if let Some(path) = executable_in_path(if cfg!(windows) {
        "cc-safety-net.exe"
    } else {
        "cc-safety-net"
    }) {
        return Some(Executable { path, node: None });
    }
    let home = home_dir()?;
    let exe = home.join(".omp/plugins/node_modules/.bin/cc-safety-net.exe");
    if exe.is_file() {
        return Some(Executable {
            path: exe,
            node: None,
        });
    }
    let script = home.join(".omp/plugins/node_modules/cc-safety-net/bin/cc-safety-net.js");
    let node = executable_in_path(if cfg!(windows) { "node.exe" } else { "node" })?;
    script.is_file().then_some(Executable {
        path: script,
        node: Some(node),
    })
}

fn run(executable: &Executable, args: &[&str]) -> Result<Output, String> {
    let mut child = executable
        .command(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 CC Safety Net：{error}"))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return child
                    .wait_with_output()
                    .map_err(|error| format!("无法读取 CC Safety Net 输出：{error}"));
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25))
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("CC Safety Net 命令执行超时（15 秒）".to_string());
            }
            Err(error) => return Err(format!("无法等待 CC Safety Net：{error}")),
        }
    }
}

fn command_error(args: &[&str], output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let message = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    format!("CC Safety Net {} 执行失败：{message}", args.join(" "))
}

fn version_from_output(output: &str) -> Option<String> {
    let trimmed = output.trim();
    if trimmed.is_empty() {
        return None;
    }
    let token = trimmed
        .split_whitespace()
        .map(|part| part.trim_start_matches('v'))
        .find(|part| part.chars().next().is_some_and(|c| c.is_ascii_digit()))?;
    Some(token.to_string())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ExplainResult {
    result: Option<String>,
    reason: Option<String>,
    rule_id: Option<String>,
    effective_level: Option<String>,
}

fn parse_explain(output: &str) -> Result<ExplainResult, String> {
    serde_json::from_str(output)
        .map_err(|error| format!("无法解析 CC Safety Net explain 结果：{error}"))
}

fn expand_allow_path(raw: &str, home: Option<&Path>) -> PathBuf {
    match raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        Some(rest) => home.map(PathBuf::from).unwrap_or_default().join(rest),
        _ => PathBuf::from(raw),
    }
}

fn path_key(path: &Path) -> OsString {
    let text = path
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_string();
    #[cfg(windows)]
    {
        text.to_lowercase().into()
    }
    #[cfg(not(windows))]
    {
        text.into()
    }
}

fn exact_allow_path(policy: Option<&Value>, key: &Path) -> bool {
    exact_allow_path_with_home(policy, key, home_dir())
}

fn exact_allow_path_with_home(policy: Option<&Value>, key: &Path, home: Option<PathBuf>) -> bool {
    let paths = policy
        .and_then(|p| p.pointer("/secret_protection/allow_paths"))
        .and_then(Value::as_array);
    paths.is_some_and(|paths| {
        paths.iter().filter_map(Value::as_str).any(|raw| {
            let expanded = expand_allow_path(raw, home.as_deref());
            path_key(&expanded) == path_key(key)
                || (expanded.is_file() && expanded.canonicalize().ok() == key.canonicalize().ok())
        })
    })
}

fn read_policy(path: Option<&Path>) -> Result<Option<Value>, String> {
    let Some(path) = path else {
        return Err("无法确定用户主目录或策略路径".to_string());
    };
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| format!("策略文件 JSON 无效（{}）：{error}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法读取策略文件（{}）：{error}", path.display())),
    }
}

fn probe_script(key: &Path) -> String {
    format!(
        "require('node:fs').readFileSync({})",
        serde_json::to_string(&key.to_string_lossy()).unwrap()
    )
}

#[tauri::command]
pub async fn cc_safety_net_state() -> Result<CcSafetyNetState, String> {
    // 探测会同步起子进程（每条最长 15 秒）：放到阻塞池，别占住 tokio worker。
    tauri::async_runtime::spawn_blocking(state_blocking)
        .await
        .map_err(|error| format!("CC Safety Net 检查失败：{error}"))?
}

fn state_blocking() -> Result<CcSafetyNetState, String> {
    let path = policy_path();
    let inline_configured = std::env::var("OMP_UPDATE_SIGNING_KEY")
        .ok()
        .is_some_and(|value| !value.trim().is_empty());
    let key = signing_key_path();
    let configured = key_configured_from(
        inline_configured.then_some("configured"),
        key.as_deref(),
        None,
    );
    let signing_path = key.clone();
    let policy = match read_policy(path.as_deref()) {
        Ok(policy) => policy,
        Err(error) => {
            let executable = find_executable();
            return Ok(CcSafetyNetState {
                installed: executable.is_some(),
                version: None,
                level: None,
                policy_path: path.map(|p| p.to_string_lossy().into_owned()),
                executable_path: executable
                    .map(|executable| executable.path.to_string_lossy().into_owned()),
                key_configured: configured,
                signing_key_path: signing_path
                    .clone()
                    .map(|path| path.to_string_lossy().into_owned()),
                probe_allowed: false,
                exact_allow_path: false,
                rule_id: None,
                reason: None,
                detail: error,
            });
        }
    };
    if !configured {
        return Ok(CcSafetyNetState {
            installed: find_executable().is_some(),
            version: None,
            level: None,
            policy_path: path.map(|p| p.to_string_lossy().into_owned()),
            executable_path: None,
            key_configured: false,
            signing_key_path: None,
            probe_allowed: false,
            exact_allow_path: false,
            rule_id: None,
            reason: None,
            detail: "未配置更新签名来源。请设置 OMP_UPDATE_SIGNING_KEY、OMP_UPDATE_SIGNING_KEY_FILE，或放置 ~/.omp-update-key.pem。".to_string(),
        });
    }
    let script = key.as_ref().map(|path| probe_script(path));
    let base = CcSafetyNetState {
        installed: false,
        version: None,
        level: None,
        policy_path: path.map(|p| p.to_string_lossy().into_owned()),
        executable_path: None,
        key_configured: true,
        signing_key_path: signing_path.map(|path| path.to_string_lossy().into_owned()),
        probe_allowed: false,
        exact_allow_path: key
            .as_ref()
            .is_some_and(|path| exact_allow_path(policy.as_ref(), path)),
        rule_id: None,
        reason: None,
        detail: String::new(),
    };
    let Some(executable) = find_executable() else {
        return Ok(CcSafetyNetState {
            detail: INSTALL_HINT.to_string(),
            ..base
        });
    };
    let executable_path = executable.path.to_string_lossy().into_owned();
    let version = match run(&executable, &["--version"]) {
        Ok(output) if output.status.success() => {
            version_from_output(&String::from_utf8_lossy(&output.stdout))
                .or_else(|| version_from_output(&String::from_utf8_lossy(&output.stderr)))
        }
        Ok(output) => {
            return Ok(CcSafetyNetState {
                executable_path: Some(executable_path),
                detail: command_error(&["--version"], &output),
                ..base
            })
        }
        Err(error) => {
            return Ok(CcSafetyNetState {
                executable_path: Some(executable_path),
                detail: error,
                ..base
            })
        }
    };
    let script = script.unwrap_or_else(|| "process.stdout.write('inline-key')".to_string());
    let explain = run(&executable, &["explain", "--json", &script]);
    let (level, rule_id, reason, probe_allowed) = match explain {
        Ok(output) if output.status.success() => {
            match parse_explain(&String::from_utf8_lossy(&output.stdout)) {
                Ok(parsed) => (
                    parsed.effective_level,
                    parsed.rule_id,
                    parsed.reason,
                    parsed.result.as_deref() == Some("allowed"),
                ),
                Err(error) => {
                    return Ok(CcSafetyNetState {
                        installed: true,
                        version,
                        executable_path: Some(executable_path),
                        detail: error,
                        ..base
                    })
                }
            }
        }
        Ok(output) => {
            return Ok(CcSafetyNetState {
                installed: true,
                version,
                executable_path: Some(executable_path),
                detail: command_error(&["explain", "--json"], &output),
                ..base
            })
        }
        Err(error) => {
            return Ok(CcSafetyNetState {
                installed: true,
                version,
                executable_path: Some(executable_path),
                detail: error,
                ..base
            })
        }
    };
    let detail = if probe_allowed {
        "探测命令被允许；未读取或执行更新签名私钥内容。".to_string()
    } else {
        "探测命令未被允许。可生成授权提案，经 policy check 校验后由你手动执行 apply。".to_string()
    };
    Ok(CcSafetyNetState {
        installed: true,
        version,
        level,
        executable_path: Some(executable_path),
        probe_allowed,
        rule_id,
        reason,
        detail,
        ..base
    })
}

fn merge_proposal(policy: Option<Value>, allow_path: &str) -> Result<Value, String> {
    let mut root = match policy {
        Some(Value::Object(map)) => Value::Object(map),
        Some(_) => return Err("现有策略必须是 JSON object，未生成提案".to_string()),
        None => serde_json::json!({"version": 1}),
    };
    let object = root
        .as_object_mut()
        .ok_or_else(|| "策略必须是 JSON object".to_string())?;
    let protection = object
        .entry("secret_protection")
        .or_insert_with(|| serde_json::json!({}));
    let protection = protection
        .as_object_mut()
        .ok_or_else(|| "secret_protection 必须是 JSON object".to_string())?;
    let paths = protection
        .entry("allow_paths")
        .or_insert_with(|| serde_json::json!([]));
    let paths = paths
        .as_array_mut()
        .ok_or_else(|| "secret_protection.allow_paths 必须是数组".to_string())?;
    if !paths.iter().any(|value| value == allow_path) {
        paths.push(Value::String(allow_path.to_string()));
    }
    Ok(root)
}

#[tauri::command]
pub async fn cc_safety_net_create_proposal(
    app: tauri::AppHandle,
) -> Result<CcSafetyNetProposal, String> {
    // 写提案 + policy check 都是同步阻塞调用，交给阻塞池。
    tauri::async_runtime::spawn_blocking(move || create_proposal_blocking(&app))
        .await
        .map_err(|error| format!("CC Safety Net 提案失败：{error}"))?
}

fn create_proposal_blocking(app: &tauri::AppHandle) -> Result<CcSafetyNetProposal, String> {
    use tauri::Manager;
    let proposal_path = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?
        .join("cc-safety-net")
        .join("ompdesktop-policy-proposal.json");
    let key =
        signing_key_path().ok_or_else(|| "未配置更新签名文件，无法生成路径授权提案".to_string())?;
    let allow_path = key.to_string_lossy();
    let proposal = merge_proposal(read_policy(policy_path().as_deref())?, &allow_path)?;
    let parent = proposal_path
        .parent()
        .ok_or_else(|| "无法确定提案目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|error| format!("无法创建提案目录：{error}"))?;
    std::fs::write(
        &proposal_path,
        serde_json::to_vec_pretty(&proposal).map_err(|error| format!("无法序列化提案：{error}"))?,
    )
    .map_err(|error| format!("无法写入提案：{error}"))?;
    let executable = find_executable().ok_or_else(|| INSTALL_HINT.to_string())?;
    let path_text = proposal_path.to_string_lossy();
    let apply_command = executable.command_line(&["policy", "apply", &path_text, "--global"]);
    let output = run(&executable, &["policy", "check", "--global", &path_text])?;
    let check_output = if output.status.success() {
        String::from_utf8_lossy(&output.stdout).into_owned()
    } else {
        return Err(command_error(&["policy", "check", "--global"], &output));
    };
    Ok(CcSafetyNetProposal {
        proposal_path: path_text.into_owned(),
        apply_command,
        check_output,
    })
}

#[tauri::command]
pub async fn cc_safety_net_open_gui() -> Result<(), String> {
    let executable = find_executable().ok_or_else(|| INSTALL_HINT.to_string())?;
    let mut command = executable.command(&["gui"]);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x00000008 | 0x08000000); // DETACHED_PROCESS | CREATE_NO_WINDOW
    }
    command
        .spawn()
        .map_err(|error| format!("无法打开 CC Safety Net：{error}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_explain_json() {
        let result = parse_explain(r#"{"result":"allowed","reason":"test","ruleId":"r1","effectiveLevel":"strict","configValid":true}"#).unwrap();
        assert_eq!(result.result.as_deref(), Some("allowed"));
        assert_eq!(result.rule_id.as_deref(), Some("r1"));
        assert_eq!(result.effective_level.as_deref(), Some("strict"));
        assert!(parse_explain("not json").is_err());
    }

    #[test]
    fn extracts_version() {
        assert_eq!(
            version_from_output("cc-safety-net v2.9.2\n").as_deref(),
            Some("2.9.2")
        );
        assert_eq!(version_from_output("2.9.2").as_deref(), Some("2.9.2"));
        assert_eq!(version_from_output(" "), None);
    }

    #[test]
    fn signing_sources_are_checked_without_reading_them() {
        let default_key = PathBuf::from("C:/Users/test/.omp-update-key.pem");
        let existing_file = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(!key_configured_from(None, None, Some(&default_key)));
        assert!(key_configured_from(
            Some("configured"),
            None,
            Some(&default_key)
        ));
        assert!(key_configured_from(
            None,
            Some(&existing_file),
            Some(&default_key)
        ));
    }

    #[test]
    fn command_line_quotes_paths_with_spaces() {
        let executable = Executable {
            path: PathBuf::from("C:/Program Files/cc-safety-net.exe"),
            node: None,
        };
        assert_eq!(
            executable.command_line(&["policy", "apply", "C:/My App/proposal.json", "--global"]),
            "\"C:/Program Files/cc-safety-net.exe\" policy apply \"C:/My App/proposal.json\" --global"
        );
    }

    #[test]
    fn command_line_quotes_cmd_metacharacters() {
        // cmd 会在 & 处把一行截成两条命令；没有空格也必须加引号。
        let executable = Executable {
            path: PathBuf::from("C:/Users/A&B/AppData/Local/csn.exe"),
            node: None,
        };
        assert_eq!(
            executable.command_line(&["policy", "apply"]),
            "\"C:/Users/A&B/AppData/Local/csn.exe\" policy apply"
        );
    }

    #[test]
    fn policy_path_selection() {
        let home = PathBuf::from("C:/Users/test");
        assert_eq!(
            select_policy_path(None, Some(home.clone())),
            Some(home.join(".cc-safety-net/policy.json"))
        );
        assert_eq!(
            select_policy_path(Some("D:/csn".into()), Some(home.clone())),
            Some(PathBuf::from("D:/csn/policy.json"))
        );
        assert_eq!(
            select_policy_path(Some("".into()), Some(home)),
            Some(PathBuf::from("C:/Users/test/.cc-safety-net/policy.json"))
        );
    }

    #[test]
    fn matches_only_exact_key_paths() {
        let key = PathBuf::from("C:/Users/test/.omp-update-key.pem");
        let home = Some(PathBuf::from("C:/Users/test"));
        assert!(exact_allow_path_with_home(
            Some(&json!({"secret_protection":{"allow_paths":["~/.omp-update-key.pem"]}})),
            &key,
            home.clone()
        ));
        assert!(exact_allow_path_with_home(
            Some(
                &json!({"secret_protection":{"allow_paths":["C:/Users/test/.omp-update-key.pem"]}})
            ),
            &key,
            home.clone()
        ));
        assert!(!exact_allow_path_with_home(
            Some(&json!({"secret_protection":{"allow_paths":["C:/Users/test/"]}})),
            &key,
            home.clone()
        ));
        assert!(!exact_allow_path_with_home(
            Some(&json!({"secret_protection":{"allow_paths":["~/other.pem"]}})),
            &key,
            home
        ));
    }

    #[test]
    fn merges_without_losing_settings_or_duplicates() {
        let policy = json!({"version":2,"other":{"keep":true},"secret_protection":{"level":"strict","allow_paths":["~/other.pem","~/.omp-update-key.pem"]}});
        let merged = merge_proposal(Some(policy.clone()), "~/.omp-update-key.pem").unwrap();
        assert_eq!(merged["other"]["keep"], true);
        assert_eq!(merged["secret_protection"]["level"], "strict");
        assert_eq!(
            merged["secret_protection"]["allow_paths"],
            json!(["~/other.pem", "~/.omp-update-key.pem"])
        );
        let merged = merge_proposal(Some(merged), "~/.omp-update-key.pem").unwrap();
        assert_eq!(
            merged["secret_protection"]["allow_paths"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn merges_configured_absolute_path_without_duplicates() {
        let key = "G:/obsidian仓库/argus/2.账号密码/附件/omp-update-signing-key.pem";
        let policy = json!({"version":2,"secret_protection":{"allow_paths":["~/other.pem"]}});
        let merged = merge_proposal(Some(policy), key).unwrap();
        assert_eq!(
            merged["secret_protection"]["allow_paths"],
            json!(["~/other.pem", key])
        );
        assert_eq!(
            merge_proposal(Some(merged), key).unwrap()["secret_protection"]["allow_paths"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn missing_policy_gets_minimal_default() {
        assert_eq!(
            merge_proposal(None, "~/.omp-update-key.pem").unwrap(),
            json!({"version":1,"secret_protection":{"allow_paths":["~/.omp-update-key.pem"]}})
        );
    }

    #[test]
    fn invalid_policy_returns_error() {
        assert!(merge_proposal(Some(json!([])), "~/.omp-update-key.pem").is_err());
        assert!(merge_proposal(
            Some(json!({"secret_protection":false})),
            "~/.omp-update-key.pem"
        )
        .is_err());
    }
}
