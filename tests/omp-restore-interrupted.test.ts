/**
 * 「继续上次中断的工作」的接线契约。
 *
 * 这条链路上有三个会静默失效的环节，各自留一个断言：
 * 1. **绝不能下发 `--restore`**：引擎在 `--mode`（含 `--mode rpc`）下硬拒该 flag
 *    （cli/args.ts 的 validateRestoreLaunch：「--restore requires an interactive
 *    terminal (not --print or --mode)」），桌面端带它必定启动即退（exit 2）。
 *    且 RPC 协议没有 restore 命令，该 flag 的语义在 RPC 下拿不到。
 * 2. **只在显式意图 + 有 resumeId 时续跑**。续跑会重新跑那一回合（产生费用），
 *    所以普通恢复路径默认绝不能触发。
 * 3. restore=1 是**一次性**意图：消费后立刻从 URL 抹掉，否则刷新页面会重复续跑。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const workbench = readFileSync(resolve(process.cwd(), 'src/views/workbench/index.vue'), 'utf8')
const sessions = readFileSync(resolve(process.cwd(), 'src/views/workbench/components/use-workbench-sessions.ts'), 'utf8')
const sidebar = readFileSync(resolve(process.cwd(), 'src/layouts/WorkbenchSidebar.vue'), 'utf8')

describe('继续上次中断的工作', () => {
  it('不下发 --restore：引擎在 --mode 下硬拒，RPC 协议也没有该命令', () => {
    // 只看代码行（注释里会提到这个 flag 作为原因说明）
    const codeLines = sessions
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'))
      .join('\n')
    expect(codeLines).not.toMatch(/--restore/)
    // 工作台不再透传任何 cliFlags（--restore 是它唯一的用途；
    // 其余 --no-session 之类的 flag 由内部会话自己传，不走这里）
    expect(codeLines).not.toMatch(/cliFlags:/)
  })

  it('续跑走 RPC /retry，且只在显式意图 + 有 resumeId 时触发', () => {
    expect(sessions).toMatch(
      /if \(options\.restoreInterrupted && options\.resumeId\)[\s\S]{0,300}continueInterruptedTurn/,
    )
  })

  it('续跑在初始加载完成后才下发（历史没到位时重试会作用在错误上下文上）', () => {
    const call = sessions.indexOf('continueInterruptedTurn(session)')
    expect(call).toBeGreaterThan(-1)
    // 必须挂在 initialLoad 之后
    expect(sessions.slice(Math.max(0, call - 200), call)).toMatch(/initialLoad\.then\(/)
  })

  it('引擎说没有可重试回合时要如实告知，不能静默', () => {
    const fn = sessions.indexOf('async function continueInterruptedTurn')
    expect(fn).toBeGreaterThan(-1)
    const body = sessions.slice(fn, sessions.indexOf('\n}', fn))
    expect(body).toMatch(/if \(!started\)/)
    expect(body).toContain('restoreNothingToResume')
  })

  it('restore 是路由上的一次性意图：消费后立刻从 URL 抹掉', () => {
    // 不抹掉的话刷新页面会再次续跑一回（重复费用）
    expect(sessions).toMatch(/const wantsRestore = restore === '1'/)
    const wipeAt = sessions.indexOf('const wantsRestore = restore')
    const replaceAt = sessions.indexOf('router.replace', wipeAt)
    expect(replaceAt).toBeGreaterThan(wipeAt)
    // 抹掉后不得把 restore 写回 query
    const replaceLine = sessions.slice(replaceAt, sessions.indexOf(')', replaceAt))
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

describe('模型回退熔断粒度', () => {
  it('熔断按打开链（options.fallbackTried），不按 taskId 永久记', () => {
    // 按 taskId 永久熔断会让同一会话第二次被打开时不再尝试回退
    expect(sessions).not.toMatch(/sessionModelFallbackTried/)
    expect(sessions).not.toMatch(/resumeFallbackTried/)
    expect(sessions).not.toMatch(/modelFallbackTried/)
  })

  it('三个回退分支都按 kind 记账并把记账传给下一跳', () => {
    // 决策在纯函数 pickSessionFallback 里（见 session-exit-reason.ts），
    // 这里断言的是「调用方把记账传下去了」——否则链内第二次失败会再递归一次（无限重启）
    for (const kind of ['model', 'session-model', 'resume']) {
      expect(sessions).toMatch(new RegExp(`tried\\.add\\('${kind}'\\)`))
    }
    expect(sessions).toMatch(/fallbackTried: tried/)
  })
})
