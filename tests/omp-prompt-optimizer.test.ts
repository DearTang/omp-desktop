/**
 * 提示词优化的防护条件（用实测暴露的失败模式反向锁定）：
 * 1. **斜杠命令必须被拦下**——命令靠首个 token 识别，改写成散文后 omp 不再当命令执行，
 *    用户在 /compact 上点优化会拿到一段废文本（实测输出是一段 500 字的散文指令）；
 * 2. **模型复述指令属失败**——极短输入（如「优化一下」）实测会返回「请优化以下提示词…」
 *    的元话语，若当正文返回，用户拿到的是指令而不是改写结果；
 * 3. **指令必须含反编造与长度约束**——实测默认指令会诱导模型编出 React、具体目录、
 *    以及原文没有的「99+ 上限」等事实，也会把真实 60s 超时写成「如 5 秒」；
 * 4. **语言锚点独立成条**——输出语言注入没有接进优化器会话，「保持原语言」是唯一锚点，
 *    实测它单独出现时守不住（英文输入被翻成中文），所以要能断言它确实进了提示词。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8')

// 模块级可变状态：用 vi.hoisted 保证 mock 工厂与用例看到同一份
const h = vi.hoisted(() => ({
  reply: '',
  prompts: [] as string[],
  disposed: 0,
  startArgs: null as Record<string, unknown> | null,
}))

vi.mock('@/services/omp/rpc-client', () => ({
  OmpSession: class {
    state = {
      messages: [] as Array<{ role: string; text: string; streaming: boolean }>,
      status: { streaming: false, exited: false, sessionId: 'sid' },
    }
    async start(options: Record<string, unknown>) {
      h.startArgs = options
    }
    async prompt(message: string) {
      h.prompts.push(message)
      this.state.messages.push({ role: 'assistant', text: h.reply, streaming: false })
    }
    dispose() {
      h.disposed += 1
    }
  },
}))

let optimizePrompt: typeof import('@/services/omp/prompt-optimizer').optimizePrompt

beforeEach(async () => {
  h.reply = ''
  h.prompts.length = 0
  h.disposed = 0
  h.startArgs = null
  ;({ optimizePrompt } = await import('@/services/omp/prompt-optimizer'))
})

describe('optimizePrompt 的防护', () => {
  it('把反编造、长度纪律与语言锚点都写进提示词', async () => {
    h.reply = '改写后的提示词'
    await optimizePrompt('帮我把侧栏红点修一下', { projectType: 'dev' })

    const sent = h.prompts.join('\n')
    // 反编造：禁止凭空补技术栈/路径/数值
    expect(sent).toMatch(/禁止编造|Never invent/)
    // 长度纪律：约束篇幅倍数
    expect(sent).toMatch(/1~3 倍|1x–3x/)
    // 语言锚点独立成条
    expect(sent).toMatch(/输出语言必须与原文完全一致|output language must exactly match/)
    // 原文必须在场
    expect(sent).toContain('帮我把侧栏红点修一下')
  })

  it('场景提示不再要求模型补充它不知道的字段', async () => {
    h.reply = '改写后的提示词'
    await optimizePrompt('修一下侧栏', { projectType: 'dev' })
    const sent = h.prompts.join('\n')
    // 旧措辞「补充技术栈、边界条件与验收标准」是编造的直接诱因
    expect(sent).not.toContain('补充技术栈')
    expect(sent).not.toContain('Enrich the tech stack')
  })

  it('模型复述指令时报失败，不把元话语当正文返回', async () => {
    h.reply = '请优化以下提示词，使其更清晰、具体、可执行。\n\n# 背景\n- 场景：软件开发项目'
    await expect(optimizePrompt('优化一下', { projectType: 'dev' })).rejects.toThrow()
  })

  it('英文元模板同样被拦下', async () => {
    h.reply = "Here's how to write a better prompt:\n\n1. State the goal\n2. Add context"
    await expect(optimizePrompt('fix the red dot', {})).rejects.toThrow()
  })

  it('「优化后的提示词：」是标签，剥掉后正文照常返回', async () => {
    // 实测形态：标签行后面跟的是可用的改写结果，不该整条判失败
    h.reply = '优化后的提示词：\n\n修复侧栏失败红点的显示问题。\n\n- 排查方向：先定位状态来源'
    const result = await optimizePrompt('修下侧栏红点', { projectType: 'dev' })
    expect(result.startsWith('优化后的提示词')).toBe(false)
    expect(result).toContain('修复侧栏失败红点的显示问题')
  })

  it('英文标签同样被剥掉', async () => {
    h.reply = 'Rewritten prompt:\n\nFix the red dot in the sidebar.'
    await expect(optimizePrompt('fix red dot', {})).resolves.toBe('Fix the red dot in the sidebar.')
  })

  it('正常改写结果照常返回并剥掉包裹', async () => {
    h.reply = '```\n修复侧栏失败红点的显示问题\n```'
    await expect(optimizePrompt('修下红点', {})).resolves.toBe('修复侧栏失败红点的显示问题')
  })

  it('无论成败都回收一次性会话', async () => {
    h.reply = '正常结果'
    await optimizePrompt('随便', {})
    expect(h.disposed).toBe(1)

    h.reply = '请优化以下提示词'
    await expect(optimizePrompt('随便', {})).rejects.toThrow()
    expect(h.disposed).toBe(2)
  })
})

describe('优化入口拦斜杠命令', () => {
  const extras = read('src/views/workbench/components/composer-extras.ts')
  const composer = read('src/views/workbench/components/ComposerBar.vue')
  const workbench = read('src/views/workbench/index.vue')

  it('服务层短路（两处入口共用它，拦一次即全覆盖）', () => {
    const at = extras.indexOf('async function optimizeDraft')
    expect(at).toBeGreaterThan(-1)
    const body = extras.slice(at, extras.indexOf('function restoreOriginal', at))
    expect(body).toMatch(/text\.startsWith\('\/'\)/)
    // 短路必须在起会话之前，否则仍会白跑一次 omp 冷启动
    expect(body.indexOf("startsWith('/')")).toBeLessThan(body.indexOf('optimizing.value = true'))
  })

  it('两个按钮都按斜杠前缀置灰', () => {
    expect(composer).toMatch(/:disabled="[^"]*draft\.trimStart\(\)\.startsWith\('\/'\)/)
    expect(workbench).toMatch(/:disabled="[^"]*welcomeDraft\.trimStart\(\)\.startsWith\('\/'\)/)
  })
})
