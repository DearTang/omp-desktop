//! 远程文件与只读 Git：全部经 SSH 在目标环境执行，不落本机副本。

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::remote_host::{
    host_by_id, normalize_remote_path, output_error, output_text, remote_path_setup,
    remote_shell_script, run_output, run_output_with_input, shell_quote, ssh_command,
};

const MAX_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFilePreview {
    pub content: String,
    pub bytes: u64,
    pub truncated: bool,
    pub is_binary: bool,
    pub utf8_valid: bool,
    pub revision: String,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGitStatus {
    pub repo_root: String,
    pub is_repository: bool,
    pub branch: String,
    pub changes: Vec<RemoteGitChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGitChange {
    pub path: String,
    pub section: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGitDiff {
    pub path: String,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionMeta {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub timestamp: String,
    pub modified: i64,
}

fn validate_relative(path: &str) -> Result<(), String> {
    if path.contains(['\0', '\n', '\r']) {
        return Err("文件路径包含控制字符".into());
    }
    let mut depth = 0i32;
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                depth -= 1;
                if depth < 0 {
                    return Err("文件路径不能越出工作区".into());
                }
            }
            segment if segment.contains(':') => return Err("文件路径不能包含盘符".into()),
            _ => depth += 1,
        }
    }
    Ok(())
}

#[cfg(test)]
fn remote_path(host_id_workspace: &str, path: &str) -> Result<String, String> {
    validate_relative(path)?;
    let workspace = normalize_remote_path(host_id_workspace)?;
    Ok(if path.is_empty() {
        workspace
    } else {
        format!("{}/{}", workspace.trim_end_matches('/'), path)
    })
}

fn write_remote_atomic(
    host: &crate::remote_host::RemoteHost,
    content: &[u8],
    expected_revision: &str,
    setup: &str,
    rel: &str,
) -> Result<(), String> {
    if content.len() > MAX_WRITE_BYTES {
        return Err("内容超过 2 MB，拒绝写入".into());
    }
    let script = write_remote_atomic_script(expected_revision, setup, rel);
    let output = run_output_with_input(
        ssh_command(host, &remote_shell_script(&script)),
        content.to_vec(),
    )?;
    match output.status.code() {
        Some(0) => Ok(()),
        Some(14) => Err("远端文件已被修改。请重新加载后再保存，或确认强制覆盖。".into()),
        _ => Err(output_error(&output)),
    }
}

fn write_remote_atomic_script(expected_revision: &str, setup: &str, rel: &str) -> String {
    // 空期望值 = 用户明确确认强制覆盖，仍要求目标已存在。
    let python = r#"import hashlib, os, secrets, stat, sys
root, rel, expected, limit = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
root = os.path.realpath(root)
parts = [part for part in rel.split('/') if part not in ('', '.')]
if '..' in parts or not parts:
    sys.exit('文件路径不能越出工作区')
dir_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
tmp_name = None
try:
    for part in parts[:-1]:
        next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
        os.close(dir_fd)
        dir_fd = next_fd
    name = parts[-1]
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
    tmp_fd = None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            sys.exit('目标不是普通文件')
        data = os.fdopen(3, 'rb').read(limit + 1)
        if len(data) > limit:
            sys.exit('内容超过 2 MB，拒绝写入')
        def revision():
            os.lseek(fd, 0, os.SEEK_SET)
            digest = hashlib.sha256()
            while True:
                block = os.read(fd, 1024 * 1024)
                if not block:
                    return digest.hexdigest()
                digest.update(block)
        if expected and revision() != expected:
            sys.exit(14)
        for _ in range(100):
            candidate = '.ompdesktop.' + secrets.token_hex(8)
            try:
                tmp_fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
                tmp_name = candidate
                break
            except FileExistsError:
                continue
        else:
            sys.exit('无法创建临时文件')
        with os.fdopen(tmp_fd, 'wb') as target:
            tmp_fd = None
            os.fchmod(target.fileno(), stat.S_IMODE(os.fstat(fd).st_mode))
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
        if expected and revision() != expected:
            sys.exit(14)
        os.replace(tmp_name, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        tmp_name = None
        try:
            os.fsync(dir_fd)
        except OSError:
            pass
    finally:
        if tmp_fd is not None:
            os.close(tmp_fd)
        os.close(fd)
finally:
    if tmp_name is not None:
        try:
            os.unlink(tmp_name, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
    os.close(dir_fd)
"#;
    format!(
        "{setup}\ncommand -v python3 >/dev/null 2>&1 || {{ printf '远端保存需要 Python3\\n' >&2; exit 3; }}\nexec 3<&0\npython3 - \"$_omp_path\" {rel} {expected} {max_write} 3<&0 <<'OMP_WRITE_PY'\n{python}OMP_WRITE_PY",
        setup = setup,
        rel = rel,
        expected = shell_quote(expected_revision),
        max_write = MAX_WRITE_BYTES,
        python = python,
    )
}

fn remote_path_target(workspace: &str, path: &str) -> Result<(String, String), String> {
    validate_relative(path)?;
    normalize_remote_path(workspace)?;
    Ok((remote_path_setup(workspace), shell_quote(path)))
}

fn remote_file_read_script(setup: &str, rel: &str) -> String {
    format!(
        "{setup}\n\
         set -e\n\
         root=$(cd \"$_omp_path\" && pwd -P) || exit 3\n\
         target=\"$root\"/{rel}\n\
         resolved=$(realpath \"$target\" 2>/dev/null) || exit 2\n\
         case \"$resolved\" in \"$root\"/*) ;; *) printf '目标路径越出工作区\\n' >&2; exit 13;; esac\n\
         [ -f \"$resolved\" ] || {{ printf '目标文件不存在\\n' >&2; exit 2; }}\n\
         meta=$(wc -c < \"$resolved\")\n\
         mtime=$(stat -c %Y \"$resolved\" 2>/dev/null || stat -f %m \"$resolved\")\n\
         tmp=$(mktemp \"${{TMPDIR:-/tmp}}/.ompdesktop-read.XXXXXX\") || exit 3\n\
         trap 'rm -f \"$tmp\"' EXIT\n\
         head -c {limit} \"$resolved\" > \"$tmp\"\n\
         printf 'BYTES\\t%s\\n' \"$meta\"\n\
         printf 'MTIME\\t%s\\n' \"$mtime\"\n\
         printf 'CONTENT\\n'\n\
         cat \"$tmp\"",
        setup = setup,
        rel = rel,
        limit = MAX_PREVIEW_BYTES
    )
}

#[tauri::command]
pub async fn remote_file_read(
    app: AppHandle,
    host_id: String,
    workspace: String,
    path: String,
) -> Result<RemoteFilePreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = host_by_id(&app, &host_id)?;
        let (setup, rel) = remote_path_target(&workspace, &path)?;
        // 单次读取：文件内容 + 长度 + mtime；revision 与写入校验使用同一口径。
        let output = run_output(ssh_command(
            &host,
            &remote_shell_script(&remote_file_read_script(&setup, &rel)),
        ))?;
        if !output.status.success() {
            return Err(output_error(&output));
        }
        let bytes = output.stdout;
        let split = find_bytes(&bytes, b"\nCONTENT\n").ok_or("远端文件响应缺少内容分隔符")?;
        let header = String::from_utf8_lossy(&bytes[..split]).to_string();
        let body = &bytes[split + b"\nCONTENT\n".len()..];
        let mut total = 0u64;
        let mut mtime_ms = 0i64;
        for line in header.lines() {
            if let Some(value) = line.strip_prefix("BYTES\t") {
                total = value.parse().unwrap_or(0);
            } else if let Some(value) = line.strip_prefix("MTIME\t") {
                mtime_ms = value.parse::<i64>().unwrap_or(0) * 1000;
            }
        }
        let binary = body.contains(&0);
        let utf8_valid = std::str::from_utf8(body).is_ok();
        let content = if binary {
            String::new()
        } else {
            String::from_utf8_lossy(body).into_owned()
        };
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(body);
        let revision: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok(RemoteFilePreview {
            content,
            bytes: total,
            truncated: total > MAX_PREVIEW_BYTES as u64,
            is_binary: binary,
            utf8_valid,
            revision,
            mtime_ms,
        })
    })
    .await
    .map_err(|error| format!("读取远端文件任务异常：{error}"))?
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[tauri::command]
pub async fn remote_file_write(
    app: AppHandle,
    host_id: String,
    workspace: String,
    path: String,
    content: String,
    expected_revision: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = host_by_id(&app, &host_id)?;
        let (setup, rel) = remote_path_target(&workspace, &path)?;
        write_remote_atomic(
            &host,
            content.as_bytes(),
            expected_revision.trim(),
            &setup,
            &rel,
        )
    })
    .await
    .map_err(|error| format!("写入远端文件任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_git_status(
    app: AppHandle,
    host_id: String,
    workspace: String,
) -> Result<RemoteGitStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = host_by_id(&app, &host_id)?;
        let workspace = normalize_remote_path(&workspace)?;
        let script = remote_git_status_script(&workspace);
        let output = run_output(ssh_command(&host, &remote_shell_script(&script)))?;
        if !output.status.success() {
            return Err(output_error(&output));
        }
        parse_git_status(&output_text(&output))
    })
    .await
    .map_err(|error| format!("读取远端 Git 状态任务异常：{error}"))?
}

/// 远端 status 脚本。
///
/// `--untracked-files=all` 必须带：默认口径把未跟踪**目录**折叠成一条 `?? dir/`，
/// 点开没有 diff（目录不是文件），用户看到的是「有变更但内容为空」。
fn remote_git_status_script(workspace: &str) -> String {
    format!(
        "{setup}\n\
         cd \"$_omp_path\" || exit 2\n\
         git rev-parse --show-toplevel 2>/dev/null || {{ printf 'NOT_REPO\\n'; exit 0; }}\n\
         printf 'BRANCH\\t%s\\n' \"$(git branch --show-current)\"\n\
         git status --porcelain=v1 -z --no-renames --untracked-files=all",
        setup = remote_path_setup(workspace),
    )
}

fn parse_git_status(raw: &str) -> Result<RemoteGitStatus, String> {
    let mut sections = raw.splitn(3, '\n');
    let repo_root = sections.next().unwrap_or("").to_string();
    if repo_root == "NOT_REPO" {
        return Ok(RemoteGitStatus {
            repo_root: String::new(),
            is_repository: false,
            branch: String::new(),
            changes: Vec::new(),
        });
    }
    let branch = sections
        .next()
        .unwrap_or("")
        .strip_prefix("BRANCH\t")
        .unwrap_or("")
        .to_string();
    let mut changes = Vec::new();
    // porcelain -z 的记录以 NUL 分隔；路径中的空格与换行都属于路径本身。
    for record in sections
        .next()
        .unwrap_or("")
        .split('\0')
        .filter(|record| !record.is_empty())
    {
        let bytes = record.as_bytes();
        if bytes.len() < 4 || bytes[2] != b' ' {
            continue;
        }
        let Some(path) = record.get(3..) else {
            continue;
        };
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let section = if x == '?' {
            "untracked"
        } else if x == 'U' || y == 'U' {
            "conflicted"
        } else if x != ' ' {
            "staged"
        } else {
            "unstaged"
        };
        let kind = if x == '?' {
            "added"
        } else if x == 'D' || y == 'D' {
            "deleted"
        } else if x == 'A' || y == 'A' {
            "added"
        } else {
            "modified"
        };
        changes.push(RemoteGitChange {
            path: path.to_string(),
            section: section.into(),
            kind: kind.into(),
        });
    }
    Ok(RemoteGitStatus {
        repo_root,
        is_repository: true,
        branch,
        changes,
    })
}

#[tauri::command]
pub async fn remote_git_diff(
    app: AppHandle,
    host_id: String,
    workspace: String,
    path: String,
) -> Result<RemoteGitDiff, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_relative(&path)?;
        let host = host_by_id(&app, &host_id)?;
        let workspace = normalize_remote_path(&workspace)?;
        let limit = MAX_PREVIEW_BYTES;
        let script = remote_git_diff_script(&workspace, &path, limit);
        let output = run_output(ssh_command(&host, &remote_shell_script(&script)))?;
        if !output.status.success() {
            return Err(output_error(&output));
        }
        let raw = output_text(&output);
        let (truncated, patch) = match raw.split_once('\n') {
            Some((marker, body)) if marker.starts_with("TRUNCATED\t") => {
                (marker == "TRUNCATED\t1", body.to_string())
            }
            _ => {
                let truncated = raw.len() > limit;
                (
                    truncated,
                    if truncated {
                        raw.chars().take(limit / 4).collect()
                    } else {
                        raw
                    },
                )
            }
        };
        Ok(RemoteGitDiff {
            path,
            patch,
            truncated,
        })
    })
    .await
    .map_err(|error| format!("读取远端 Git diff 任务异常：{error}"))?
}

fn remote_git_diff_script(workspace: &str, path: &str, limit: usize) -> String {
    format!(
        "{setup}\n\
         cd \"$_omp_path\" || exit 2\n\
         _omp_top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 2\n\
         cd \"$_omp_top\" || exit 2\n\
         if git ls-files --error-unmatch -- {p} >/dev/null 2>&1; then tracked=1; else tracked=0; fi\n\
         untracked=0\n\
         if [ \"$tracked\" = 0 ] && [ -f {p} ] && git ls-files --others --exclude-standard --error-unmatch -- {p} >/dev/null 2>&1; then untracked=1; fi\n\
         tmp=$(mktemp \"${{TMPDIR:-/tmp}}/.ompdesktop-diff.XXXXXX\") || exit 3\n\
         trap 'rm -f \"$tmp\"' EXIT\n\
         if [ \"$untracked\" = 1 ]; then\n\
           git diff --no-index --no-ext-diff --no-color -- /dev/null {p} | head -c $(({limit} + 1)) > \"$tmp\"\n\
         else\n\
           {{ git diff --no-ext-diff --no-color -- {p}; git diff --no-ext-diff --no-color --cached -- {p}; }} | head -c $(({limit} + 1)) > \"$tmp\"\n\
         fi\n\
         bytes=$(wc -c < \"$tmp\")\n\
         if [ \"$bytes\" -gt {limit} ]; then printf 'TRUNCATED\\t1\\n'; else printf 'TRUNCATED\\t0\\n'; fi\n\
         head -c {limit} \"$tmp\"\n\
         trap - EXIT",
        setup = remote_path_setup(workspace),
        p = shell_quote(path),
        limit = limit,
    )
}

/// `@` 搜索：与本地 file_search 相同的重目录跳过和排序口径。
#[tauri::command]
pub async fn remote_search_files(
    app: AppHandle,
    host_id: String,
    workspace: String,
    query: String,
) -> Result<Vec<crate::file_search::FileSearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = host_by_id(&app, &host_id)?;
        let workspace = normalize_remote_path(&workspace)?;
        let query = query.trim().to_string();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        if query.contains(['\0', '\n', '\r']) {
            return Err("搜索词包含控制字符".into());
        }
        let setup = remote_path_setup(&workspace);
        let script = format!(
            "{setup}\npython3 -c {script} \"$_omp_path\" {query}",
            script = shell_quote(SEARCH_FILES_PY),
            query = shell_quote(&query),
        );
        let output = run_output(ssh_command(&host, &remote_shell_script(&script)))?;
        if !output.status.success() {
            return Err(output_error(&output));
        }
        let rows: Vec<RemoteSearchRow> = serde_json::from_str(&output_text(&output))
            .map_err(|error| format!("远端文件搜索响应损坏：{error}"))?;
        Ok(rows
            .into_iter()
            .map(|row| crate::file_search::FileSearchHit {
                path: row.path,
                is_dir: row.is_dir,
            })
            .collect())
    })
    .await
    .map_err(|error| format!("搜索远端文件任务异常：{error}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSearchRow {
    path: String,
    is_dir: bool,
}

// Hermes 服务器已有 Python；用标准库而不是 GNU find/awk，保证路径含制表符、
// 换行或非 UTF-8 名字时也不会破坏协议。搜索只读文件名，不读文件内容。
const SEARCH_FILES_PY: &str = r#"
import json, os, sys
root, query = sys.argv[1], sys.argv[2].casefold()
skipped = {'.git','node_modules','target','dist','dist-mobile','build','out','coverage','.cache','.pnpm-store','.next','.turbo','.svelte-kit','__pycache__','.venv','venv'}
hits, budget, depth_limit = [], 80000, 16
for dirpath, dirs, files in os.walk(root, followlinks=False):
    rel_dir = os.path.relpath(dirpath, root)
    prefix = '' if rel_dir == '.' else rel_dir + '/'
    depth = 0 if not prefix else prefix.count('/')
    dirs[:] = [d for d in dirs if d not in skipped and not os.path.islink(os.path.join(dirpath, d))]
    if depth >= depth_limit: dirs[:] = []
    for name in dirs + files:
        if budget <= 0: break
        budget -= 1
        path = prefix + name
        lower = path.casefold()
        rank = (0, lower.find(query)) if query in lower else None
        if rank is None:
            it = iter(query)
            expect = next(it, None)
            first = None
            for i, char in enumerate(lower):
                if expect is not None and char == expect:
                    if first is None: first = i
                    expect = next(it, None)
            if expect is None: rank = (1, first)
        if rank is not None: hits.append((rank, len(path), path, name in dirs))
        if len(hits) >= 5000: break
    if budget <= 0 or len(hits) >= 5000: break
hits.sort(key=lambda row: row[:3])
print(json.dumps([{'path': path, 'isDir': is_dir} for _, _, path, is_dir in hits[:50]]))
"#;

#[tauri::command]
pub async fn remote_sessions_list(
    app: AppHandle,
    host_id: String,
    workspace: String,
) -> Result<Vec<RemoteSessionMeta>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = host_by_id(&app, &host_id)?;
        let workspace = normalize_remote_path(&workspace)?;
        let script = format!(
            "{setup}\npython3 -c {script} \"$_omp_path\"",
            setup = remote_path_setup(&workspace),
            script = shell_quote(SESSION_FILES_PY),
        );
        let output = run_output(ssh_command(&host, &remote_shell_script(&script)))?;
        if !output.status.success() {
            return Err(output_error(&output));
        }
        let raw = output_text(&output);
        let rows: Vec<RemoteSessionRow> =
            serde_json::from_str(&raw).map_err(|error| format!("远端会话列表响应损坏：{error}"))?;
        Ok(rows
            .into_iter()
            .map(|row| RemoteSessionMeta {
                id: row.id,
                title: row.title,
                cwd: row.cwd,
                timestamp: row.timestamp,
                modified: row.modified,
            })
            .collect())
    })
    .await
    .map_err(|error| format!("读取远端会话列表任务异常：{error}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSessionRow {
    id: String,
    title: String,
    cwd: String,
    timestamp: String,
    modified: i64,
}

// 只读标准会话目录的 JSONL 头部，与本地 sessions::read_session_meta 同口径；
// 特殊 session-dir 尚未支持。Hermes 依赖 Python，使用标准库可无损处理文件名。
const SESSION_FILES_PY: &str = r#"
import glob, json, os, sys
root = os.path.realpath(sys.argv[1])
base = os.path.expanduser('~/.omp/agent/sessions')

def safe_mtime(path):
    # glob 与排序之间会话文件可能被 omp 轮转/删除；key 抛 OSError 会让整条命令失败。
    try: return os.path.getmtime(path)
    except OSError: return 0

rows, seen = [], set()
for path in sorted(glob.glob(os.path.join(base, '*', '*.jsonl')), key=safe_mtime, reverse=True)[:100]:
    try:
        with open(path, 'rb') as file: head = file.read(65536).decode('utf-8', 'replace')
        title, header = '', None
        for line in head.splitlines():
            try: value = json.loads(line)
            except ValueError: continue
            if value.get('type') == 'title' and value.get('title'): title = value['title']
            if value.get('type') == 'session': header = value; break
        if not header or not header.get('id') or header['id'] in seen: continue
        cwd = header.get('cwd', '')
        if cwd and os.path.realpath(cwd) != root: continue
        parent = header.get('parentSession', '')
        if '/' in parent or '\\' in parent or title.lstrip().startswith('omp-subagent:'): continue
        seen.add(header['id'])
        rows.append({'id': header['id'], 'title': title or header['id'], 'cwd': cwd,
                     'timestamp': header.get('timestamp', ''),
                     'modified': int(os.path.getmtime(path))})
    except (OSError, ValueError): continue
print(json.dumps(rows))
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_path_rejects_traversal_and_absolute_paths() {
        assert!(validate_relative("src/main.ts").is_ok());
        assert!(validate_relative("../../etc/passwd").is_err());
        assert!(validate_relative("C:/Windows/x").is_err());
    }

    /// glob 与排序之间会话文件被删除时，`key=os.path.getmtime` 会抛 OSError
    /// 把整条命令变成「响应损坏」；排序 key 必须容错。
    #[test]
    fn session_list_sort_key_tolerates_deleted_files() {
        assert!(
            SESSION_FILES_PY.contains("def safe_mtime(path):"),
            "排序 key 必须先包一层容错"
        );
        assert!(
            SESSION_FILES_PY.contains("key=safe_mtime"),
            "sorted() 必须使用容错 key"
        );
        assert!(
            !SESSION_FILES_PY.contains("key=os.path.getmtime"),
            "直接使用 getmtime 作 key 会在文件消失时让整条命令失败"
        );
    }

    #[test]
    fn git_status_parses_staged_unstaged_and_untracked() {
        let status =
            parse_git_status("/srv/app\nBRANCH\tmain\n M src/a.ts\0A  src/b.ts\0?? new.txt\0")
                .unwrap();
        assert_eq!(status.branch, "main");
        assert_eq!(status.changes.len(), 3);
        assert_eq!(status.changes[0].section, "unstaged");
        assert_eq!(status.changes[1].section, "staged");
        assert_eq!(status.changes[2].section, "untracked");
    }

    /// 未跟踪目录必须展开成文件条目：默认口径只给一条 `?? dir/`，
    /// 点开是空 diff（目录不是文件）。
    #[test]
    fn git_status_script_expands_untracked_directories() {
        let script = remote_git_status_script("/srv/app");
        assert!(script.contains("--untracked-files=all"), "{script}");
    }

    #[test]
    fn git_status_parses_nul_records_without_splitting_filenames() {
        let status =
            parse_git_status("/srv/app\nBRANCH\tmain\n M src/with space.ts\0?? new\nfile.ts\0")
                .unwrap();
        assert_eq!(status.branch, "main");
        assert_eq!(status.changes.len(), 2);
        assert_eq!(status.changes[0].path, "src/with space.ts");
        assert_eq!(status.changes[0].section, "unstaged");
        assert_eq!(status.changes[1].path, "new\nfile.ts");
        assert_eq!(status.changes[1].section, "untracked");
    }

    #[test]
    fn git_status_skips_non_status_lines_without_panicking_on_utf8_boundary() {
        // 文件名含换行时 -z 记录里可能落在多字节字符边界；非法记录跳过且不 panic。
        let status = parse_git_status("/srv/app\nBRANCH\tmain\néé\0").unwrap();
        assert_eq!(status.changes.len(), 0);
    }

    #[test]
    fn remote_path_joins_workspace_and_relative_path() {
        assert_eq!(remote_path("~/app", "src/a.ts").unwrap(), "~/app/src/a.ts");
        assert!(remote_path("/srv/app", "../secret").is_err());
    }

    use std::fs;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output, Stdio};

    /// 钩子会通过 GIT_INDEX_FILE 指向主仓库索引；临时仓库测试不能继承它。
    fn isolated_test_command(program: &str) -> Command {
        let mut command = Command::new(program);
        for name in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
        ] {
            command.env_remove(name);
        }
        command
    }

    struct WriteFixture {
        home: PathBuf,
        workspace: PathBuf,
        target: PathBuf,
    }

    impl WriteFixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "omp-write-test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let workspace = root.join("workspace");
            fs::create_dir_all(&workspace).unwrap();
            let target = workspace.join("file.txt");
            fs::write(&target, b"original").unwrap();
            Self {
                home: root.join("home"),
                workspace,
                target,
            }
        }

        fn forward(path: &Path) -> String {
            path.to_string_lossy().replace('\\', "/")
        }

        fn setup(&self) -> String {
            remote_path_setup(&Self::forward(&self.workspace))
        }

        fn revision(&self) -> String {
            use sha2::{Digest, Sha256};
            Sha256::digest(fs::read(&self.target).unwrap())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect()
        }

        fn run(&self, expected_revision: &str, content: &[u8]) -> Output {
            self.run_at("file.txt", expected_revision, content)
        }

        fn run_at(&self, rel: &str, expected_revision: &str, content: &[u8]) -> Output {
            let script =
                write_remote_atomic_script(expected_revision, &self.setup(), &shell_quote(rel));
            let mut child = isolated_test_command("sh")
                .arg("-c")
                .arg(script)
                .env("HOME", Self::forward(&self.home))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(content).unwrap();
            child.wait_with_output().unwrap()
        }
    }

    impl Drop for WriteFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.workspace.parent().unwrap());
        }
    }

    #[test]
    #[cfg_attr(windows, ignore = "Python dir_fd/O_NOFOLLOW 仅覆盖 POSIX 远端")]
    fn atomic_write_script_accepts_current_revision() {
        let fixture = WriteFixture::new();
        let revision = fixture.revision();
        let output = fixture.run(&revision, b"updated");

        assert_eq!(
            output.status.code(),
            Some(0),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&fixture.target).unwrap(), b"updated");
    }

    #[test]
    #[cfg_attr(windows, ignore = "Python dir_fd/O_NOFOLLOW 仅覆盖 POSIX 远端")]
    fn atomic_write_script_rejects_stale_revision_without_changing_file() {
        let fixture = WriteFixture::new();
        let output = fixture.run("stale-revision", b"updated");

        assert_eq!(
            output.status.code(),
            Some(14),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&fixture.target).unwrap(), b"original");
        assert_eq!(fs::read_dir(&fixture.workspace).unwrap().count(), 1);
    }

    #[test]
    fn remote_git_diff_script_returns_untracked_file_content() {
        let root = std::env::temp_dir().join(format!(
            "omp-diff-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("new.txt"), b"hello\n").unwrap();
        let git = isolated_test_command("git")
            .args(["init", "-q"])
            .current_dir(&root)
            .status()
            .unwrap();
        assert!(git.success());

        let script = remote_git_diff_script(&WriteFixture::forward(&root), "new.txt", 4096);
        let output = isolated_test_command("sh")
            .arg("-c")
            .arg(script)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(text.contains("TRUNCATED\t0"), "{text}");
        assert!(text.contains("+++ b/new.txt"), "{text}");
        assert!(text.contains("+hello"), "{text}");
        fs::remove_dir_all(&root).ok();
    }

    /// workspace 是仓库子目录时，前端按仓库根相对路径请求 diff；
    /// 后端必须切到仓库根再解析，否则 git 命中不到文件、diff 为空。
    #[test]
    fn remote_git_diff_script_resolves_repo_root_for_subdirectory_workspace() {
        let root = std::env::temp_dir().join(format!(
            "omp-diff-sub-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let sub = root.join("packages").join("app");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("a.ts"), b"one\n").unwrap();
        let git = isolated_test_command("git")
            .args(["init", "-q"])
            .current_dir(&root)
            .status()
            .unwrap();
        assert!(git.success());
        let add = isolated_test_command("git")
            .args(["add", "-A"])
            .current_dir(&root)
            .status()
            .unwrap();
        assert!(add.success());
        fs::write(sub.join("a.ts"), b"two\n").unwrap();

        // 前端口径：仓库根相对路径 = packages/app/a.ts
        let script =
            remote_git_diff_script(&WriteFixture::forward(&sub), "packages/app/a.ts", 4096);
        let output = isolated_test_command("sh")
            .arg("-c")
            .arg(script)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(text.contains("packages/app/a.ts"), "{text}");
        assert!(text.contains("-one"), "{text}");
        assert!(text.contains("+two"), "{text}");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn remote_file_read_script_uses_mktemp_and_returns_content() {
        let fixture = WriteFixture::new();
        let tmpdir = fixture.workspace.parent().unwrap().join("tmp");
        fs::create_dir_all(&tmpdir).unwrap();
        let script = remote_file_read_script(&fixture.setup(), &shell_quote("file.txt"));
        let output = Command::new("sh")
            .arg("-c")
            .arg(script)
            .env("HOME", WriteFixture::forward(&fixture.home))
            .env("TMPDIR", WriteFixture::forward(&tmpdir))
            .output()
            .unwrap();

        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let text = String::from_utf8(output.stdout).unwrap();
        assert!(text.contains("BYTES\t8\n"));
        assert!(text.ends_with("\nCONTENT\noriginal"));
        assert_eq!(fs::read_dir(tmpdir).unwrap().count(), 0);
    }

    #[test]
    #[cfg_attr(windows, ignore = "Python dir_fd/O_NOFOLLOW 仅覆盖 POSIX 远端")]
    fn atomic_write_script_rejects_symlink_outside_workspace() {
        let fixture = WriteFixture::new();
        let outside = fixture.workspace.parent().unwrap().join("outside.txt");
        fs::write(&outside, b"outside").unwrap();
        fs::remove_file(&fixture.target).unwrap();
        let link = Command::new("sh")
            .arg("-c")
            .arg("ln -s ../outside.txt file.txt")
            .current_dir(&fixture.workspace)
            .output()
            .unwrap();
        assert!(
            link.status.success(),
            "{}",
            String::from_utf8_lossy(&link.stderr)
        );

        // Windows Git Bash 的 realpath 不解析原生 symlink；这里直接验证最终防线：
        // 目标不在工作区内时必须拒绝写入，任何平台都不能落盘。
        let script =
            write_remote_atomic_script("", &fixture.setup(), &shell_quote("../outside.txt"));
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(script)
            .env("HOME", WriteFixture::forward(&fixture.home))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(b"updated").unwrap();
        let output = child.wait_with_output().unwrap();

        assert!(
            matches!(output.status.code(), Some(1)),
            "status={:?} stderr={}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&outside).unwrap(), b"outside");
    }

    #[test]
    #[cfg_attr(windows, ignore = "Python dir_fd/O_NOFOLLOW 仅覆盖 POSIX 远端")]
    fn atomic_write_script_rejects_symlinked_parent_directory() {
        let fixture = WriteFixture::new();
        let outside = fixture.workspace.parent().unwrap().join("outside-dir");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("file.txt"), b"outside").unwrap();
        let link = Command::new("sh")
            .arg("-c")
            .arg("ln -s ../outside-dir linked")
            .current_dir(&fixture.workspace)
            .output()
            .unwrap();
        assert!(
            link.status.success(),
            "{}",
            String::from_utf8_lossy(&link.stderr)
        );

        let output = fixture.run_at("linked/file.txt", "", b"updated");
        assert!(!output.status.success());
        assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"outside");
    }
}
