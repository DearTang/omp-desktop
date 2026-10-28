/**
 * 供应商展示名的统一口径（`utils/provider-name.ts`）。
 *
 * 这个模块是全应用唯一的供应商命名来源：模型选择器一级 / 触发按钮、
 * 用量统计的供应商行、模型管理页的卡片、压缩阈值弹窗、自动切换规则
 * 都走它。以前每处各写一份兜底，同一家在不同界面一个叫 id 一个叫别名。
 *
 * 锁三件事：
 * 1. models.yml 里的**别名优先**（`minimax-wu` → `minimax-code-wu`），
 *    且别名与 id 相同 = 没起别名（Rust 落盘时会把空 alias 补成 id）；
 * 2. 已知的内置 / 派生 provider 走**品牌名**（大小写不敏感：`openRouter`）；
 * 3. 用户自己的供应商没起别名时**原样显示 id**，不按前缀猜成别家
 *    （`zhipu-wu` 不是「智谱 GLM」）。
 */
import { describe, expect, it } from 'vitest'
import { providerBrandName, providerDisplayName, selectorDisplayName } from '@/utils/provider-name'

describe('供应商展示名：别名优先', () => {
  it('models.yml 里的别名压过品牌名', () => {
    expect(providerDisplayName('minimax-wu', { 'minimax-wu': 'minimax-code-wu' })).toBe('minimax-code-wu')
  })

  it('别名与 id 相同 = 没起别名，按品牌名走', () => {
    // Rust 落盘时空 alias 会补成 id（models.rs 的「alias 缺省 = id」）
    expect(providerDisplayName('zhipu', { zhipu: 'zhipu' })).toBe('智谱 GLM')
  })

  it('没传别名表时按品牌名 → 原始 id 回落', () => {
    expect(providerDisplayName('zhipu')).toBe('智谱 GLM')
    expect(providerDisplayName('wu-gateway')).toBe('wu-gateway')
  })

  it('用户在 models.yml 里有这家但没起别名时原样显示 id（不按前缀猜品牌）', () => {
    expect(providerDisplayName('zhipu-wu', { 'zhipu-wu': 'zhipu-wu' })).toBe('zhipu-wu')
    expect(providerDisplayName('my-openai-proxy', { 'my-openai-proxy': 'my-openai-proxy' })).toBe('my-openai-proxy')
  })

  it('未登记的 id 原样返回；空串与 unknown 返回空', () => {
    expect(providerDisplayName('my-private-gateway', {})).toBe('my-private-gateway')
    expect(providerDisplayName('')).toBe('')
    expect(providerDisplayName('unknown')).toBe('')
  })
})

describe('供应商展示名：品牌名', () => {
  it('已知内置 provider 走品牌名（大小写不敏感）', () => {
    expect(providerBrandName('openRouter')).toBe('OpenRouter')
    expect(providerBrandName('openrouter')).toBe('OpenRouter')
    expect(providerBrandName('minimax')).toBe('MiniMax')
    expect(providerBrandName('stepFun')).toBe('StepFun')
  })

  it('前缀归属取最长匹配（minimax-code 不被 minimax 抢走）', () => {
    expect(providerBrandName('minimax-code')).toBe('MiniMax Code')
    expect(providerBrandName('minimax-code-cn')).toBe('MiniMax Code')
    expect(providerBrandName('deepseek-v3')).toBe('DeepSeek')
  })

  it('认不出来的返回空串', () => {
    expect(providerBrandName('my-private-gateway')).toBe('')
    expect(providerBrandName('unknown')).toBe('')
  })
})

describe('选择器展示名', () => {
  it('只换供应商段，模型段原样', () => {
    expect(selectorDisplayName('minimax-wu/MiniMax-M3.1-Flash', { 'minimax-wu': 'minimax-code-wu' })).toBe(
      'minimax-code-wu/MiniMax-M3.1-Flash',
    )
    expect(selectorDisplayName('zhipu/glm-5.2')).toBe('智谱 GLM/glm-5.2')
  })

  it('裸 id（没有斜杠）原样返回', () => {
    expect(selectorDisplayName('glm-5.2')).toBe('glm-5.2')
    expect(selectorDisplayName('')).toBe('')
  })
})
