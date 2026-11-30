// 路径护栏扩展的落盘与寻址。
//
// 护栏逻辑必须跑在 omp 进程内（只有那里有 `tool_call` 拦截能力），但**不往用户的
// ~/.omp 目录写任何东西**：脚本以 `include_str!` 内嵌进二进制，应用启动时写到自己的
// app_data 下，spawn 时用 `--extension=<绝对路径>` 挂进去。
//
// 复用 `skill_security.rs` 内嵌扫描规则的现成写法（include_str! + atomic_write）。
use std::fs;
use std::path::PathBuf;
use std::sync::LazyLock;

use tauri::Manager;

use crate::file_storage::atomic_write;

/// 扩展脚本源码：与前端护栏测试共用同一份，纯逻辑导出便于单测。
const EXTENSION_SOURCE: &str = include_str!("ompdesktop_path_guard.js");

/// 落盘用的源码：把 checkout 换行归一成 LF。
///
/// `include_str!` 的字节取决于检出配置：Windows 上 core.autocrlf 默认开，
/// 仓库没有 .gitattributes，同一份源码在不同机器上会是 CRLF。写盘内容与
/// 「内容一致就跳过」的比较都必须用归一化后的文本，否则每次启动都重写，
/// 且扩展脚本的字节序列随机器漂移。
static EXTENSION_SOURCE_LF: LazyLock<String> =
    LazyLock::new(|| EXTENSION_SOURCE.replace("\r\n", "\n"));

fn extension_source() -> &'static str {
    &EXTENSION_SOURCE_LF
}

/// 扩展读取的允许列表环境变量（JSON 字符串数组）
pub const GUARD_ENV_KEY: &str = "OMP_DESKTOP_GUARD_PATHS";

/// 扩展读取的界面语言环境变量（`zh-CN` / `en`）。
///
/// 护栏弹窗与拦给模型的话按它单选一种语言输出；缺失或空串时扩展按中文。
pub const GUARD_LOCALE_ENV_KEY: &str = "OMP_DESKTOP_GUARD_LOCALE";

/// 扩展脚本在 app_data 下的相对位置
fn extension_file() -> &'static str {
    "omp/path-guardrail.js"
}

/// app_data/omp/path-guardrail.js 的绝对路径
pub fn extension_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?;
    Ok(dir.join(extension_file()))
}

/// 把内嵌的扩展脚本写到 app_data 下，返回绝对路径。
///
/// 每次启动都重写：脚本随应用升级变，重写保证磁盘上不会是旧版本——omp 每次会话
/// 启动都会重新 import（带 ?mtime 去缓存），所以内容一改就生效，不必重启 omp。
pub fn ensure_extension(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let path = extension_path(app)?;
    let dir = path
        .parent()
        .ok_or("扩展脚本路径缺少父目录")?
        .to_path_buf();
    fs::create_dir_all(&dir).map_err(|err| format!("创建扩展脚本目录失败：{err}"))?;
    // 内容一致就不写，省掉每次启动的一次写盘
    if fs::read_to_string(&path).map(|old| old == extension_source()).unwrap_or(false) {
        return Ok(path);
    }
    atomic_write(&path, extension_source().as_bytes())
        .map_err(|err| format!("写入路径护栏扩展失败：{err}"))?;
    Ok(path)
}

/// 应用启动时预置扩展脚本。失败只记日志不阻断启动：没有护栏时功能退化而已，
/// 不该因为写不进 app_data 就让整个应用起不来。
pub fn initialize(app: &tauri::AppHandle) {
    match ensure_extension(app) {
        Ok(path) => log::info!("路径护栏扩展已就位：{}", path.display()),
        Err(error) => log::warn!("路径护栏扩展落盘失败（护栏功能不可用）：{error}"),
    }
}

/// 护栏入参归一：空串 / 空白 / 空数组 → None（不挂扩展、不设 env）；否则原样返回 JSON。
///
/// 没有护栏时必须走 None：那决定既不追加 argv 也不注 env，扩展不会凭空生效。
pub fn normalize_guard_paths(raw: Option<&str>) -> Option<&str> {
    let value = raw.map(str::trim)?;
    if value.is_empty() {
        return None;
    }
    // 空数组 = 没有可执行范围 = 等同于没配。解析不了就原样传，扩展侧还会再判一次并拒绝注册。
    match serde_json::from_str::<Vec<String>>(value) {
        Ok(list) if list.is_empty() => None,
        _ => Some(value),
    }
}

/// 挂载扩展的 argv token。
///
/// **必须是 `--extension=<路径>` 的单 token 形式**：`start_agent_process` 里消费
/// `cli_flags` 的那段逻辑每个数组元素只产生一个 argv，且不以 `--` 开头的会被
/// *静默丢弃*——写成 `["--extension", path]` 会只剩一个光秃秃的 `--extension`，
/// omp 侧随即报错，而且错误信息与真正的原因隔着十万八千里。
pub fn extension_flag(path: &std::path::Path) -> String {
    format!("--extension={}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 内嵌脚本是合法的扩展入口() {
        assert!(extension_source().contains("export default function pathGuardExtension"));
        assert!(extension_source().contains("OMP_DESKTOP_GUARD_PATHS"));
        assert!(extension_source().contains("OMP_DESKTOP_GUARD_LOCALE"));
        // CRLF 的检出不该漏进写盘内容（见 extension_source 的注释）
        assert!(!extension_source().contains("\r\n"));
    }

    #[test]
    fn 护栏入参空值一律不挂扩展() {
        assert_eq!(normalize_guard_paths(None), None);
        assert_eq!(normalize_guard_paths(Some("")), None);
        assert_eq!(normalize_guard_paths(Some("   ")), None);
        assert_eq!(normalize_guard_paths(Some("[]")), None);
        assert_eq!(normalize_guard_paths(Some("[ ]")), None);
    }

    #[test]
    fn 护栏入参非空原样透传() {
        assert_eq!(
            normalize_guard_paths(Some(" [\"packages/a/**\"] ")),
            Some("[\"packages/a/**\"]")
        );
    }

    #[test]
    fn 扩展flag是单token等号形式() {
        let flag = extension_flag(std::path::Path::new(r"C:\app data\omp\path-guardrail.js"));
        // 单 token：不含空格分隔的第二个片段
        assert_eq!(flag, r"--extension=C:\app data\omp\path-guardrail.js");
        assert!(flag.starts_with("--extension="));
    }
}
