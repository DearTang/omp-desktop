/**
 * 事件白名单契约测试。
 *
 * **背景。** omp 从 18.4.5 起支持 `set_event_filter`，我们用它只放行真正消费的会话
 * 事件类型。这个过滤的失败模式是**静默的**：某个事件类型被漏加进白名单，omp 就不再
 * 下发它，界面表现为「该功能凭空失效」而不是报错——没有堆栈、没有失败帧可循。
 *
 * 所以本测试扫描源码，把「客户端会判断的帧类型」与「白名单 + 控制帧两张表」对齐：
 * 任何一处判断了某类型却没归类，测试即失败并点名该类型与出处。
 *
 * 与 `tests/ui-accessibility-contract.test.ts` 一致，按**内容特征**而非行号断言
 * （并发会话插入几行就会打飞按行号的清单）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CONTROL_FRAME_TYPES, SESSION_EVENT_ALLOWLIST } from '../src/services/omp/session-events'

const ROOT = process.cwd()
const read = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8')

const TRANSCRIPT = 'src/services/omp/transcript.ts'
const RPC_CLIENT = 'src/services/omp/rpc-client.ts'
const SESSION_EVENTS = 'src/services/omp/session-events.ts'

/** 从 transcript.ts 的 applyFrame switch 提取 `case 'x':` 字面量 */
function caseLiterals(source: string): string[] {
  const found = new Set<string>()
  for (const match of source.matchAll(/^\s*case '([a-z0-9_]+)':/gm)) found.add(match[1])
  return [...found]
}

/**
 * 从 rpc-client.ts 提取 `frame.type === 'x'` / `frame.type !== 'x'` 比较的字面量。
 *
 * **必须同时覆盖 `!==`**：漏掉它就是一个静默的洞——用否定式判断的帧类型
 * （如 `if (frame.type !== 'tool_execution_end') return`）不会被扫描到，
 * 将来新增一个 `!==` 判断的事件类型就会绕过白名单归类检查。
 */
function frameTypeLiterals(source: string): string[] {
  const found = new Set<string>()
  for (const match of source.matchAll(/frame\.type\s*(?:===|!==)\s*'([a-z0-9_]+)'/g)) found.add(match[1])
  return [...found]
}

describe('事件白名单契约', () => {
  const allowlist = new Set<string>(SESSION_EVENT_ALLOWLIST)
  const control = new Set<string>(CONTROL_FRAME_TYPES)
  const known = new Set<string>([...allowlist, ...control])

  it('两张表互不相交（同一类型只能归一类）', () => {
    const overlap = [...allowlist].filter((type) => control.has(type))
    expect(overlap, '同一类型同时出现在会话事件白名单与控制帧清单里').toEqual([])
  })

  it('白名单内没有重复项', () => {
    const seen = new Set<string>()
    const dupes: string[] = []
    for (const type of SESSION_EVENT_ALLOWLIST) {
      if (seen.has(type)) dupes.push(type)
      seen.add(type)
    }
    expect(dupes, 'SESSION_EVENT_ALLOWLIST 存在重复条目').toEqual([])
  })

  it('applyFrame 的每个 case 都已归类（漏归类 = omp 侧被静默过滤）', () => {
    const literals = caseLiterals(read(TRANSCRIPT))
    expect(literals.length, 'transcript.ts 的 case 提取结果为空，正则或文件结构已变').toBeGreaterThan(15)
    const unclassified = literals.filter((type) => !known.has(type))
    expect(
      unclassified,
      `以下事件类型在 applyFrame 里被处理，却既不在 SESSION_EVENT_ALLOWLIST 也不在 CONTROL_FRAME_TYPES：${unclassified.join(', ')}。` +
        '若它是会话事件，必须加进白名单（否则 omp 不会下发它）；若是控制帧，加进控制帧清单。',
    ).toEqual([])
  })

  it('onFrame 里比较的每个 frame.type 都已归类', () => {
    const literals = frameTypeLiterals(read(RPC_CLIENT))
    expect(literals.length, 'rpc-client.ts 的 frame.type 提取结果为空，正则或文件结构已变').toBeGreaterThan(5)
    const unclassified = literals.filter((type) => !known.has(type))
    expect(
      unclassified,
      `以下帧类型在 rpc-client.onFrame 里被判断，却未归类：${unclassified.join(', ')}。`,
    ).toEqual([])
  })

  it('关键控制帧必须在册（它们绕过过滤，漏登记会让后来者误以为需要加白名单）', () => {
    // extension_ui_request 尤其重要：OAuth 登录与工具确认弹窗全靠它
    for (const type of [
      'ready',
      'response',
      'rpc_chunk',
      'extension_ui_request',
      'prompt_result',
      'session_settled',
      'command_output',
      'subagent_lifecycle',
      'subagent_progress',
    ]) {
      expect(control.has(type), `${type} 应在 CONTROL_FRAME_TYPES 中`).toBe(true)
    }
  })

  it('messageUpdates 档位与 Rust 侧合流器实现一致', () => {
    // 'delta' 会让 omp 把 message_update.message 收缩为 {role} 并去掉 partial，
    // 而 Rust 的 MessageUpdateCoalescer 是「取最新一帧」（依赖每帧累积全文）。
    // 两者必须同步改；该断言确保不会有人在没动 Rust 的情况下单独切档。
    const source = read(SESSION_EVENTS)
    expect(source).toContain("MESSAGE_UPDATES_MODE: 'full' | 'delta' = 'full'")

    // 断言「取最新一帧」这一**行为**的结构标记，而不是泛泛的常量名：
    // 合流器的语义靠 `*held = line.to_string()`（后到覆盖先到）实现，
    // 若被改成拼接增量（delta 版），这一行必然消失。
    const rust = read('src-tauri/src/agent.rs')
    expect(rust, 'Rust 侧合流器已不是「最新一帧」语义；切 delta 前必须同步改这里').toContain(
      '*held = line.to_string()',
    )
    expect(rust).toContain('struct MessageUpdateCoalescer')
    expect(rust).toContain('fn flush')
  })
})
