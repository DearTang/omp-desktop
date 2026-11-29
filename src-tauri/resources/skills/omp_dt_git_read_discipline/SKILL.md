---
name: omp_dt_git_read_discipline
description: Git 读取纪律：status/diff/log/提交前检查用低噪声固定命令，含未跟踪文件 diff；禁止 stash/reset --hard/clean。
---

# Git 读取纪律

目标：用最少的命令拿到准确状态，避免反复拼参数、避免全量 diff 灌满上下文。
本技能只管「读取」；写入操作（add/commit/merge/rebase）仍按任务要求执行。

## 一次拿全状态

```bash
git status --porcelain=v2 --branch
```

- `# branch.head` / `# branch.oid`：当前分支与提交；`# branch.ab +N -M`：领先/落后上游。
- `1` 普通改动、`2` 重命名、`u` 冲突、`?` 未跟踪；XY 列分别是暂存区/工作区状态。
- 不要为了拿分支再跑 `git branch`、`git rev-parse`、`git log -1`——这一条已经包含。
- 文件很多时可 `| head -40` 看摘要，但要先确认冲突与未跟踪行没被截掉。

## 看改动：先 stat，再按文件

```bash
git diff --stat                 # 未暂存
git diff --cached --stat        # 已暂存
git diff -- <path>              # 单文件正文
git diff --cached -- <path>
```

- 不要直接 `git diff` 全仓；先 stat 判断哪些文件值得看。
- 单文件 diff 仍可能很长：加 `--unified=1` 只看上下文，或分段读。
- 暂存区与工作区是两套内容；提交前两套都确认，不要只看其中一个。

## 未跟踪文件

`git diff` 不显示未跟踪文件。用：

```bash
git diff --no-index -- /dev/null <path>
```

- 退出码 1 表示「有差异」，是正常结果，不是命令失败；不需要追加 `|| true` 或 `; true`。
- 输出是标准 unified patch，可直接阅读。
- 不要为了看 diff 用 `git add -N`：它会改 index，留下副作用。

## 历史与提交

```bash
git log --oneline -n 20 -- <path>
git show --stat <rev>
git show <rev> -- <path>
```

- 不要 `git log -p` 全量翻历史；先 oneline 定位，再看单个提交。
- 提交前：`git diff --cached --stat`，再逐文件 `git diff --cached -- <path>` 自查。

## 禁止与边界

- 不执行 `git stash`、`git reset --hard`、`git checkout -- .`、`git clean -fd`、`git push --force`；确实需要丢弃或重写时先向用户确认。
- 命令必须在当前会话 cwd（可能是 worktree）里执行；不要 `cd` 到源仓库或其他检出。
- 跨分支比较用 `git diff <base>...<head> --stat`，仍然先 stat。
