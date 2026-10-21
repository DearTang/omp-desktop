/**
 * 「继续上次中断的工作」（omp `--restore`）的接线契约。
 *
 * 这条链路上有三个会静默失效的环节，各自留一个断言：
 * 1. Rust 只放行 `--` 开头的 flag —— 裸 `--restore` 是合法 flag（不带会话 id，
 *    会话身份由同批的 --resume 决定），所以过滤逻辑天然放行；断言的是它没被
 *    前端改写成 `--restore=<id>`（那会让 Rust 起一个指名会话的恢复，与当前 tab 无关）。
 * 2. **只在显式意图 + 有 resumeId 时下发**。`--restore` 会重新跑那一回合（产生费用），
 *    所以普通恢复路径默认绝不能带。
 * 3. restore=1 是**一次性**意图：消费后立刻从 URL 抹掉，否则刷新页面会重复续跑。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const workbench = readFileSync(resolve(process.cwd(), 'src/views/workbench/index.vue'), 'utf8')
const sidebar = readFileSync(resolve(process.cwd(), 'src/layouts/WorkbenchSidebar.vue'), 'utf8')
const agentRs = readFileSync(resolve(process.cwd(), 'src-tauri/src/agent.rs'), 'utf8')

describe('--restore 下发链路', () => {
  it('Rust 的 cli_flags 只放行 -- 前缀（裸 flag 不会被吞）', () => {
    expect(agentRs).toMatch(/for flag in options\.cli_flags[\s\S]{0,300}starts_with\("--"\)/)
  })

  it('仅在用户显式勾选且确有会话可恢复时下发 --restore', () => {
    // 两个条件缺一不可：没有 resumeId 时 --restore 无意义，新会话更不能带
    expect(workbench).toMatch(
      /cliFlags: options\.restoreInterrupted && options\.resumeId \? \['--restore'\] : undefined/,
    )
  })

  it('restore 是路由上的一次性意图：消费后立刻从 URL 抹掉', () => {
    // 不抹掉的话刷新页面会再次续跑一回（重复费用）
    expect(workbench).toMatch(/const wantsRestore = restore === '1'/)
    const wipeAt = workbench.indexOf('const wantsRestore = restore')
    const replaceAt = workbench.indexOf('router.replace', wipeAt)
    expect(replaceAt).toBeGreaterThan(wipeAt)
    // 抹掉后不得把 restore 写回 query
    const replaceLine = workbench.slice(replaceAt, workbench.indexOf(')', replaceAt))
    expect(replaceLine).not.toContain('restore')
  })

  it('菜单入口先二次确认（会重新产生模型费用）', () => {
    expect(sidebar).toMatch(/case 'restore':[\s\S]{0,200}restoreInterruptedSession/)
    const fn = sidebar.indexOf('async function restoreInterruptedSession')
    expect(fn).toBeGreaterThan(-1)
    const body = sidebar.slice(fn, sidebar.indexOf('\n}', fn))
    expect(body).toContain('confirmDialog')
    // 确认之后才带 restore=1 跳工作台
    expect(body).toMatch(/if \(!confirmed\) return[\s\S]{0,300}restore: '1'/)
  })
})