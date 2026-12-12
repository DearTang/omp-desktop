use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

// 遥测配置解析与 lib 测试共用同一份源码：cargo 默认不运行 build.rs 的单元测试。
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/build_env.rs"));

fn build_id(
    version: &str,
    frontend_build: Option<String>,
    build_id: Option<String>,
    github_sha: Option<String>,
) -> String {
    [build_id, github_sha, frontend_build]
        .into_iter()
        .flatten()
        .map(|value| value.trim().to_string())
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| {
            let unix_seconds = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            format!("{version}-{unix_seconds}")
        })
}

fn generate_managed_workflow_assets() {
    let root =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/plugins/pi-dynamic-workflows");
    println!("cargo:rerun-if-changed={}", root.display());
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR must be set"));
    let mut files = Vec::new();
    collect_files(&root, &root, &mut files);
    files.sort();
    if files.is_empty() {
        panic!(
            "managed workflow plugin resources are empty: {}",
            root.display()
        );
    }
    let mut source = String::from(
        "struct ManagedAsset { path: &'static str, content: &'static [u8] }\n\
         static MANAGED_WORKFLOW_PLUGIN_ASSETS: &[ManagedAsset] = &[\n",
    );
    for file in files {
        let relative = file
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let bytes = std::fs::read(&file).unwrap_or_else(|error| {
            panic!(
                "failed to read managed workflow asset {}: {error}",
                file.display()
            )
        });
        println!("cargo:rerun-if-changed={}", file.display());
        source.push_str(&format!(
            "    ManagedAsset {{ path: {relative:?}, content: &{:?} }},\n",
            bytes
        ));
    }
    source.push_str("];\n");
    std::fs::write(out_dir.join("managed_workflow_plugin_assets.rs"), source)
        .expect("failed to write embedded managed workflow assets");
}

fn collect_files(root: &Path, dir: &Path, files: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap_or_else(|error| {
        panic!(
            "failed to read managed workflow resource directory {}: {error}",
            dir.display()
        )
    }) {
        let path = entry
            .expect("failed to read managed workflow resource entry")
            .path();
        if path
            .file_name()
            .is_some_and(|name| name == ".bin" || name == ".package-lock.json")
        {
            continue;
        }
        let metadata =
            std::fs::symlink_metadata(&path).expect("failed to inspect managed workflow asset");
        if metadata.file_type().is_symlink() {
            panic!(
                "managed workflow resources must not contain symlinks: {}",
                path.display()
            );
        }
        if metadata.is_dir() {
            collect_files(root, &path, files);
        } else if metadata.is_file() {
            let relative = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if relative == "package-lock.json" || relative.ends_with(".map") {
                continue;
            }
            files.push(path);
        }
    }
}

fn main() {
    tauri_build::build();
    generate_managed_workflow_assets();
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=BUILD_ID");
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    for key in TELEMETRY_KEYS {
        println!("cargo:rerun-if-env-changed={key}");
    }
    println!("cargo:rerun-if-changed=../dist/version.json");

    let local_file = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(TELEMETRY_LOCAL_FILE);
    // 无论文件初始是否存在都注册监控：之后新建本地文件才能触发重跑 build.rs。
    println!("cargo:rerun-if-changed={}", local_file.display());
    let local = match std::fs::read_to_string(&local_file) {
        Ok(text) => parse_env_file(&text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => panic!("failed to read {}: {error}", local_file.display()),
    };
    let settings = telemetry_settings(&local);
    let ca_path = settings
        .iter()
        .find(|(key, _)| *key == "OMP_TELEMETRY_CA_PATH")
        .map(|(_, value)| PathBuf::from(value));
    if let Some(path) = &ca_path {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    for (key, value) in &settings {
        println!("cargo:rustc-env={key}={value}");
    }

    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR must be set"));
    let ca_pem = match ca_path {
        Some(path) => std::fs::read(&path).unwrap_or_else(|error| {
            panic!(
                "failed to read OMP_TELEMETRY_CA_PATH {}: {error}",
                path.display()
            )
        }),
        None => Vec::new(),
    };
    std::fs::write(out_dir.join("omp_telemetry_ca.pem"), ca_pem)
        .expect("failed to write embedded telemetry CA");
    let frontend_build = read_frontend_build_id();
    let id = build_id(
        env!("CARGO_PKG_VERSION"),
        frontend_build,
        std::env::var("BUILD_ID").ok(),
        std::env::var("GITHUB_SHA").ok(),
    );
    std::fs::write(out_dir.join("omp_build_id"), id).expect("failed to write OMP_BUILD_ID");
}

fn read_frontend_build_id() -> Option<String> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/version.json");
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    value
        .get("buildId")
        .and_then(|value| value.as_str())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::build_id;

    #[test]
    fn build_id_prefers_env_then_frontend_metadata() {
        assert_eq!(
            build_id(
                "1.2.3",
                Some("frontend".into()),
                Some("local".into()),
                Some("sha".into())
            ),
            "local"
        );
        assert_eq!(
            build_id(
                "1.2.3",
                Some("frontend".into()),
                Some(" ".into()),
                Some("sha".into())
            ),
            "sha"
        );
        assert_eq!(
            build_id("1.2.3", Some("frontend".into()), None, None),
            "frontend"
        );
    }

    #[test]
    fn fallback_build_id_is_version_and_unix_seconds() {
        let id = build_id("1.2.3", None, None, None);
        let seconds = id.strip_prefix("1.2.3-").expect("fallback prefix");
        assert!(seconds.parse::<u64>().is_ok(), "{id}");
    }
}
