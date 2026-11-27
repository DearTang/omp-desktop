//! 内置技能安装：把随桌面端分发的技能写进 omp 的用户技能目录。
//!
//! 为什么不用 Tauri resource：技能只有一份 markdown，`include_str!` 编进二进制后
//! 不再依赖安装包资源路径，打包、签名、更新都不用额外配置。
//!
//! 写入策略：目标文件已存在就跳过。用户可能改过正文，覆盖等于静默丢掉用户的
//! 定制；缺失才写同时覆盖「新用户首次启动」与「老用户升级后首次启动」。
//! shortcut: 内置正文改版后，已装用户不会自动更新；需要时改成按内容哈希比对。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use crate::capabilities;
use crate::file_storage::atomic_write;

/// 技能目录名（也是 omp 里的技能名）。避开已有的 `git-workflow`：
/// omp 同名技能不合并，只有最高优先级的副本生效，其余会被静默遮蔽。
const SKILL_NAME: &str = "git-read-discipline";

/// 技能正文：编译期嵌入，不依赖安装包资源。
const SKILL_BODY: &str = include_str!("../resources/skills/git-read-discipline/SKILL.md");

/// 落盘用的正文：把 checkout 换行归一成 LF。
///
/// Windows 上 core.autocrlf 默认开，`include_str!` 会带 `\r\n`；技能文件的
/// frontmatter 与测试都按 LF 断言，不同机器不该写出不同字节。
static SKILL_BODY_LF: LazyLock<String> = LazyLock::new(|| SKILL_BODY.replace("\r\n", "\n"));

fn skill_body() -> &'static str {
    &SKILL_BODY_LF
}

/// 安装结果：日志与单测都要能区分「本次写入」和「已存在跳过」。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EnsureOutcome {
    Created,
    Exists,
}

/// 把内置技能写到 `agent_dir/skills/<name>/SKILL.md`。
///
/// 只做「缺失才写」：已存在一律不动（可能是用户改过的版本）。
pub(crate) fn ensure_skill(agent_dir: &Path) -> Result<EnsureOutcome, String> {
    let dir = agent_dir.join("skills").join(SKILL_NAME);
    let path = dir.join("SKILL.md");
    if path.is_file() {
        return Ok(EnsureOutcome::Exists);
    }
    fs::create_dir_all(&dir).map_err(|error| format!("创建技能目录失败：{error}"))?;
    atomic_write(&path, skill_body().as_bytes())?;
    Ok(EnsureOutcome::Created)
}

/// 启动时调用：定位用户 agent 目录并安装。失败只记日志，不影响启动。
pub(crate) fn initialize() {
    let Some(dir) = capabilities::agent_dir() else {
        log::warn!("无法定位用户主目录：内置技能 {SKILL_NAME} 未安装");
        return;
    };
    match ensure_skill(&dir) {
        Ok(EnsureOutcome::Created) => log::info!("已安装内置技能 {SKILL_NAME}"),
        Ok(EnsureOutcome::Exists) => log::debug!("内置技能 {SKILL_NAME} 已存在，跳过"),
        Err(error) => log::warn!("安装内置技能 {SKILL_NAME} 失败：{error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 建一个临时 agent 目录（名字带 pid + 计数，跨测试不撞）。
    fn unique_agent_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "omp-builtin-skill-{}-{tag}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn creates_missing_skill() {
        let root = unique_agent_dir("create");
        assert_eq!(ensure_skill(&root).unwrap(), EnsureOutcome::Created);
        let text = fs::read_to_string(root.join("skills").join(SKILL_NAME).join("SKILL.md")).unwrap();
        assert!(text.starts_with("---\nname: git-read-discipline\n"));
        assert!(text.contains("--porcelain=v2"));
        assert!(text.contains("--no-index"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn never_overwrites_existing() {
        let root = unique_agent_dir("exists");
        let dir = root.join("skills").join(SKILL_NAME);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("SKILL.md");
        fs::write(&path, "user edited").unwrap();
        assert_eq!(ensure_skill(&root).unwrap(), EnsureOutcome::Exists);
        assert_eq!(fs::read_to_string(&path).unwrap(), "user edited");
        fs::remove_dir_all(&root).ok();
    }

    /// omp 会把超过 100 字符的技能描述交给模型压缩，触发条件可能被丢掉：
    /// 描述必须在预览预算内，才能原样进入系统提示的技能列表。
    #[test]
    fn description_fits_prompt_preview() {
        let description = skill_body()
            .lines()
            .find_map(|line| line.strip_prefix("description: "))
            .expect("frontmatter 缺 description");
        assert!(
            description.chars().count() <= 100,
            "description 超 100 字符：{}",
            description.chars().count()
        );
    }
}
