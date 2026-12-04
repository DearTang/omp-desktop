use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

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

fn main() {
    tauri_build::build();
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=BUILD_ID");
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    println!("cargo:rerun-if-changed=../dist/version.json");

    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR must be set"));
    let frontend_build = read_frontend_build_id();
    let id = build_id(
        env!("CARGO_PKG_VERSION"),
        frontend_build,
        std::env::var("BUILD_ID").ok(),
        std::env::var("GITHUB_SHA").ok(),
    );
    std::fs::write(out_dir.join("omp_build_id"), id)
        .expect("failed to write OMP_BUILD_ID");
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
            build_id("1.2.3", Some("frontend".into()), Some("local".into()), Some("sha".into())),
            "local"
        );
        assert_eq!(
            build_id("1.2.3", Some("frontend".into()), Some(" ".into()), Some("sha".into())),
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
