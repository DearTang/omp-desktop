// 安装本地 git 钩子：pre-commit 跑设计红线守卫 + Rust 单测 + 前端类型检查。
//
// 为什么需要：仓库没有任何 CI，`test:rust` / `test:typecheck` / 红线守卫
// 都不会被自动执行。
// 演化链路的指纹/脱敏/阈值全在 Rust 里，类型契约全在 TS 里，没有钩子等于
// "写了测试但永不运行"——实测 vue-tsc 曾静默红着积累到 11 处错误。
//
// 为什么红线守卫进钩子、全量 vitest 不进：红线是 readFileSync 扫 src/ 的
// 纯静态断言（秒级），能拦住「新代码又写 el-dialog / 硬编码字号」这类
// 每次返工都有的机械错误；build + 全量 vitest（实测 300 秒）不适合每次提交。
//
// 为什么保留 xrepo-guard：钩子文件可能已被别的工具追加过凭据检查段
// （`# xrepo-guard v2` 之后的内容），重装时必须原样保留，否则等于拆掉防线。
//
// 用法：node scripts/install-git-hooks.mjs（package.json 的 prepare 会自动跑）
// 跳过本次检查：SKIP_CHECK=1 git commit -m "..."
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const MARKER = '# xrepo-guard'

const HOOK = `#!/bin/sh
# 由 scripts/install-git-hooks.mjs 生成。跳过：SKIP_CHECK=1 git commit ...
if [ "$SKIP_CHECK" = "1" ]; then
  echo "[pre-commit] SKIP_CHECK=1，跳过检查"
  exit 0
fi
echo "[pre-commit] 设计红线守卫（tests/design-red-lines.test.ts，秒级，可 Ctrl-C 中止）"
pnpm vitest run tests/design-red-lines.test.ts || {
  echo "[pre-commit] 设计红线未通过；按 tests/design-red-lines.test.ts 提示的位置改，"
  echo "             或存量文件在登记表 LEGACY 里补登记后同步更新 docs/11 的存量估值"
  exit 1
}
echo "[pre-commit] pnpm test:typecheck（可 Ctrl-C 中止）"
pnpm test:typecheck || {
  echo "[pre-commit] 类型检查未通过；修好后重试，或用 SKIP_CHECK=1 跳过"
  exit 1
}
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
const existing = existed ? readFileSync(target, 'utf8') : ''
// 别的工具追加的守卫段（含自己的 shebang）原样接在末尾
const guardAt = existing.indexOf(MARKER)
const guard = guardAt >= 0 ? `\n#!/bin/sh\n${existing.slice(guardAt)}` : ''
writeFileSync(target, HOOK + guard, 'utf8')
try {
  chmodSync(target, 0o755)
} catch {
  // Windows 不依赖可执行位
}
console.log(`${existed ? '已覆盖' : '已安装'} ${target}${guard ? '（已保留凭据守卫段）' : ''}`)
console.log('跳过检查：SKIP_CHECK=1 git commit -m "..."')
