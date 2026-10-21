/**
 * 帧质检纯函数测试：坏帧剔除阈值、整行异常回退、动态 keyframes 生成。
 * （analyzeSheetRows 依赖 canvas/Image，属视图运行时行为，不在单测覆盖内。）
 */
import { describe, expect, it } from 'vitest'
import { buildKeyframesCSS, pickGoodFrames } from '@/services/omp/pet-frames'

describe('pickGoodFrames', () => {
  it('剔除覆盖率远低于同行中位数的坏帧（角色出格/空白帧）', () => {
    // nezukocoder idle 实测形态：第 4、7 帧近乎空白，其余正常
    const coverage = [0.3, 0.32, 0.28, 0.01, 0.26, 0.31, 0.02, 0.25]
    expect(pickGoodFrames(coverage)).toEqual([0, 1, 2, 4, 5, 7])
  })

  it('全好帧时原样保留 8 帧', () => {
    const coverage = [0.3, 0.31, 0.29, 0.3, 0.32, 0.3, 0.28, 0.31]
    expect(pickGoodFrames(coverage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('整行几乎全空（状态行未绘制）回退全帧，不做臆测', () => {
    const coverage = [0, 0, 0.001, 0, 0, 0.002, 0, 0]
    expect(pickGoodFrames(coverage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('均匀偏低的行（整行半出格但一致）不剔帧——要剔的是"缺失帧"而非"小帧"', () => {
    // nezuko-q idle 形态：每帧都只露一半角色，覆盖率彼此接近
    const coverage = [0.15, 0.14, 0.16, 0.15, 0.13, 0.15, 0.14, 0.16]
    expect(pickGoodFrames(coverage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('剔除后只剩 1 帧时回退全帧（整行异常）', () => {
    const coverage = [0.3, 0, 0, 0, 0, 0, 0, 0]
    expect(pickGoodFrames(coverage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })
})

describe('buildKeyframesCSS', () => {
  const states = { idle: { row: 0 }, running: { row: 3 } }

  it('只为保留帧生成停靠点，段边界首尾相接且末段到 100%', () => {
    const css = buildKeyframesCSS(states, { 0: [0, 1, 2, 4, 5, 7], 3: [0, 1, 2, 3, 4, 5, 6, 7] }, 96)
    expect(css).toContain('@keyframes pet-kf-idle {')
    expect(css).toContain('@keyframes pet-kf-running {')

    const idle = css.split('@keyframes pet-kf-running')[0]
    // 好帧位移（帧 4=-384、帧 7=-672）在，坏帧位移（帧 3=-288、帧 6=-576）不在
    expect(idle).toContain('translateX(-384px)')
    expect(idle).toContain('translateX(-672px)')
    expect(idle).not.toContain('translateX(-288px)')
    expect(idle).not.toContain('translateX(-576px)')
    // 6 帧等分：0%~16.666% → 16.667%~33.332% → …（成对停靠点，段间瞬跳）
    expect(idle).toContain('0.000%, 16.666%')
    expect(idle).toContain('16.667%, 33.332%')
    expect(idle).toContain('50.000%, 66.666%')
    // 末段终点必须是 100%（与下轮 0% 衔接成循环）
    expect(idle.trim().endsWith('83.333%, 100% { transform: translateX(-672px); }\n}')).toBe(true)

    // running 保留全 8 帧：末段从 87.5% 到 100%
    expect(css).toContain('87.500%, 100% { transform: translateX(-672px); }')
  })

  it('plan 缺失该行时回退全 8 帧', () => {
    const css = buildKeyframesCSS(states, { 0: [0, 1] }, 96)
    const running = css.split('@keyframes pet-kf-running')[1]
    expect(running).toContain('0.000%, 12.499% { transform: translateX(0px); }')
    expect(running).toContain('87.500%, 100% { transform: translateX(-672px); }')
  })
})
