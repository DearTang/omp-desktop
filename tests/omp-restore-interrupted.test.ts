/**
 * 续跑（/retry）的接线契约。
 *
 * 这条链路上有几个会静默失效的环节，各自留一个断言：
 * 1. **绝不能下发 `--restore`**：引擎在 `--mode`（含 `--mode rpc`）下硬拒该 flag
 *    （cli/args.ts 的 validateRestoreLaunch：「--restore requires an interactive
 *    terminal (not --print or --mode)」），桌面端带它必定启动即退（exit 2）。
 *    且 RPC 协议没有 restore 命令，该 flag 的语义在 RPC 下拿不到。
 * 2. **只在显式意图 + 有 resumeId 时续跑**。续跑会重新跑那一回合（产生费用），
 *    所以普通恢复路径默认绝不能触发。
 * 3. 路由不再承载续跑意图：任何 URL 都能让引擎重跑一回合太危险，
 *    续跑只由卡死/异常恢复链路显式触发。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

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

  it('路由不再承载续跑意图：打开历史会话不会自动 /retry', () => {
    // 消费后抹掉 URL 只挡刷新；任何外链仍能带 restore=1 让引擎重跑一回合（重复费用）。
    // 续跑只保留给异常恢复链路，路由不再读这个参数。
    expect(sessions).not.toMatch(/restore === '1'/)
    expect(sessions).not.toMatch(/route\.query\.restore/)
    expect(sessions).not.toMatch(/wantsRestore/)
  })

  it('右键菜单不再提供「继续上次中断的工作」，改为「取消异常标识」', () => {
    // 用户可能只是想让红点消失：以前唯一的入口会重新产生模型费用，语义被误用。
    expect(sidebar).toContain("command: 'clearAbnormal'")
    expect(sidebar).not.toContain("case 'restore':")
    expect(sidebar).not.toContain('restoreInterruptedSession')
    expect(sidebar).toContain('clearTaskFailure')
  })

  it('续跑能力本身保留：卡死/异常恢复仍按 /retry 续跑', () => {
    expect(sessions).toMatch(/restartOptionsForTask\(task, sessionId, !request\.hadResponse\)/)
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
