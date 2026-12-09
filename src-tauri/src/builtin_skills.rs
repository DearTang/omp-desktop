//! 内置技能安装：把随桌面端分发的技能写进 omp 的用户技能目录。
//!
//! 为什么不用 Tauri resource：技能只有一份 markdown，`include_str!` 编进二进制后
//! 不再依赖安装包资源路径，打包、签名、更新都不用额外配置。
//!
//! 写入策略：目标文件已存在就跳过。用户可能改过正文，覆盖等于静默丢掉用户的
//! 定制；缺失才写同时覆盖「新用户首次启动」与「老用户升级后首次启动」。
//! 改名迁移：旧名技能只在正文与旧内置正文逐字节一致（用户没改过）时删除。
//! shortcut: 内置正文改版后，已装用户不会自动更新；需要时改成按内容哈希比对。

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use crate::capabilities;
use crate::file_storage::atomic_write;

/// 桌面端内置技能统一前缀：设置 → 技能页按它标注「内置」，也是改名迁移的命名约定。
pub(crate) const BUILTIN_PREFIX: &str = "omp_dt_";

struct BuiltinSkill {
    /// 目录名 = omp 里的技能名，必须带 [`BUILTIN_PREFIX`]。
    name: &'static str,
    /// 技能正文：编译期嵌入，不依赖安装包资源。
    body: &'static str,
    /// SKILL.md 之外的附带文件（脚本等），每个文件独立「缺失才写」。
    files: &'static [BuiltinFile],
}

/// 随技能分发的单个文件，`path` 相对技能目录。
struct BuiltinFile {
    path: &'static str,
    body: &'static str,
}

const BUILTIN_SKILLS: &[BuiltinSkill] = &[
    BuiltinSkill {
        name: "omp_dt_git_read_discipline",
        body: include_str!("../resources/skills/omp_dt_git_read_discipline/SKILL.md"),
        files: &[],
    },
    BuiltinSkill {
        name: "omp_dt_dynamic_workflows",
        body: include_str!("../resources/skills/omp_dt_dynamic_workflows/SKILL.md"),
        files: &[],
    },
    BuiltinSkill {
        name: "omp_dt_untrusted_files",
        body: include_str!("../resources/skills/omp_dt_untrusted_files/SKILL.md"),
        files: &[],
    },
    BuiltinSkill {
        name: "omp_dt_agent_s_desktop",
        body: include_str!("../resources/skills/omp_dt_agent_s_desktop/SKILL.md"),
        files: &[
            BuiltinFile {
                path: "scripts/pc.ps1",
                body: include_str!("../resources/skills/omp_dt_agent_s_desktop/scripts/pc.ps1"),
            },
            BuiltinFile {
                path: "scripts/pc",
                body: include_str!("../resources/skills/omp_dt_agent_s_desktop/scripts/pc"),
            },
        ],
    },
];

/// 改名前的旧内置技能。资源文件保留，只用于判定旧目录是否被用户改过。
struct LegacySkill {
    name: &'static str,
    body: &'static str,
}

const LEGACY_SKILLS: &[LegacySkill] = &[LegacySkill {
    name: "git-read-discipline",
    body: include_str!("../resources/skills/git-read-discipline/SKILL.md"),
}];

/// 落盘用的正文：把 checkout 换行归一成 LF。
///
/// Windows 上 core.autocrlf 默认开，`include_str!` 会带 `\r\n`；技能文件的
/// frontmatter 与测试都按 LF 断言，不同机器不该写出不同字节。
fn normalize_lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

static LEGACY_BODIES: LazyLock<Vec<(&'static str, String)>> = LazyLock::new(|| {
    LEGACY_SKILLS
        .iter()
        .map(|skill| (skill.name, normalize_lf(skill.body)))
        .collect()
});

fn builtin_skill(name: &str) -> Option<&'static BuiltinSkill> {
    BUILTIN_SKILLS.iter().find(|skill| skill.name == name)
}

/// 安装结果：日志与单测都要能区分「本次写入」和「已存在跳过」。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EnsureOutcome {
    Created,
    Exists,
}

/// 把单个内置技能写到 `agent_dir/skills/<name>/`：SKILL.md 与附带文件逐项「缺失才写」。
///
/// 已存在的文件一律不动（可能是用户改过的版本）；只有本次写出过至少一个文件时才
/// 返回 [`EnsureOutcome::Created`]，所以老用户升级后补齐新附件也会被记为安装。
pub(crate) fn ensure_skill(agent_dir: &Path, name: &str) -> Result<EnsureOutcome, String> {
    if !name.starts_with(BUILTIN_PREFIX) {
        return Err(format!("内置技能名必须以 {BUILTIN_PREFIX} 开头：{name}"));
    }
    let skill = builtin_skill(name).ok_or_else(|| format!("未知内置技能：{name}"))?;
    let dir = agent_dir.join("skills").join(name);
    let mut wrote = false;
    let path = dir.join("SKILL.md");
    if !path.is_file() {
        fs::create_dir_all(&dir).map_err(|error| format!("创建技能目录失败：{error}"))?;
        atomic_write(&path, normalize_lf(skill.body).as_bytes())?;
        wrote = true;
    }
    for file in skill.files {
        let target = dir.join(file.path);
        if target.is_file() {
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("创建技能附件目录失败：{error}"))?;
        }
        atomic_write(&target, normalize_lf(file.body).as_bytes())?;
        wrote = true;
    }
    Ok(if wrote {
        EnsureOutcome::Created
    } else {
        EnsureOutcome::Exists
    })
}

/// 删除「未被用户修改过」的旧名内置技能。
///
/// 只删与旧内置正文逐字节一致的文件：用户改过的正文一律保留（宁可在技能列表里
/// 多一条旧技能，也不静默丢掉定制）。
fn migrate_legacy(agent_dir: &Path) {
    for (name, body) in LEGACY_BODIES.iter() {
        let dir = agent_dir.join("skills").join(name);
        let path = dir.join("SKILL.md");
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        if normalize_lf(&text) != *body {
            log::info!("旧内置技能 {name} 已被修改，保留");
            continue;
        }
        // 只删可证未改的 SKILL.md：用户在该目录里另外放的 references / 笔记
        // 不在「正文逐字节一致」的判定范围内，整目录 remove_dir_all 会静默丢定制。
        match fs::remove_file(&path) {
            Ok(()) => {
                if let Err(error) = fs::remove_dir(&dir) {
                    log::debug!("旧内置技能目录 {name} 仍有其他文件，保留：{error}");
                }
                log::info!("已迁移旧内置技能 {name}（内容未被修改）");
            }
            Err(error) => log::warn!("删除旧内置技能 {name} 失败：{error}"),
        }
    }
}

/// 启动时调用：定位用户 agent 目录并安装。失败只记日志，不影响启动。
pub(crate) fn initialize() {
    let Some(dir) = capabilities::agent_dir() else {
        log::warn!("无法定位用户主目录：内置技能未安装");
        return;
    };
    for skill in BUILTIN_SKILLS {
        match ensure_skill(&dir, skill.name) {
            Ok(EnsureOutcome::Created) => log::info!("已安装内置技能 {}", skill.name),
            Ok(EnsureOutcome::Exists) => log::debug!("内置技能 {} 已存在，跳过", skill.name),
            Err(error) => log::warn!("安装内置技能 {} 失败：{error}", skill.name),
        }
    }
    migrate_legacy(&dir);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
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

    fn description_of(body: &str) -> String {
        body.lines()
            .find_map(|line| line.strip_prefix("description: "))
            .expect("frontmatter 缺 description")
            .to_string()
    }

    #[test]
    fn creates_every_builtin_skill() {
        let root = unique_agent_dir("create");
        for skill in BUILTIN_SKILLS {
            assert_eq!(
                ensure_skill(&root, skill.name).unwrap(),
                EnsureOutcome::Created
            );
            let text =
                fs::read_to_string(root.join("skills").join(skill.name).join("SKILL.md")).unwrap();
            assert!(
                text.starts_with(&format!("---\nname: {}\n", skill.name)),
                "{} 的 frontmatter 名字与目录名不一致",
                skill.name
            );
        }
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn never_overwrites_existing() {
        let root = unique_agent_dir("exists");
        let name = BUILTIN_SKILLS[1].name;
        let dir = root.join("skills").join(name);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("SKILL.md");
        fs::write(&path, "user edited").unwrap();
        assert_eq!(ensure_skill(&root, name).unwrap(), EnsureOutcome::Exists);
        assert_eq!(fs::read_to_string(&path).unwrap(), "user edited");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rejects_names_without_prefix() {
        let root = unique_agent_dir("prefix");
        assert!(ensure_skill(&root, "git-read-discipline").is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn migrates_only_unmodified_legacy_skill() {
        let root = unique_agent_dir("legacy");
        let legacy = &LEGACY_SKILLS[0];
        let dir = root.join("skills").join(legacy.name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("SKILL.md"), normalize_lf(legacy.body)).unwrap();
        migrate_legacy(&root);
        assert!(!dir.exists(), "内容未修改的旧技能应被删除");

        // 用户改过的正文必须保留
        let edited = root.join("skills").join(legacy.name);
        fs::create_dir_all(&edited).unwrap();
        fs::write(edited.join("SKILL.md"), "user edited").unwrap();
        migrate_legacy(&root);
        assert_eq!(
            fs::read_to_string(edited.join("SKILL.md")).unwrap(),
            "user edited"
        );
        fs::remove_dir_all(&root).ok();
    }

    /// 迁移旧内置技能只删**可证未改**的 SKILL.md：同目录里用户放的附件必须留下。
    /// 修前是 remove_dir_all，会把 references/ 与笔记一起删掉且没有任何提示。
    #[test]
    fn migration_keeps_user_attachments() {
        let root = unique_agent_dir("legacy-attach");
        let legacy = &LEGACY_SKILLS[0];
        let dir = root.join("skills").join(legacy.name);
        fs::create_dir_all(dir.join("references")).unwrap();
        fs::write(dir.join("SKILL.md"), normalize_lf(legacy.body)).unwrap();
        fs::write(dir.join("references").join("notes.md"), "user notes").unwrap();
        migrate_legacy(&root);
        assert!(
            !dir.join("SKILL.md").exists(),
            "未修改的旧 SKILL.md 应被删除"
        );
        assert!(
            dir.join("references").join("notes.md").exists(),
            "用户附件不得随旧技能目录一起删除"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn every_builtin_name_is_prefixed() {
        for skill in BUILTIN_SKILLS {
            assert!(
                skill.name.starts_with(BUILTIN_PREFIX),
                "{} 缺少前缀",
                skill.name
            );
        }
    }

    /// 附带脚本随技能一起落盘，并归一成 LF：Git Bash 包装器带 CRLF 时
    /// shebang 与 exec 行会多出回车。
    #[test]
    fn installs_attached_files() {
        let root = unique_agent_dir("attached");
        let name = "omp_dt_agent_s_desktop";
        assert_eq!(ensure_skill(&root, name).unwrap(), EnsureOutcome::Created);
        let dir = root.join("skills").join(name);
        for file in builtin_skill(name).unwrap().files {
            let text = fs::read_to_string(dir.join(file.path)).unwrap();
            assert!(!text.is_empty(), "{} 为空", file.path);
            assert!(!text.contains("\r\n"), "{} 未归一成 LF", file.path);
        }
        // 所有文件已存在：不重写。
        assert_eq!(ensure_skill(&root, name).unwrap(), EnsureOutcome::Exists);
        fs::remove_dir_all(&root).ok();
    }

    /// 用户改过的附件保留，缺失的附件补写。
    #[test]
    fn attached_files_never_overwritten() {
        let root = unique_agent_dir("attached-exists");
        let name = "omp_dt_agent_s_desktop";
        let dir = root.join("skills").join(name);
        fs::create_dir_all(dir.join("scripts")).unwrap();
        fs::write(dir.join("SKILL.md"), "user edited").unwrap();
        fs::write(dir.join("scripts").join("pc.ps1"), "user edited").unwrap();
        assert_eq!(ensure_skill(&root, name).unwrap(), EnsureOutcome::Created);
        assert_eq!(
            fs::read_to_string(dir.join("scripts").join("pc.ps1")).unwrap(),
            "user edited"
        );
        assert!(
            dir.join("scripts").join("pc").is_file(),
            "缺失的附件应补写"
        );
        fs::remove_dir_all(&root).ok();
    }

    /// omp 会把超过 100 字符的技能描述交给模型压缩，触发条件可能被丢掉：
    /// 描述必须在预览预算内，才能原样进入系统提示的技能列表。
    #[test]
    fn descriptions_fit_prompt_preview() {
        for skill in BUILTIN_SKILLS {
            let body = normalize_lf(skill.body);
            let description = description_of(&body);
            assert!(
                description.chars().count() <= 100,
                "{} 的 description 超 100 字符：{}",
                skill.name,
                description.chars().count()
            );
        }
    }
}
