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
            if is_dir && SKIPPED_DIRS.iter().any(|skipped| skipped.eq_ignore_ascii_case(&name)) {
                continue;
            }
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if let Some(rank) = match_query(&query, &rel) {
                hits.push((rank, FileSearchHit { path: rel.clone(), is_dir }));
            }
            if is_dir && prefix.matches('/').count() + 1 < MAX_DEPTH {
                stack.push((entry.path(), rel));
            }
        }
    }

    hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.path.len().cmp(&b.1.path.len())).then(a.1.path.cmp(&b.1.path)));
    Ok(hits.into_iter().take(MAX_HITS).map(|(_, hit)| hit).collect())
}

#[tauri::command]
pub async fn search_project_files(cwd: String, query: String) -> Result<Vec<FileSearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || search_impl(&cwd, &query))
        .await
        .map_err(|e| format!("搜索项目文件任务异常：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substring_and_subsequence_match_with_rank() {
        // 契约：query 已由 search_impl 预先小写；这里直接给小写形态
        assert_eq!(match_query("123", "src/a123.vue"), Some((0, 5)));
        assert_eq!(match_query("cbar", "src/ComposerBar.vue").map(|(t, _)| t), Some(1));
        // 大小写不敏感由路径侧 to_lowercase 保证（'C' 折叠后命中）
        assert_eq!(match_query("com", "src/ComposerBar.vue"), Some((0, 4)));
        // 无命中 / 空查询
        assert_eq!(match_query("zzz", "src/a123.vue"), None);
        assert_eq!(match_query("", "src"), None);
    }

    #[test]
    fn search_is_case_insensitive_via_query_folding() {
        // search_impl 层把 query 折叠为小写：大写输入与路径混合大小写都能命中
        let hits = search_impl("F:/personalProject/ompDesktop", "CBar")
            .expect("真实仓库搜索");
        assert!(hits.iter().any(|hit| hit.path.contains("ComposerBar")), "{hits:?}");
    }

    /// 真实仓库规模的性能基准（--ignored 手动跑）：单次全仓搜索的耗时参考。
    #[test]
    #[ignore = "基准：cargo test --lib --release bench_real_repo -- --ignored"]
    fn bench_real_repo() {
        let start = std::time::Instant::now();
        let hits = search_impl("F:/personalProject/ompDesktop", "composer").expect("搜索");
        println!("首次（冷缓存）：{} ms，{} 条命中", start.elapsed().as_millis(), hits.len());
        let start = std::time::Instant::now();
        let hits = search_impl("F:/personalProject/ompDesktop", "vue").expect("搜索");
        println!("二次（热缓存）：{} ms，{} 条命中", start.elapsed().as_millis(), hits.len());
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
        assert!(!paths.iter().any(|p| p.contains("node_modules")), "重目录应被跳过：{paths:?}");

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
