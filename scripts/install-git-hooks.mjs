// 安装本地 git 钩子：pre-commit 跑 Rust 单测。
//
// 为什么需要：仓库没有任何 CI 与 lint 配置，`test:rust` 也不会被自动执行。
// 演化链路的指纹/脱敏/阈值全在 Rust 里，没有钩子等于"写了测试但永不运行"。
//
// 为什么不是 `pnpm check`：仓库当前有存量失败（vue-tsc 19 行、
// tests/omp-sidebar 2 个用例），把完整 check 挂进 pre-commit 会让每次提交
// 都被存量问题挡住。等这些修完后，把下面改成 `pnpm check` 即可。
//
// 用法：node scripts/install-git-hooks.mjs
// 跳过本次检查：SKIP_CHECK=1 git commit -m "..."
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const HOOK = `#!/bin/sh
# 由 scripts/install-git-hooks.mjs 生成。跳过：SKIP_CHECK=1 git commit ...
if [ "$SKIP_CHECK" = "1" ]; then
  echo "[pre-commit] SKIP_CHECK=1，跳过检查"
  exit 0
fi
echo "[pre-commit] pnpm test:rust（可 Ctrl-C 中止）"
pnpm test:rust || {
  echo "[pre-commit] Rust 测试未通过；修好后重试，或用 SKIP_CHECK=1 跳过"
  exit 1
}
`

const dir = join(
  // worktree / 子目录下 `--git-dir` 会返回相对路径，必须用绝对形式，
  // 否则钩子会装到「当前工作目录 + 相对路径」这种不存在的位置
  execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(),
  'hooks',
)
mkdirSync(dir, { recursive: true })
const target = join(dir, 'pre-commit')
const existed = existsSync(target)
writeFileSync(target, HOOK, 'utf8')
try {
  chmodSync(target, 0o755)
} catch {
  // Windows 不依赖可执行位
}
console.log(`${existed ? '已覆盖' : '已安装'} ${target}`)
console.log('跳过检查：SKIP_CHECK=1 git commit -m "..."')
