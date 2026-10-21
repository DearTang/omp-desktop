//! omp 环境信息：版本、配置目录与 config.yml 内容预览。
use std::io::Read as _;
use std::path::PathBuf;

use serde::Serialize;

use crate::omp_bin::spawn_omp;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpInfo {
    pub version: String,
    pub config_dir: String,
    pub config_yml: String,
    pub home: String,
}

fn agent_dir() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(home.join(".omp").join("agent"))
}

fn get_omp_info_impl() -> OmpInfo {
    let version = spawn_omp(&["--version"], None)
        .output()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .unwrap_or_default();

    let dir = agent_dir();
    let config_yml = dir
        .as_ref()
        .map(|dir| dir.join("config.yml"))
        .filter(|path| path.is_file())
        .map(|path| -> String {
            let file = match std::fs::File::open(&path) {
                Ok(file) => file,
                Err(_) => return String::new(),
            };
            let mut buf = Vec::new();
            let _ = file.take(16 * 1024).read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).to_string()
        })
        .unwrap_or_default();

    OmpInfo {
        version,
        config_dir: dir
            .map(|dir| dir.to_string_lossy().to_string())
            .unwrap_or_default(),
        config_yml,
        home: std::env::var(if cfg!(target_os = "windows") {
            "USERPROFILE"
        } else {
            "HOME"
        })
        .unwrap_or_default(),
    }
}

/// 会 spawn omp 进程取版本：异步 + spawn_blocking，避免启动期冻结主线程。
#[tauri::command]
pub async fn get_omp_info() -> OmpInfo {
    tauri::async_runtime::spawn_blocking(get_omp_info_impl)
        .await
        .unwrap_or_else(|_| OmpInfo {
            version: String::new(),
            config_dir: String::new(),
            config_yml: String::new(),
            home: String::new(),
        })
}
