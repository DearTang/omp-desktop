// 项目文件模糊搜索：输入框 `@` 引用的数据源。
//
// omp RPC 直接解析 prompt 文本里的 `@path`（RPC 文档：「RPC 会拒绝 @file 命令行
// 参数——请把文件引用直接放在 prompt 中发送」），所以桌面端只需把相对路径插进
// 输入框文本。行为对齐 opencode / Claude Code 的 @ 补全：
// - 子串或字符子序列模糊匹配（fuzzysort 同语义：`cbar` 能命中 ComposerBar.vue）；
// - 文件与文件夹都列出（omp 的 @ 与 Claude Code 一样支持目录引用）；
// - 子串命中排在子序列前，同档位命中越靠前、路径越短越排前。

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchHit {
    /// 相对项目根的路径，统一 `/` 分隔（与 omp @ 语法、展示一致）
    pub path: String,
    pub is_dir: bool,
}

/// 跳过的目录名：依赖 / 构建产物 / 版本库占项目条目 90%+，且永远不会是 @ 的目标。
/// 不解析 .gitignore（避免引依赖）：这些名字覆盖绝大多数项目的重目录。
const SKIPPED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "dist-mobile",
    "build",
    "out",
    "coverage",
    ".cache",
    ".pnpm-store",
    ".next",
    ".turbo",
    ".svelte-kit",
    "__pycache__",
    ".venv",
    "venv",
];

/// 遍历上限：超大项目截断（丢尾部、不报错），搜索永远不会卡死
const MAX_DEPTH: usize = 16;
const MAX_ENTRIES: usize = 80_000;
/// 返回上限：菜单一次最多展示这些
const MAX_HITS: usize = 50;

/// 单个查询在路径里的匹配结果：档位（0=子串 1=子序列）+ 首次命中位置（字节偏移，
/// 排序只需单调性）。不命中返回 None。比较 tuple 即得排序：子串先于子序列、
/// 靠前先于靠后。
///
/// query 要求**已小写**（search_impl 里一次转换，避免每条路径重复折叠）；
/// 路径逐条 `to_lowercase` 是匹配 Unicode 大小写所必需的最小分配。
fn match_query(query_lower: &str, path: &str) -> Option<(u8, usize)> {
    if query_lower.is_empty() {
        return None;
    }
    let hay = path.to_lowercase();
    // 子串：str::find 走标准库的子串搜索器（memchr/SIMD），比手写 windows 扫描快数倍
    if let Some(start) = hay.find(query_lower) {
        return Some((0, start));
    }
    // 子序列：贪心扫描，全部查询字符按序出现才算命中
    let mut next = query_lower.chars();
    let mut expect = next.next();
    let mut first = usize::MAX;
    for (i, c) in hay.char_indices() {
        if let Some(q) = expect {
            if c == q {
                if first == usize::MAX {
                    first = i;
                }
                expect = next.next();
            }
        }
    }
    (expect.is_none()).then_some((1, first))
}

/// 项目根校验：必须是非空绝对路径且为已存在目录（与 context_files::project_root 同口径：
/// 前端参数不可信，相对路径会静默落到进程工作目录）。
fn project_root(cwd: &str) -> Result<PathBuf, String> {
    let root = Path::new(cwd);
    if root.is_absolute() && root.is_dir() {
        Ok(root.to_path_buf())
    } else {
        Err(format!("工作区不存在：{cwd}"))
    }
}

fn search_impl(cwd: &str, query: &str) -> Result<Vec<FileSearchHit>, String> {
    let root = project_root(cwd)?;
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let query = query.trim().to_lowercase();

    // 栈式遍历：目录展开、文件直收（symlink 目录的 file_type().is_dir() 为 false，
    // 不会被展开，天然防循环）
    let mut hits: Vec<((u8, usize), FileSearchHit)> = Vec::new();
    let mut stack: Vec<(PathBuf, String)> = vec![(root.clone(), String::new())];
    let mut budget = MAX_ENTRIES;
    while let Some((dir, prefix)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue; // 无权限 / 已被删：跳过该目录
        };
        for entry in entries {
            if budget == 0 {
                break;
            }
            budget -= 1;
            let Ok(entry) = entry else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            // entry.file_type() 不 follow 符号链接
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let is_dir = file_type.is_dir();
            // 重目录整体丢弃：既不进结果也不展开（omp 工作区发现默认遵守 .gitignore）
            if is_dir
                && SKIPPED_DIRS
                    .iter()
                    .any(|skipped| skipped.eq_ignore_ascii_case(&name))
            {
                continue;
            }
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if let Some(rank) = match_query(&query, &rel) {
                hits.push((
                    rank,
                    FileSearchHit {
                        path: rel.clone(),
                        is_dir,
                    },
                ));
            }
            if is_dir && prefix.matches('/').count() + 1 < MAX_DEPTH {
                stack.push((entry.path(), rel));
            }
        }
    }

    hits.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then(a.1.path.len().cmp(&b.1.path.len()))
            .then(a.1.path.cmp(&b.1.path))
    });
    Ok(hits
        .into_iter()
        .take(MAX_HITS)
        .map(|(_, hit)| hit)
        .collect())
}

/// 目录树子项上限：超大目录截断（丢尾部、不报错），树永远不会卡死。
/// 比 search 的 MAX_HITS 大得多——这里是「列一层」，用户要能看见真实规模。
const MAX_DIR_ENTRIES: usize = 2000;

/// 文件预览体积上限（2 MB）。
/// 与 image_files 的 16 MB 不同：那个是 base64 后进模型上下文，这里是直接
/// 全文回传前端渲染，2 MB 的 HTML/文本已远超任何可读范围，再大只会把
/// webview 的内存与 DOM 节点数打爆。
const MAX_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;

/// 编辑回写的体积上限（与预览同一口径：读到多少才可能改多少）
const MAX_WRITE_BYTES: usize = MAX_PREVIEW_BYTES as usize;

/// 截断文件的二进制判定补看窗口（文件末尾这么多字节）。
/// NUL 落在 2 MB 之后时，只嗅前缀会把这个二进制文件当文本渲染。
const BINARY_TAIL_BYTES: u64 = 256 * 1024;

/// 单个目录的直接子项。
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryHit {
    pub name: String,
    /// 相对项目根的路径，统一 `/` 分隔
    pub path: String,
    pub is_dir: bool,
}

/// 文件预览内容。
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    /// 相对项目根的路径
    pub path: String,
    pub content: String,
    /// UTF-8 字节数
    pub bytes: u64,
    pub lines: u64,
    /// 超过 MAX_PREVIEW_BYTES 被截断（content 不完整）
    pub truncated: bool,
    /// 含 NUL 的二进制文件：没有可读文本，前端据此走空态而不是渲染垃圾
    pub is_binary: bool,
    /// 原文是合法 UTF-8。非 UTF-8（GBK 等）经 lossy 解出的 U+FFFD 写回去会
    /// 永久损坏文件，前端据此关闭编辑入口。
    pub utf8_valid: bool,
    /// 读取时的内容 SHA-256（小写十六进制）。本机编辑保存时回传，
    /// Rust 在原子写之前比对，挡住「打开后被外部修改」的覆盖。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// 相对路径 → 项目内绝对路径。
///
/// 与 `project_root` 同口径的信任边界：入参由远程端构造（`read_project_file`
/// 是只读档命令，远程调用方可控 path），必须规范化后断言仍在项目根内。
///
/// 三类越界都要挡：
/// - `..` 段——join 前剔掉，`root/../etc/passwd` 若直接 join 再 canonicalize，
///   落点就在项目外了；
/// - **带盘符的段**（`C:`）——Windows 上 `PathBuf::push` 遇到带前缀的段会
///   **替换整个路径**（`root/C:/Windows` → `C:Windows`），这是真正会漏到
///   项目外的形态，只挡 `..` 不够；
/// - 绝对路径——首段以 `/` 或盘符开头时同样替换 root。
///
/// 挡法统一：不逐段 push，而是把每段当**纯名字**处理——含 `:` 或以 `/`
/// 开头的段一律拒绝（合法的 Windows 文件名本来就不含 `:`，且那是 ADS
/// 语法的载体）。
fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim().replace('\\', "/");
    let mut buf = PathBuf::from(root);
    for segment in rel.split('/') {
        match segment {
            "" | "." => {}
            ".." => return Err(format!("路径不允许越出项目根目录：{rel}")),
            other => {
                // 盘符 / ADS：push 会替换 root，整条路径逃出去。
                // 段里不会再有前导 `/`（split 已按它切开），绝对路径形态
                // （`/etc/passwd`）的首段是空串，被上面的 `""` 分支忽略，
                // 落成「根内的 etc/passwd」——不逃逸，但也不再是调用方要的路径。
                if other.contains(':') {
                    return Err(format!("路径不允许包含盘符或冒号：{rel}"));
                }
                buf.push(other)
            }
        }
    }
    Ok(buf)
}

/// 目录相对根的展示路径（统一 `/` 分隔）。根自身为空串。
///
/// `strip_prefix` 失败（路径不在根内）**报错**而不是返回空串：空串会被
/// 上层当成「项目根」，一个越界路径于是伪装成合法的根相对路径。
fn rel_of(root: &Path, dir: &Path) -> Result<String, String> {
    dir.strip_prefix(root)
        .map(|rest| rest.to_string_lossy().replace('\\', "/"))
        .map_err(|_| format!("路径不在项目根目录内：{}", dir.display()))
}

/// 真实路径校验：目标经符号链接解析后必须仍在项目根内。
///
/// 字面校验（`resolve_inside` 挡 `..` 与盘符）挡不住**中间路径段是符号链接**：
/// 项目内一个指向项目外的链接目录，`链接目录/secret.txt` 的末段是普通文件，
/// `symlink_metadata` 看它不是链接——但落点在项目外。逐段判符号链接也挡不住
/// （链接可以套链接）。
///
/// 唯一完整的判据是 canonicalize：它解析路径里**全部**符号链接，得到的
/// 是真实落点。两边都 canonicalize 再比较（Windows 上 canonicalize 返回
/// `\\?\` 前缀，只 canonicalize 一边会永远比不上）。
///
/// 目标不存在时 canonicalize 失败——那正是「读不到」的情形，直接报错。
fn ensure_inside_real_root(root: &Path, target: &Path) -> Result<(), String> {
    let real_root = root
        .canonicalize()
        .map_err(|err| format!("项目根目录不可访问：{err}"))?;
    let real_target = target
        .canonicalize()
        .map_err(|err| format!("路径不可访问：{}（{err}）", target.display()))?;
    if !real_target.starts_with(&real_root) {
        return Err(format!("路径指向项目根目录之外：{}", target.display()));
    }
    Ok(())
}

/// 列一层目录：目录在前、随后文件，各自按名称排序（大小写不敏感）。
///
/// 懒加载文件树的数据源：前端只在展开一个目录时才问它的子项，避免整仓遍历。
/// 重目录整体丢弃（同 search 的 SKIPPED_DIRS 口径），符号链接目录不展开
/// （file_type 不 follow，天然防循环）。
use crate::command_error::CommandError;

fn list_dir_impl(cwd: &str, dir: String) -> Result<Vec<DirEntryHit>, String> {
    let root = project_root(cwd)?;
    let target = resolve_inside(&root, &dir)?;
    if !target.is_dir() {
        return Err(format!("目录不存在或不可访问：{dir}"));
    }
    // 符号链接的落点校验：canonicalize 解析**整条路径**里的全部链接，
    // 落点必须仍在项目根内。
    //
    // 这道判据替代了「拒绝所有链接」的粗做法：
    // - 末段是链接 → canonicalize 跟到目标，越界即拒；
    // - 中间段是链接（链接目录/子文件）→ 同样解析出来，越界即拒；
    // - 指向**项目内**的链接照常可展开（用户项目里的链接目录是正常内容，
    //   一刀切拒绝是误伤）。
    ensure_inside_real_root(&root, &target)?;
    let prefix = rel_of(&root, &target)?;

    let mut dirs: Vec<DirEntryHit> = Vec::new();
    let mut files: Vec<DirEntryHit> = Vec::new();
    let Ok(entries) = fs::read_dir(&target) else {
        return Ok(Vec::new()); // 无权限：空列表而非报错，树照常展开
    };
    for entry in entries.take(MAX_DIR_ENTRIES) {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let is_dir = file_type.is_dir();
        if is_dir
            && SKIPPED_DIRS
                .iter()
                .any(|skipped| skipped.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        let path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let hit = DirEntryHit { name, path, is_dir };
        if is_dir {
            dirs.push(hit);
        } else {
            files.push(hit);
        }
    }
    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    dirs.extend(files);
    Ok(dirs)
}

/// 读一个项目内文件为预览文本。
///
/// 体积上限在读**之前**就用 `metadata` 判掉：只读前 MAX_PREVIEW_BYTES 字节
/// （`Read::take`），一个 500 MB 的日志文件不会整个进内存。二进制判定同样
/// 在这段前缀里做（NUL 嗅探，不逐字节扫描全文件，也无需引 infer 之类）。
fn read_file_impl(cwd: &str, path: String) -> Result<FilePreview, String> {
    use std::io::{Read, Seek, SeekFrom};

    let root = project_root(cwd)?;
    let target = resolve_inside(&root, &path)?;
    let meta = fs::metadata(&target).map_err(|err| format!("读取文件属性失败：{err}"))?;
    if meta.is_dir() {
        return Err(format!("这是目录，不是文件：{path}"));
    }
    // 符号链接的落点校验：canonicalize 解析**整条路径**里的全部链接，
    // 落点必须仍在项目根内（末段是链接、中间段是链接都覆盖到）。
    // 指向项目内的链接照常可读——用户项目里的链接是正常内容。
    ensure_inside_real_root(&root, &target)?;
    let rel = rel_of(&root, &target)?;
    let truncated = meta.len() > MAX_PREVIEW_BYTES;
    let mut file = fs::File::open(&target).map_err(|err| format!("读取文件失败：{err}"))?;
    // 只读上限字节：truncated 时内容本就不完整，读全量纯属浪费
    let mut bytes = Vec::new();
    file.by_ref()
        .take(MAX_PREVIEW_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|err| format!("读取文件失败：{err}"))?;
    // 二进制判定：NUL 嗅探。只看已读的前缀（不逐字节扫全文件），
    // 但**截断时要多看一眼尾部**——NUL 若落在 2 MB 之后，只嗅前缀会把这个
    // 二进制文件当文本渲染（from_utf8_lossy 把非法字节换成 U+FFFD，界面是乱码）。
    // 尾部取一个小窗口（256 KB）：够抓住「尾部有 NUL」这类形态，
    // 又不会把大文件重新整个读进内存。
    let is_binary = if truncated {
        let mut tail = Vec::new();
        let _ = file
            .seek(SeekFrom::End(
                -(BINARY_TAIL_BYTES as i64).min(meta.len() as i64),
            ))
            .and_then(|_| file.take(BINARY_TAIL_BYTES).read_to_end(&mut tail));
        bytes.contains(&0) || tail.contains(&0)
    } else {
        bytes.contains(&0)
    };
    // 截断文件的 utf8Valid 没有意义（前端本来就不许编辑）：前缀是全量时才算
    let utf8_valid = !truncated && std::str::from_utf8(&bytes).is_ok();
    let revision = (!is_binary && !truncated).then(|| {
        use sha2::{Digest as _, Sha256};
        Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    });
    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    let lines = if is_binary {
        0
    } else {
        content.lines().count() as u64
    };
    Ok(FilePreview {
        path: rel,
        content,
        bytes: meta.len(),
        lines,
        truncated,
        is_binary,
        utf8_valid,
        revision,
    })
}

/// 写回项目内一个**已存在**的文本文件（预览面板的文本编辑）。
///
/// 与读取同一套信任边界：相对路径先挡 `..` / 盘符段，再用 canonicalize 判
/// 真实落点在项目根内——否则 `write_project_file` 就是任意文件写入的面。
///
/// 只写已存在的普通文件（不创建、不改目录）：预览面板的编辑入口只对已打开的
/// 文件出现，新建文件是 omp 的工作，不是这里的。
fn write_file_impl(
    cwd: &str,
    path: String,
    content: String,
    expected_revision: Option<String>,
) -> Result<(), String> {
    let root = project_root(cwd)?;
    let target = resolve_inside(&root, &path)?;
    let meta = fs::metadata(&target).map_err(|err| format!("读取文件属性失败：{err}"))?;
    if meta.is_dir() {
        return Err(format!("这是目录，不是文件：{path}"));
    }
    ensure_inside_real_root(&root, &target)?;
    if content.len() > MAX_WRITE_BYTES {
        return Err(format!(
            "内容超过 {} MB，拒绝写入",
            MAX_WRITE_BYTES / 1024 / 1024
        ));
    }
    verify_file_revision(&target, expected_revision.as_deref())?;
    // 原子替换避免写一半断电留下半截文件；随后恢复原权限，临时文件按 umask
    // 创建，不恢复会把可执行脚本（0755）降成普通文本（0644）。
    let permissions = meta.permissions();
    crate::file_storage::atomic_write(&target, content.as_bytes())?;
    // 权限恢复失败不算写入失败：内容已经正确落盘，报错只会让用户以为没保存。
    // 与 atomic_write_credential 的「收紧失败不让写入失败」同一口径。
    if let Err(err) = fs::set_permissions(&target, permissions) {
        log::warn!("恢复文件权限失败（内容已写入）：{err}");
    }
    Ok(())
}

/// 校验读取时保存的内容 revision，防止覆盖他人或 agent 的新修改。
/// 在写入边界重读一次磁盘：只比前端传来的值等于不等于不够，攻击者/竞态
/// 可以在两次 IO 之间改文件。这里由保存命令串行调用，比较与写入之间仍可能
/// 有外部进程穿插，但本机编辑器场景已把窗口缩到一次命令执行内。
pub(crate) fn verify_file_revision(target: &Path, expected: Option<&str>) -> Result<(), String> {
    let Some(expected) = expected.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    use sha2::{Digest as _, Sha256};
    let bytes = fs::read(target).map_err(|err| format!("读取文件校验失败：{err}"))?;
    let actual = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    if !actual.eq_ignore_ascii_case(expected) {
        return Err("文件已被外部修改，请重新加载后再保存".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn list_project_dir(cwd: String, dir: String) -> Result<Vec<DirEntryHit>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || list_dir_impl(&cwd, dir))
        .await
        .map_err(|e| CommandError::file(format!("读取项目目录任务异常：{e}")))?
        .map_err(CommandError::file)
}

#[tauri::command]
pub async fn read_project_file(cwd: String, path: String) -> Result<FilePreview, CommandError> {
    tauri::async_runtime::spawn_blocking(move || read_file_impl(&cwd, path))
        .await
        .map_err(|e| CommandError::file(format!("读取项目文件任务异常：{e}")))?
        .map_err(CommandError::file)
}

/// 写回项目内文件（预览面板的文本编辑保存）。
#[tauri::command]
pub async fn write_project_file(
    cwd: String,
    path: String,
    content: String,
    expected_revision: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_file_impl(&cwd, path, content, expected_revision)
    })
    .await
    .map_err(|e| format!("写入项目文件任务异常：{e}"))?
}

#[tauri::command]
pub async fn search_project_files(
    cwd: String,
    query: String,
) -> Result<Vec<FileSearchHit>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || search_impl(&cwd, &query))
        .await
        .map_err(|e| CommandError::file(format!("搜索项目文件任务异常：{e}")))?
        .map_err(CommandError::file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substring_and_subsequence_match_with_rank() {
        // 契约：query 已由 search_impl 预先小写；这里直接给小写形态
        assert_eq!(match_query("123", "src/a123.vue"), Some((0, 5)));
        assert_eq!(
            match_query("cbar", "src/ComposerBar.vue").map(|(t, _)| t),
            Some(1)
        );
        // 大小写不敏感由路径侧 to_lowercase 保证（'C' 折叠后命中）
        assert_eq!(match_query("com", "src/ComposerBar.vue"), Some((0, 4)));
        // 无命中 / 空查询
        assert_eq!(match_query("zzz", "src/a123.vue"), None);
        assert_eq!(match_query("", "src"), None);
    }

    /// 真实仓库根：取 crate 的上级目录，避免把某台机器的绝对路径写进测试
    fn repo_root() -> String {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("src-tauri 应有上级目录")
            .to_string_lossy()
            .replace('\\', "/")
    }

    #[test]
    fn search_is_case_insensitive_via_query_folding() {
        // search_impl 层把 query 折叠为小写：大写输入与路径混合大小写都能命中
        let hits = search_impl(&repo_root(), "CBar").expect("真实仓库搜索");
        assert!(
            hits.iter().any(|hit| hit.path.contains("ComposerBar")),
            "{hits:?}"
        );
    }

    /// 真实仓库规模的性能基准（--ignored 手动跑）：单次全仓搜索的耗时参考。
    #[test]
    #[ignore = "基准：cargo test --lib --release bench_real_repo -- --ignored"]
    fn bench_real_repo() {
        let start = std::time::Instant::now();
        let hits = search_impl(&repo_root(), "composer").expect("搜索");
        println!(
            "首次（冷缓存）：{} ms，{} 条命中",
            start.elapsed().as_millis(),
            hits.len()
        );
        let start = std::time::Instant::now();
        let hits = search_impl(&repo_root(), "vue").expect("搜索");
        println!(
            "二次（热缓存）：{} ms，{} 条命中",
            start.elapsed().as_millis(),
            hits.len()
        );
    }

    #[test]
    fn search_finds_files_and_dirs_skips_heavy_dirs() {
        let dir = std::env::temp_dir().join(format!("fs_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/views")).expect("建 src/views");
        fs::create_dir_all(dir.join("node_modules/left-pad")).expect("建 node_modules");
        fs::write(dir.join("src/a123.vue"), "x").expect("写文件");
        fs::write(dir.join("src/views/b123.vue"), "x").expect("写文件");
        fs::write(dir.join("node_modules/left-pad/a123.js"), "x").expect("写忽略文件");

        let hits = search_impl(dir.to_str().unwrap(), "123").expect("搜索");
        let paths: Vec<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        assert!(paths.contains(&"src/a123.vue"));
        assert!(paths.contains(&"src/views/b123.vue"));
        assert!(
            !paths.iter().any(|p| p.contains("node_modules")),
            "重目录应被跳过：{paths:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_dir_orders_dirs_first_and_skips_heavy() {
        let dir = std::env::temp_dir().join(format!("fs_test_list_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).expect("建 src");
        fs::create_dir_all(dir.join("node_modules/left-pad")).expect("建 node_modules");
        fs::write(dir.join("b.txt"), "x").expect("写文件");
        fs::write(dir.join("a.txt"), "x").expect("写文件");
        fs::write(dir.join("node_modules/left-pad/a.txt"), "x").expect("写忽略文件");

        let entries = list_dir_impl(dir.to_str().unwrap(), String::new()).expect("列目录");
        let paths: Vec<&str> = entries.iter().map(|item| item.path.as_str()).collect();
        // 目录在前，随后文件按名称排序；重目录不出现
        assert_eq!(paths, vec!["src", "a.txt", "b.txt"], "{entries:?}");
        assert!(entries[0].is_dir);
        assert!(!entries[1].is_dir);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_dir_rejects_escape_and_nested_prefix() {
        let dir = std::env::temp_dir().join(format!("fs_test_esc_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/views")).expect("建 src/views");
        fs::write(dir.join("src/views/b.vue"), "x").expect("写文件");

        // `..` 段一律拒绝（含夹在中间的）：join 前剔段会让它落到项目外
        assert!(list_dir_impl(dir.to_str().unwrap(), "../outside".to_string()).is_err());
        assert!(list_dir_impl(dir.to_str().unwrap(), "src/../../outside".to_string()).is_err());
        // 绝对路径形态同样当相对段处理（首段为空被忽略），落在项目内
        let etc = list_dir_impl(dir.to_str().unwrap(), "/etc".to_string());
        assert!(etc.is_err() || etc.unwrap().is_empty());

        // 嵌套目录返回的 path 带前缀
        let nested = list_dir_impl(dir.to_str().unwrap(), "src".to_string()).expect("列 src");
        assert_eq!(nested[0].path, "src/views", "{nested:?}");

        // 不存在的目录：报错（前端据此收起该节点，不弹空列表假装成功）
        assert!(list_dir_impl(dir.to_str().unwrap(), "nope".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    /// 盘符段必须拒绝（越权读取的根因）。
    ///
    /// Windows 上 `PathBuf::push` 遇带盘符的段会**替换整个路径**：
    /// `root/C:/Windows` → `C:Windows`，落点已在项目根外。`read_project_file`
    /// 是只读档的远程命令，path 由远程调用方给——不挡就是「只读链接读任意文件」。
    #[test]
    fn drive_letter_segments_are_rejected() {
        let dir = std::env::temp_dir().join(format!("fs_test_drive_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建目录");
        fs::write(dir.join("ok.txt"), "x").expect("写文件");

        // 目标必须是**真实存在且可读**的绝对路径，否则断言会假绿：盘符段被
        // push 替换后落成 `C:xxx`（盘符相对路径，相对进程 cwd 解析）。
        // 用系统目录（C:\Windows）——它在任何盘上都不依赖 cwd。
        // system.ini 是可读文本：断言能直接比对内容，胜过只比字节数。
        let probe = "C:/Windows/system.ini";
        let outside = PathBuf::from("C:/Windows/system.ini");
        if !outside.exists() {
            // 该系统上没有这个文件（精简镜像）：跳过而非假装验证过
            eprintln!("跳过：系统里没有 C:/Windows/system.ini");
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        let outside_text = fs::read_to_string(&outside).unwrap_or_default();
        let marker: String = outside_text
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(20)
            .collect();

        // 第一层：resolve_inside 必须**当场拒绝**带盘符的段。
        // 这是根因那一层——解析出来的路径落在项目外才是漏洞本身；
        // 下游的 rel_of 报错只是碰巧挡住了读取，顺序反过来就漏。
        assert!(
            resolve_inside(&dir, probe).is_err(),
            "带盘符的路径必须在解析层就被拒绝：{probe}"
        );

        // 第二层：即便解析层放行（纵深防御失效），读到的内容也不能是外部文件
        match read_file_impl(dir.to_str().unwrap(), probe.to_string()) {
            Err(_) => {}
            Ok(preview) => assert!(
                !marker.is_empty() && !preview.content.contains(&marker),
                "不得读到项目外文件的内容：{probe}"
            ),
        }
        assert!(
            list_dir_impl(dir.to_str().unwrap(), probe.to_string()).is_err(),
            "列目录必须拒绝项目外路径：{probe}"
        );
        // 带前缀段同样拒绝
        assert!(
            read_file_impl(dir.to_str().unwrap(), format!("sub/{probe}")).is_err(),
            "带前缀的项目外路径必须拒绝"
        );

        // 正常相对路径不受影响
        assert!(read_file_impl(dir.to_str().unwrap(), "ok.txt".to_string()).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    /// 符号链接不 follow：项目内的链接指向项目外时不得读到目标内容。
    #[test]
    fn symlink_to_outside_is_not_read() {
        let dir = std::env::temp_dir().join(format!("fs_test_link_{}", std::process::id()));
        let outside = std::env::temp_dir().join(format!("fs_test_link_out_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&dir).expect("建目录");
        fs::create_dir_all(&outside).expect("建外部目录");
        fs::write(outside.join("secret.txt"), "TOP-SECRET").expect("写外部文件");

        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.txt"), dir.join("link.txt"))
            .expect("建链接");
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(outside.join("secret.txt"), dir.join("link.txt"))
            .expect("建链接");

        // 链接指向项目外：必须拒绝（canonicalize 解析出真实落点在根外）
        assert!(
            read_file_impl(dir.to_str().unwrap(), "link.txt".to_string()).is_err(),
            "指向项目外的链接必须拒绝读取"
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    /// 指向**项目内**的链接照常可读可列——用户项目里的链接是正常内容，
    /// 一刀切拒绝符号链接是误伤。判据只有一条：真实落点是否仍在项目根内。
    #[test]
    fn symlink_inside_project_is_readable() {
        let dir = std::env::temp_dir().join(format!("fs_test_inlink_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("real")).expect("建目录");
        fs::write(dir.join("real/inner.txt"), "IN-PROJECT").expect("写文件");

        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("real"), dir.join("linkdir")).expect("建链接");
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(dir.join("real"), dir.join("linkdir")).expect("建链接");

        let preview = read_file_impl(dir.to_str().unwrap(), "linkdir/inner.txt".to_string())
            .expect("项目内的链接应可读");
        assert_eq!(preview.content, "IN-PROJECT");

        let entries = list_dir_impl(dir.to_str().unwrap(), "linkdir".to_string())
            .expect("项目内的链接目录应可展开");
        assert!(
            entries.iter().any(|item| item.name == "inner.txt"),
            "项目内的链接目录应能列出内容：{entries:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 符号链接**目录**不展开：`is_dir()` 是 follow 的，项目内一个指向项目外的
    /// 链接目录会把**项目外**的文件名与结构列出来——目录列表本身也是信息泄露。
    /// （文件侧的同一道防线见 symlink_to_outside_is_not_read。）
    #[test]
    fn symlink_directory_is_not_listed() {
        let dir = std::env::temp_dir().join(format!("fs_test_linkdir_{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("fs_test_linkdir_out_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&dir).expect("建目录");
        fs::create_dir_all(&outside).expect("建外部目录");
        fs::write(outside.join("secret.txt"), "x").expect("写外部文件");

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("linkdir")).expect("建链接");
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&outside, dir.join("linkdir")).expect("建链接");

        // 展开链接目录必须失败（修前：is_dir() follow → 列出外部文件名）
        assert!(
            list_dir_impl(dir.to_str().unwrap(), "linkdir".to_string()).is_err(),
            "不得展开指向项目外的符号链接目录"
        );
        // 列项目根本身时，链接条目可以出现（名字在项目内），但它不该被当目录展开
        let root_entries = list_dir_impl(dir.to_str().unwrap(), String::new()).expect("列根");
        assert!(
            root_entries
                .iter()
                .all(|item| !item.path.contains("secret")),
            "项目根列表里不得出现外部文件名：{root_entries:?}"
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    /// **中间路径段**是符号链接时也不得读到项目外内容。
    ///
    /// 这是逐段判符号链接挡不住的形态：`链接目录/secret.txt` 的末段是普通
    /// 文件（`symlink_metadata` 看它不是链接），但落点在项目外。判据必须是
    /// canonicalize 后的真实落点（ensure_inside_real_root）。
    #[test]
    fn symlink_in_the_middle_of_path_is_not_read() {
        let dir = std::env::temp_dir().join(format!("fs_test_midlink_{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("fs_test_midlink_out_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&dir).expect("建目录");
        fs::create_dir_all(&outside).expect("建外部目录");
        fs::write(outside.join("secret.txt"), "MID-SECRET").expect("写外部文件");

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("linkdir")).expect("建链接");
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&outside, dir.join("linkdir")).expect("建链接");

        // 路径穿过链接目录：末段不是链接，symlink_metadata 挡不住，
        // 靠 canonicalize 的真实落点判定拒绝
        assert!(
            read_file_impl(dir.to_str().unwrap(), "linkdir/secret.txt".to_string()).is_err(),
            "穿过指向项目外的链接目录必须拒绝读取"
        );
        // 穿过链接目录列目录同样不行
        assert!(
            list_dir_impl(dir.to_str().unwrap(), "linkdir".to_string()).is_err(),
            "不得展开指向项目外的链接目录"
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn read_file_marks_binary_and_rejects_escape() {
        let dir = std::env::temp_dir().join(format!("fs_test_read_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建目录");
        fs::write(dir.join("hello.txt"), "one\ntwo\nthree").expect("写文本");
        fs::write(dir.join("bin.dat"), [0x00, 0x01, 0xff]).expect("写二进制");

        let text = read_file_impl(dir.to_str().unwrap(), "hello.txt".to_string()).expect("读文本");
        assert_eq!(text.lines, 3);
        assert_eq!(text.bytes, 13);
        assert!(!text.is_binary);
        assert!(!text.truncated);
        assert!(text.utf8_valid, "UTF-8 文本应可编辑");

        // 非 UTF-8 文本（GBK 单字节 0xC4）读出 U+FFFD，但不能当可编辑
        fs::write(dir.join("gbk.txt"), [0xC4, 0xE3, 0xBA, 0xC3]).expect("写 GBK");
        let gbk = read_file_impl(dir.to_str().unwrap(), "gbk.txt".to_string()).expect("读 GBK");
        assert!(!gbk.is_binary, "无 NUL 的 GBK 文本不算二进制");
        assert!(!gbk.utf8_valid, "非 UTF-8 文本必须标为不可编辑");

        let binary =
            read_file_impl(dir.to_str().unwrap(), "bin.dat".to_string()).expect("读二进制");
        assert!(binary.is_binary);
        assert_eq!(binary.content, "");
        assert_eq!(binary.lines, 0);

        // 逃逸与目录一律拒绝
        assert!(read_file_impl(dir.to_str().unwrap(), "../secret.txt".to_string()).is_err());
        assert!(read_file_impl(dir.to_str().unwrap(), ".".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_roundtrip_and_boundaries() {
        let dir = std::env::temp_dir().join(format!("fs_test_write_{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("fs_test_write_out_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(dir.join("docs")).expect("建目录");
        fs::create_dir_all(&outside).expect("建外部目录");
        fs::write(dir.join("docs/a.md"), "old").expect("写文件");
        fs::write(outside.join("secret.txt"), "TOP-SECRET").expect("写外部文件");

        // 正常往返
        write_file_impl(
            dir.to_str().unwrap(),
            "docs/a.md".to_string(),
            "# new".to_string(),
            None,
        )
        .expect("写回");
        assert_eq!(fs::read_to_string(dir.join("docs/a.md")).unwrap(), "# new");

        // 读取带 revision，保存时旧 revision 通过、外部改过后拒绝
        let before =
            read_file_impl(dir.to_str().unwrap(), "docs/a.md".to_string()).expect("读取 revision");
        write_file_impl(
            dir.to_str().unwrap(),
            "docs/a.md".to_string(),
            "# conflict".to_string(),
            before.revision.clone(),
        )
        .expect("revision 一致应可保存");
        fs::write(dir.join("docs/a.md"), "external edit").expect("模拟外部修改");
        let after = read_file_impl(dir.to_str().unwrap(), "docs/a.md".to_string()).expect("重读");
        let err = write_file_impl(
            dir.to_str().unwrap(),
            "docs/a.md".to_string(),
            "# overwrite".to_string(),
            before.revision,
        )
        .expect_err("旧 revision 必须拒绝");
        assert!(err.contains("外部修改"), "{err}");
        assert_eq!(
            fs::read_to_string(dir.join("docs/a.md")).unwrap(),
            "external edit"
        );
        write_file_impl(
            dir.to_str().unwrap(),
            "docs/a.md".to_string(),
            "# final".to_string(),
            after.revision,
        )
        .expect("新 revision 可保存");

        // 越界 / 目录 / 缺失文件一律拒绝
        assert!(write_file_impl(
            dir.to_str().unwrap(),
            "../secret.txt".to_string(),
            "x".to_string(),
            None
        )
        .is_err());
        assert!(write_file_impl(
            dir.to_str().unwrap(),
            "docs".to_string(),
            "x".to_string(),
            None
        )
        .is_err());
        assert!(write_file_impl(
            dir.to_str().unwrap(),
            "docs/new.md".to_string(),
            "x".to_string(),
            None
        )
        .is_err());
        assert!(write_file_impl(
            dir.to_str().unwrap(),
            "C:/Windows/system.ini".to_string(),
            "x".to_string(),
            None
        )
        .is_err());
        // 超限
        let big = "x".repeat(MAX_WRITE_BYTES + 1);
        assert!(
            write_file_impl(dir.to_str().unwrap(), "docs/a.md".to_string(), big, None).is_err()
        );
        // 失败路径不得改动原文
        assert_eq!(
            fs::read_to_string(dir.join("docs/a.md")).unwrap(),
            "# final"
        );

        // 指向项目外的符号链接：写穿链接同样越界
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.txt"), dir.join("link.txt"))
            .expect("建链接");
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(outside.join("secret.txt"), dir.join("link.txt"))
            .expect("建链接");
        assert!(
            write_file_impl(
                dir.to_str().unwrap(),
                "link.txt".to_string(),
                "hacked".to_string(),
                None
            )
            .is_err(),
            "指向项目外的链接必须拒绝写入"
        );
        assert_eq!(
            fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "TOP-SECRET"
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn read_file_truncates_oversize() {
        let dir = std::env::temp_dir().join(format!("fs_test_big_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建目录");
        fs::write(
            dir.join("big.txt"),
            vec![b'x'; (MAX_PREVIEW_BYTES + 10) as usize],
        )
        .expect("写大文件");

        let preview =
            read_file_impl(dir.to_str().unwrap(), "big.txt".to_string()).expect("读大文件");
        assert!(preview.truncated);
        assert_eq!(preview.bytes, MAX_PREVIEW_BYTES + 10);
        // 只读上限字节：超限文件的 content 不得带上全量（修前是 fs::read 全读进来）
        assert!(preview.content.len() <= MAX_PREVIEW_BYTES as usize);

        let _ = fs::remove_dir_all(&dir);
    }

    /// 截断文件的二进制判定要看到尾部：NUL 落在 2 MB 之后时，
    /// 只嗅前缀会把它当文本渲染（from_utf8_lossy 把非法字节换成 U+FFFD，
    /// 界面是一片乱码）。修前只嗅前缀 → is_binary = false。
    #[test]
    fn truncated_binary_file_is_still_detected() {
        let dir = std::env::temp_dir().join(format!("fs_test_tailbin_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建目录");

        // 文本前缀（超过 2 MB）+ 尾部一个 NUL
        let mut data = vec![b'a'; (MAX_PREVIEW_BYTES + 1024) as usize];
        data.push(0);
        data.extend_from_slice(b"tail-after-nul");
        fs::write(dir.join("big.bin"), &data).expect("写大二进制");

        let preview =
            read_file_impl(dir.to_str().unwrap(), "big.bin".to_string()).expect("读大二进制");
        assert!(preview.truncated);
        assert!(
            preview.is_binary,
            "尾部有 NUL 的截断文件必须判为二进制，不得当文本渲染"
        );
        assert_eq!(preview.content, "", "二进制文件不返回内容");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_dir_hit_and_absolute_root_check() {
        let dir = std::env::temp_dir().join(format!("fs_test_dir_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("models123/sub")).expect("建目录");

        let hits = search_impl(dir.to_str().unwrap(), "models123").expect("搜索");
        // 目录本体与其子路径都含 query，两条都列（短路径优先：目录在前）
        assert_eq!(hits.len(), 2);
        assert!(hits[0].is_dir);
        assert_eq!(hits[0].path, "models123");
        assert_eq!(hits[1].path, "models123/sub");
        assert!(hits[1].is_dir);

        // 相对路径 / 不存在的根拒绝
        assert!(search_impl("relative/path", "x").is_err());
        assert!(search_impl("/definitely/not/exist", "x").is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
