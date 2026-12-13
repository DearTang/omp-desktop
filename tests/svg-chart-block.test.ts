/**
 * SVG 图表卡片：围栏代码块的识别、渲染与回落。
 *
 * 锁三件事：
 * 1. `svg` / `xml + <svg` / 无语言 + `<svg` 才当图表，普通 xml 示例不动；
 * 2. 合法 SVG 渲染成 data URL 图片，标题取自 `<title>`；
 * 3. 解析不了的完整 SVG 回落成代码并说明，不显示裂图。
 */
import { describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { isSvgChartSegment, type CodeSegment } from '@/services/omp/markdown'
import SvgChartBlock from '@/views/workbench/components/SvgChartBlock.vue'

setupMyUII18n(i18n)

function segment(code: string, language = 'svg'): CodeSegment {
  return {
    kind: 'code',
    language,
    label: language.toUpperCase(),
    dot: 'plain',
    code,
    lines: code.split('\n').length,
    bytes: new TextEncoder().encode(code).byteLength,
    folded: false,
    highlighted: '',
  }
}

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><title>销量趋势</title><rect width="120" height="60" fill="#fff"/></svg>'

describe('SVG 图表段落判定', () => {
  it('svg 语言无条件认；xml/html/无语言要求以 <svg 开头', () => {
    expect(isSvgChartSegment(segment('<svg/>'))).toBe(true)
    expect(isSvgChartSegment(segment('<svg viewBox="0 0 1 1"/>', 'xml'))).toBe(true)
    expect(isSvgChartSegment(segment('  <svg>', ''))).toBe(true)
    expect(isSvgChartSegment(segment('<root><svg/></root>', 'xml'))).toBe(false)
    expect(isSvgChartSegment(segment('<div>hi</div>', 'html'))).toBe(false)
    expect(isSvgChartSegment(segment('<svg/>', 'ts'))).toBe(false)
  })
})

describe('SVG 图表卡片', () => {
  function mountChart(code: string) {
    return mount(SvgChartBlock, {
      props: { block: segment(code) },
      global: { plugins: [i18n, ElementPlus] },
    })
  }

  /** 卡片实际喂给 <img> 的 SVG 根元素 */
  function chartRoot(wrapper: VueWrapper): Element {
    const src = wrapper.find('.chart-image').attributes('src') ?? ''
    const binary = atob(src.split(',')[1]!)
    const svg = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))
    return new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
  }

  it('渲染成 data URL 图片，标题取 <title>', () => {
    const wrapper = mountChart(VALID_SVG)
    expect(wrapper.find('.chart-title').text()).toBe('销量趋势')
    const image = wrapper.find('.chart-image')
    expect(image.exists()).toBe(true)
    expect((image.attributes('src') ?? '').startsWith('data:image/svg+xml;base64,')).toBe(true)
    const root = chartRoot(wrapper)
    expect(root.nodeName.toLowerCase()).toBe('svg')
    expect(root.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg')
    wrapper.unmount()
  })

  it('宽高缺失或为百分比时按 viewBox 补成字面尺寸（否则纸面被压成 0 宽，整张图不显示）', () => {
    for (const root of [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60">',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" width="100%" height="100%">',
    ]) {
      const wrapper = mountChart(`${root}<rect/></svg>`)
      const svg = chartRoot(wrapper)
      expect(svg.getAttribute('width')).toBe('120')
      expect(svg.getAttribute('height')).toBe('60')
      wrapper.unmount()
    }
  })

  it('已带字面宽高或没有 viewBox 的 SVG 保持原样', () => {
    const literal = mountChart(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" width="60" height="30"><rect/></svg>',
    )
    expect(chartRoot(literal).getAttribute('width')).toBe('60')
    expect(chartRoot(literal).getAttribute('height')).toBe('30')
    literal.unmount()
    const noViewBox = mountChart('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')
    expect(chartRoot(noViewBox).getAttribute('width')).toBeNull()
    noViewBox.unmount()
  })

  it('没有 <title> 时回落成默认标题', () => {
    const wrapper = mountChart('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
    expect(wrapper.find('.chart-title').text()).toBe('SVG 图表')
    wrapper.unmount()
  })

  it('解析失败的完整 SVG 回落成代码并说明原因', () => {
    const wrapper = mountChart('<svg xmlns="http://www.w3.org/2000/svg"><g></svg>')
    expect(wrapper.find('.chart-image').exists()).toBe(false)
    expect(wrapper.find('.chart-code').exists()).toBe(true)
    expect(wrapper.find('.chart-note').text()).toContain('图表无法渲染')
    wrapper.unmount()
  })

  it('流式未闭合的 SVG 只显示代码，不报「渲染失败」', () => {
    const wrapper = mountChart('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10"')
    expect(wrapper.find('.chart-note').exists()).toBe(false)
    expect(wrapper.find('.chart-code').exists()).toBe(true)
    wrapper.unmount()
  })

  it('超过体积上限时提示真实原因（不是「无法渲染」）', () => {
    // 合法但超 512 KB：不进 data URL；提示要说体积，而不是让用户以为 SVG 坏了
    const wrapper = mountChart(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(513 * 1024)}</svg>`)
    expect(wrapper.find('.chart-image').exists()).toBe(false)
    expect(wrapper.find('.chart-note').text()).toContain('512 KB')
    expect(wrapper.find('.chart-note').text()).not.toContain('无法渲染')
    wrapper.unmount()
  })
})
