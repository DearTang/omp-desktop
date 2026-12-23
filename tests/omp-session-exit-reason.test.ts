import { describe, expect, it } from 'vitest'
import {
  classifyOmpExit,
  errorLine,
  fallbackExitDetail,
  firstLine,
  pickRetryModel,
  pickSessionFallback,
  restoreFailedModel,
} from '@/services/omp/session-exit-reason'
import { stdinDisconnectNotice } from '@/services/omp/omp-compat'

/**
 * 真实 stderr 样本：omp 18.3.2 经 cmd /C 启动时的 fatal 输出。
 * 首行是 Bun 打印的 Bun.stdin 实现源码（readable-stream 的 _stream_readable.js 首行），
 * 正是它被误当成「退出原因」展示给了用户。
 */
const ENOTCONN_STDERR = `1 | (function (stream, autoAllocateChunkSize) {"use strict";
              ^
ENOTCONN: socket is not connected, open
 syscall: "open",
   errno: -107,
    code: "ENOTCONN"

      at R8e (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:48355:4381)
      at lB (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:48398:70)`

/**
 * 真实 stderr 样本：omp 18.12.6 `--resume` 一个记录模型为 stepFun/step-5-preview 的会话。
 * Bun 先打数行源码帧，真正的 `error:` 在最后（2026-10-22 实测）。
 */
const RESTORE_MODEL_STDERR = `34242 | del _make_archive
34243 | \`;var Bxs=()=>{};function _Br(e,t){if(e==="*")return;return e===void 0?t:qn(e,t)}async function Mid(e,t){let n=e<MASK>t??Pid;switch(e<MASK>n){case"projects":return kxs(n);case"sessions":return Cxs(_Br(e<MASK>t,t),n);case"session":return Ixs(e<MASK>h(".jsonl")?qn(e.id,t):e.id,n);case"prompts":return _xs(e<MASK>y,_Br(e<MASK>t,t),n);case"recaps":return Pxs(_Br(e<MASK>t,t),n)}}function Oid(e){let t=Hxs(e);if(t instanceof q<MASK>s)return;switch(t<MASK>n){case"projects":return"a<MASK>s()";case"session":return\`a<MASK>n(\${t.id})\`;case"prompts":if(t<MASK>y)return\`a<MASK>h(\${J<MASK>y(t<MASK>y)})\`;return\`a<MASK>s()\`;case"sessions":case"recaps":return\`a<MASK>s(\${t<MASK>n})\`}}}}
error: Could not restore model stepFun/step-5-preview
      at ood (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:34247:20356)
      at processTicksAndRejections (native:7:39)`

describe('classifyOmpExit', () => {
  it('识别 stdin 通道断开', () => {
    expect(classifyOmpExit(ENOTCONN_STDERR)).toBe('stdin-disconnected')
  })

  it('识别 readPipedInput 等待输入的诊断文案', () => {
    expect(classifyOmpExit('Reading prompt from piped stdin (waiting for EOF)')).toBe('stdin-disconnected')
  })

  it('识别模型与会话缺失', () => {
    expect(classifyOmpExit('Error: Model "deepseek-v4.1-flash" not found')).toBe('model-not-found')
    expect(classifyOmpExit('Error: Session "01a0d240" not found')).toBe('session-not-found')
  })

  it('识别「恢复会话时模型已不存在」：与 --model 不存在的兜底路径不同', () => {
    // 真实样本（omp 18.10.3）：不传 --model 恢复一个记录模型已被删掉的会话时进程退出
    const stderr = [
      'error: Could not restore model zcode-plan/glm-5.3-flash',
      '      at nqu (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:35606:19367)',
    ].join('\n')
    expect(classifyOmpExit(stderr)).toBe('session-model-missing')
    // 与 model-not-found 是两类：前者清本地默认模型、后者改用默认模型重开
    expect(classifyOmpExit('Error: Model "x/y" not found')).not.toBe('session-model-missing')
  })

  it('stdin 断开优先于「恢复模型失败」', () => {
    const mixed = 'error: Could not restore model a/b\n' + ENOTCONN_STDERR
    expect(classifyOmpExit(mixed)).toBe('stdin-disconnected')
  })

  it('stdin 断开优先于其它原因：18.3.2 是在读 stdin 时就抛了，参数根本没解析', () => {
    const mixed = 'Model "x" not found\n' + ENOTCONN_STDERR
    expect(classifyOmpExit(mixed)).toBe('stdin-disconnected')
  })

  it('未知原因与空输入返回 null（调用方回落到首行摘要）', () => {
    expect(classifyOmpExit('')).toBeNull()
    expect(classifyOmpExit('some unrelated failure')).toBeNull()
  })

  it('识别未安装 omp：cmd 的中英文报错（中文依赖 Rust 侧 GBK 解码）', () => {
    expect(classifyOmpExit("'omp' 不是内部或外部命令，也不是可运行的程序\r\n")).toBe('omp-not-installed')
    expect(classifyOmpExit("'omp' is not recognized as an internal or external command\r\n")).toBe(
      'omp-not-installed',
    )
  })

  it('「命令找不到」只认 cmd 原话：模型缺失等无关报错不能被误判成未安装', () => {
    // 宽松正则（not found.*command）会把这条匹配成 omp-not-installed，
    // 于是真因（模型不存在）被「去安装 omp」的引导盖掉。
    expect(classifyOmpExit('Error: Model "deepseek-v4.1-flash" not found, run --help for command list')).toBe(
      'model-not-found',
    )
    expect(classifyOmpExit('Error: Session "01a0d240" not found; check the command argument')).toBe(
      'session-not-found',
    )
  })

  it('识别 Bun 运行时过旧（npm 渠道 + 系统 bun 低于 engines 要求）', () => {
    expect(classifyOmpExit('Bun runtime must be >= 1.3.14 (found v1.3.13). Please upgrade: bun upgrade')).toBe(
      'runtime-outdated',
    )
  })

  it('环境故障压过模型类原因：进程没跑到参数解析，解法是引导不是重试', () => {
    const mixed = 'Model "x" not found\n' + 'Bun runtime must be >= 1.3.14 (found v1.3.13)'
    expect(classifyOmpExit(mixed)).toBe('runtime-outdated')
  })
})

describe('fallbackExitDetail', () => {
  it('取首个非空行', () => {
    expect(firstLine('\n\n  boom  \nsecond')).toBe('boom')
  })

  it('空 stderr 没有摘要', () => {
    expect(fallbackExitDetail('')).toBe('')
    expect(fallbackExitDetail('\n  \n')).toBe('')
  })

  it('超长首行截断，避免 toast 被撑爆', () => {
    const long = 'x'.repeat(500)
    const detail = fallbackExitDetail(long)
    expect(detail.length).toBeLessThan(long.length)
    expect(detail.endsWith('…')).toBe(true)
  })

  it('Bun 源码帧后面的真错误行才是退出原因（2026-10-22 实测样本）', () => {
    // 回归：stderr 首行是 Bun 打的源码帧 `34242 | del _make_archive`，
    // 按首行给用户看就是把一段运行时源码当退出原因
    expect(fallbackExitDetail(RESTORE_MODEL_STDERR)).toBe('Could not restore model stepFun/step-5-preview')
  })
})

describe('errorLine', () => {
  it('取到的 error 行不带 `error:` 前缀', () => {
    expect(errorLine('error: boom\n  at x')).toBe('boom')
  })

  it('没有 error 行时回落首行（老版本 omp / 别的失败形态）', () => {
    expect(errorLine('boom\nat x')).toBe('boom')
    expect(errorLine('')).toBe('')
  })

  it('回落也跳过 Bun 源码帧：错误行换形态（不带 error: 前缀）时不给用户看 JS', () => {
    // 修前：回落走裸首行，拿到 `34242 | del _make_archive`
    const stderr = `34242 | del _make_archive
34243 | \`;var Bxs=()=>{};\`
boom: something broke
      at ood (cli.js:1:2)`
    expect(errorLine(stderr)).toBe('boom: something broke')
  })

  it('只剩 hook 信息行时没有退出原因：那是扩展日志，不是进程死因', () => {
    // 实测：omp 19.4.9 因 RPC 输出 spool 超 128MiB 自行 exit(1)，stderr 只有 mem0 hook
    // 的 console.error；修前弹窗文案是「会话进程已退出（code 1）：[mem0-bridge] recall 注入 4 条」
    const stderr = '[mem0-bridge] recall 注入 4 条\n'
    expect(errorLine(stderr)).toBe('')
    expect(fallbackExitDetail(stderr)).toBe('')
  })

  it('hook 信息行在前、真错误在后：取真错误', () => {
    const stderr = '[mem0-bridge] recall 注入 4 条\nerror: RPC output spool limit exceeded'
    expect(errorLine(stderr)).toBe('RPC output spool limit exceeded')
  })

  it('hook 错误行与带方括号的扩展错误不会被当成普通日志过滤', () => {
    expect(errorLine('[error] RPC output spool limit exceeded')).toBe('[error] RPC output spool limit exceeded')
    expect(errorLine('[warn] upstream disconnected')).toBe('[warn] upstream disconnected')
    expect(errorLine('[ollama] connect ECONNREFUSED')).toBe('[ollama] connect ECONNREFUSED')
  })

  it('hook 行里的 TypeError / unhandledRejection 也算错误原因', () => {
    expect(errorLine('[ext] TypeError: cannot read properties of undefined')).toBe(
      '[ext] TypeError: cannot read properties of undefined',
    )
    expect(errorLine('[ext] unhandledRejection: boom')).toBe('[ext] unhandledRejection: boom')
  })

  it('过滤只跳过 hook 行，不吞后续的普通错误文本', () => {
    const stderr = '[mem0-bridge] recall 注入 4 条\nsome unrelated failure'
    expect(errorLine(stderr)).toBe('some unrelated failure')
  })

  it('MCP 启动失败块不冒充退出原因（非致命日志）', () => {
    // 实测 omp 19.8.11 因 RPC 输出 spool 溢出 exit(1)，stderr 里只有 obsidian MCP
    // 的 STARTUP_FAILED 诊断块；整块过滤后回落通用退出文案，而不是显示 MCP 报错
    const block = [
      'MCP tool load failed: MCP subprocess exited with code 1 before responding',
      'obsidian-mcp: error [STARTUP_FAILED]',
      '',
      'Problem: Obsidian MCP could not start.',
      '',
      'Detected: Another process is modifying this vault. Try again shortly.',
      '',
      'Fix:',
      '  Review the detected error and correct the configured vault or command.',
      "  Run the same vault configuration with 'doctor' to validate it outside the MCP client.",
      '',
      'More help: https://github.com/StevenStavrakis/obsidian-mcp/blob/v2-next/MIGRATING.md#diagnostic-reference',
    ].join('\n')
    expect(errorLine(block)).toBe('')
    expect(fallbackExitDetail(block)).toBe('')
    // 块前还有真正的错误时保留它
    expect(errorLine('error: RPC output spool limit exceeded\n' + block)).toBe('RPC output spool limit exceeded')
  })
})

describe('restoreFailedModel', () => {
  it('取回会话记录的模型名：omp 自己认它，显式塞进 --model 即可绕过', () => {
    // 实测：`--resume <id>` 必退，`--resume <id> --model stepFun/step-5-preview` 正常起 RPC
    expect(restoreFailedModel(RESTORE_MODEL_STDERR)).toBe('stepFun/step-5-preview')
  })

  it('stderr 里没有该错误时返回空串（调用方照旧走全局默认）', () => {
    expect(restoreFailedModel('error: something else')).toBe('')
    expect(restoreFailedModel('')).toBe('')
  })

  it('尾行被 64KB 截断：正则分不出残片与完整名（形态相同），校验在调用方', () => {
    // `stepFun/step-5-prev` 与完整名形态一致，本层只能做到「不抓路径残片」；
    // 「这个模型真的存在吗」由调用方对照模型目录判断（见 workbench 分支）。
    // 这里只断言：残片仍会被取出（调用方负责否掉它），而不是静默变成空串——
    // 空串会让「有默认模型」的场景也走不到重试。
    expect(restoreFailedModel('error: Could not restore model stepFun/step-5-prev')).toBe('stepFun/step-5-prev')
  })

  it('堆栈里的路径残片不会被当成模型名（必须带 provider/id 两段）', () => {
    expect(restoreFailedModel('error: Could not restore model at cli.js:34247:20356')).toBe('')
    expect(restoreFailedModel('error: Could not restore model G:\\npmRepo\\node_modules')).toBe('')
  })

  it('带子路径的模型 id（openrouter 形态）也能完整取回', () => {
    const stderr = 'error: Could not restore model openRouter/inclusionai/ling-3.1-flash\n  at x'
    expect(restoreFailedModel(stderr)).toBe('openRouter/inclusionai/ling-3.1-flash')
  })
})

describe('pickRetryModel', () => {
  it('pending 与 recorded 相同：跳过 pending，改用全局默认', () => {
    // 修前：pending 优先，而它正是本次 restore 失败报出来的模型，原样再试必再失败
    expect(pickRetryModel({ pendingModel: 'stepFun/step-5-preview', fallback: 'zhipu/glm-5.3', recorded: 'stepFun/step-5-preview' })).toBe(
      'zhipu/glm-5.3',
    )
  })

  it('pending 与 recorded 不同：pending 优先（用户明确要求的改写）', () => {
    expect(pickRetryModel({ pendingModel: 'minimax/M3', fallback: 'zhipu/glm-5.3', recorded: 'stepFun/step-5-preview' })).toBe('minimax/M3')
  })

  it('没有 pending：全局默认优先于 recorded', () => {
    expect(pickRetryModel({ fallback: 'zhipu/glm-5.3', recorded: 'stepFun/step-5-preview' })).toBe('zhipu/glm-5.3')
    expect(pickRetryModel({ pendingModel: '', fallback: 'zhipu/glm-5.3', recorded: 'stepFun/step-5-preview' })).toBe('zhipu/glm-5.3')
  })

  it('没有默认模型：用 stderr 里报出来的那个（omp 自己认它）', () => {
    expect(pickRetryModel({ fallback: '', recorded: 'stepFun/step-5-preview' })).toBe('stepFun/step-5-preview')
  })

  it('三者全空：返回空串（调用方据此提示用户去设置里挑模型）', () => {
    expect(pickRetryModel({ fallback: '', recorded: '' })).toBe('')
    expect(pickRetryModel({ pendingModel: 'a/b', fallback: '', recorded: '' })).toBe('a/b')
  })
})

describe('pickSessionFallback', () => {
  const base = { fallbackModel: 'zhipu/glm-5.3', usableRecorded: 'stepFun/step-5-preview' }

  it('按失败原因选对应回退', () => {
    expect(pickSessionFallback({ ...base, reason: 'model-not-found', tried: new Set() })).toBe('model')
    expect(pickSessionFallback({ ...base, reason: 'session-model-missing', tried: new Set() })).toBe('session-model')
    expect(pickSessionFallback({ ...base, reason: 'session-not-found', tried: new Set() })).toBe('resume')
  })

  it('链内已用过的回退不再触发（防无限重启）', () => {
    expect(pickSessionFallback({ ...base, reason: 'model-not-found', tried: new Set(['model']) })).toBeNull()
    expect(pickSessionFallback({ ...base, reason: 'session-model-missing', tried: new Set(['session-model']) })).toBeNull()
    expect(pickSessionFallback({ ...base, reason: 'session-not-found', tried: new Set(['resume']) })).toBeNull()
  })

  it('会话模型没能还原又没有可回退的模型：不重试（让用户去设置里挑）', () => {
    expect(
      pickSessionFallback({
        reason: 'session-model-missing',
        tried: new Set(),
        fallbackModel: '',
        usableRecorded: '',
      }),
    ).toBeNull()
  })

  it('没有默认模型但 stderr 里那个模型可用：照样重试（omp 自己认它）', () => {
    expect(
      pickSessionFallback({
        reason: 'session-model-missing',
        tried: new Set(),
        fallbackModel: '',
        usableRecorded: 'stepFun/step-5-preview',
      }),
    ).toBe('session-model')
  })

  it('未识别的失败原因没有回退（直接报错给用户）', () => {
    expect(pickSessionFallback({ ...base, reason: null, tried: new Set() })).toBeNull()
    expect(pickSessionFallback({ ...base, reason: 'stdin-disconnected', tried: new Set() })).toBeNull()
  })
})

describe('stdinDisconnectNotice', () => {
  it('只回传版本号，不给「版本过新、可回退」的引导', () => {
    // 版本守卫已整体删除：上界是手工常量，应用内更新一次 omp 就必然过期并误报
    // （18.3.5 > 18.3.4 时横幅常驻，而 18.3.4 恰恰是刚跑过会话的版本），
    // 且「回退到 18.3.4」对已在该版本上正常使用的用户是纯噪音。
    // 故障真因是应用自己接管管道时断了 stdin，与版本无关，见 omp-compat.ts 文件头。
    expect(stdinDisconnectNotice('18.3.5')).toEqual({ version: '18.3.5' })
  })

  it('版本探测失败时回传空串，由调用方翻成「未知版本」', () => {
    for (const raw of ['', '   ']) {
      expect(stdinDisconnectNotice(raw)).toEqual({ version: '' })
    }
  })

  it('不再暴露 known / outOfRange 字段', () => {
    const notice = stdinDisconnectNotice('99.0.0')
    expect(notice).not.toHaveProperty('known')
    expect(notice).not.toHaveProperty('outOfRange')
  })
})
