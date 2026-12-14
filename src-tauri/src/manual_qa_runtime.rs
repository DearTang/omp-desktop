//! 当前运行实例的版本元数据：供真机验收脚本核对实际二进制版本。
//!
//! 只写版本、构建标识与进程身份，不写凭据。每次启动原子替换同名文件；
//! 退出时仅在仍是本次实例时删除，避免旧实例误删新实例的元数据。

use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Runtime};

pub(crate) const RUNTIME_ENV_KEY: &str = "OMP_DESKTOP_RUNTIME_FILE";

const RUNTIME_FILE: &str = "com.argustang.ompdesktop.json";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    schema_version: u8,
    version: String,
    cargo_version: &'static str,
    product_name: String,
    identifier: String,
    build_id: &'static str,
    pid: u32,
    executable: PathBuf,
    started_at: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfoWire {
    schema_version: u8,
    pid: u32,
}

fn runtime_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("取应用本地数据目录失败：{error}"))?
        .join("runtimes");
    fs::create_dir_all(&dir).map_err(|error| format!("创建运行时目录失败：{error}"))?;
    Ok(dir.join(RUNTIME_FILE))
}

pub fn file_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    runtime_path(app)
}

pub fn initialize<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let path = runtime_path(app)?;
    let executable = std::env::current_exe().map_err(|error| format!("取程序路径失败：{error}"))?;
    let started_at = chrono::Utc::now().to_rfc3339();
    let info = RuntimeInfo {
        schema_version: 1,
        version: app.package_info().version.to_string(),
        cargo_version: crate::logging::app_version(),
        product_name: app.config().product_name.clone().unwrap_or_default(),
        identifier: app.config().identifier.clone(),
        build_id: crate::logging::app_build_id(),
        pid: std::process::id(),
        executable,
        started_at,
    };
    let bytes = serde_json::to_vec_pretty(&info).map_err(|error| format!("序列化运行时信息失败：{error}"))?;
    crate::file_storage::atomic_write(&path, &bytes)
}

pub fn remove<R: Runtime>(app: &AppHandle<R>) {
    let Ok(path) = runtime_path(app) else { return };
    let Ok(text) = fs::read_to_string(&path) else { return };
    let Ok(info) = serde_json::from_str::<RuntimeInfoWire>(&text) else { return };
    if info.schema_version == 1 && info.pid == std::process::id() {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::RuntimeInfoWire;
    use super::{PathBuf, RuntimeInfo};

    #[test]
    fn 运行时文件只解析清理所需身份() {
        let wire: RuntimeInfoWire = serde_json::from_str(
            r#"{"schemaVersion":1,"pid":123,"version":"2.9.0-test","cargoVersion":"2.9.0","buildId":"x"}"#,
        )
        .unwrap();
        assert_eq!(wire.schema_version, 1);
        assert_eq!(wire.pid, 123);
        assert!(serde_json::from_str::<RuntimeInfoWire>(r#"{"schemaVersion":1}"#).is_err());
    }
    #[test]
    fn 运行时文件保留展示版本与编译版本() {
        let info = RuntimeInfo {
            schema_version: 1,
            version: "2.9.1-test".into(),
            cargo_version: "2.9.1",
            product_name: "OMP Desktop Test".into(),
            identifier: "com.argustang.ompdesktop.test".into(),
            build_id: "build-x",
            pid: 123,
            executable: PathBuf::from("ompdesktop-test.exe"),
            started_at: "2026-12-14T08:30:20Z".into(),
        };
        let value = serde_json::to_value(info).unwrap();
        assert_eq!(value["version"], "2.9.1-test");
        assert_eq!(value["cargoVersion"], "2.9.1");
        assert_eq!(value["productName"], "OMP Desktop Test");
        assert_eq!(value["identifier"], "com.argustang.ompdesktop.test");
        assert!(value.get("apiKey").is_none());
    }
}
