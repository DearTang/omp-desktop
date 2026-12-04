/**
 * 外观主题：快照往返、归一兜底、预算与上限、面板交互、落位。
 *
 * 守四件容易静默坏事的东西：
 *   1. read → apply 往返必须写满两个 store 的全部 12 个字段（漏一个就是
 *      「点了主题，某个滑杆不动」）；
 *   2. 持久化垃圾值必须被归一夹回合法区间（localStorage 谁都能改）；
 *   3. 「当前是否贴着某套主题」必须现算，apply 后改动任何一个字段都应掉高亮；
 *   4. 面板落在外观分区，且同一功能只有一处入口。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import AppearanceThemePanel from '@/views/settings/components/AppearanceThemePanel.vue'
import { useGlobalStore } from '@/stores/modules/global'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import {
  APPEARANCE_THEMES_MAX,
  APPEARANCE_THEMES_MAX_BYTES,
  APPEARANCE_THEME_NAME_MAX,
  appearanceThemeNameTaken,
  appearanceThemesBytes,
  appearanceThemesWithinBudget,
  appearanceValuesEqual,
  applyAppearanceValues,
  newAppearanceThemeId,
  normalizeAppearanceValues,
  readAppearanceValues,
  validAppearanceThemeName,
  type AppearanceTheme,
  type AppearanceValues,
} from '@/config/appearanceThemes'

const promptDialogMock = vi.hoisted(() => vi.fn<() => Promise<string | null>>())
const confirmDialogMock = vi.hoisted(() => vi.fn<(options: unknown) => Promise<boolean>>())

// 只桩两个 overlay 入口：其余 MyUI 组件走真实实现，样式与可访问性不被 mock 掩盖
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, promptDialog: promptDialogMock, confirmDialog: confirmDialogMock }
})

setupMyUII18n(i18n as unknown as Parameters<typeof setupMyUII18n>[0])

const ROOT = process.cwd()

/** 一份「全都调过」的外观值：每个字段都不同于默认，漏一个字段在往返里就会暴露 */
const tweaked: AppearanceValues = {
  isDark: false,
  accentHue: 290,
  uiSolidity: 1,
  popupSolidity: 0.4,
  uiFontScale: 18 / 14,
  motionEnabled: false,
  proseTheme: 'dracula',
  backgroundMode: 'image',
  backgroundImage: 'http://asset.localhost/wall.png',
  backgroundOpacity: 0.55,
  sideWindowSplit: 45,
  sessionInfoBarExpanded: false,
}

function mountPanel(): VueWrapper {
  setActivePinia(createPinia())
  return mount(AppearanceThemePanel, { global: { plugins: [i18n, ElementPlus] } })
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('外观值快照往返', () => {
  it('read 拿到两个 store 的全部外观字段', () => {
    setActivePinia(createPinia())
    const global = useGlobalStore()
    const settings = useOmpSettingsStore()
    global.accentHue = 60
    global.uiSolidity = 0.5
    settings.sideWindowSplit = 50
    settings.sessionInfoBarExpanded = false

    const values = readAppearanceValues({ global, settings })
    expect(values).toMatchObject({
      isDark: global.isDark,
      accentHue: 60,
      uiSolidity: 0.5,
      popupSolidity: global.popupSolidity,
      uiFontScale: global.uiFontScale,
      motionEnabled: global.motionEnabled,
      proseTheme: global.isDark ? global.proseThemeDark : global.proseThemeLight,
      backgroundMode: global.backgroundMode,
      backgroundImage: global.backgroundImage,
      backgroundOpacity: global.backgroundOpacity,
      sideWindowSplit: 50,
      sessionInfoBarExpanded: false,
    })
  })

  it('apply 把每个字段写回两个 store（漏一个就是「点了主题滑杆不动」）', () => {
    setActivePinia(createPinia())
    const global = useGlobalStore()
    const settings = useOmpSettingsStore()
    applyAppearanceValues({ global, settings }, tweaked)

    expect(global.isDark).toBe(false)
    expect(global.accentHue).toBe(290)
    expect(global.uiSolidity).toBe(1)
    expect(global.popupSolidity).toBe(0.4)
    expect(global.uiFontScale).toBeCloseTo(18 / 14, 5)
    expect(global.motionEnabled).toBe(false)
    // tweaked 是亮色（isDark: false）→ 写亮色侧那一份
    expect(global.proseThemeLight).toBe('dracula')
    expect(global.proseThemeDark).toBe('system')
    expect(global.backgroundMode).toBe('image')
    expect(global.backgroundImage).toBe('http://asset.localhost/wall.png')
    expect(global.backgroundOpacity).toBeCloseTo(0.55, 5)
    expect(settings.sideWindowSplit).toBe(45)
    expect(settings.sessionInfoBarExpanded).toBe(false)

    // 写回去的值再读出来必须与快照一致（往返闭合）
    expect(readAppearanceValues({ global, settings })).toEqual(tweaked)
  })
})

describe('归一（持久化数据是不可信输入）', () => {
  it('超界数值被夹回滑杆区间', () => {
    const values = normalizeAppearanceValues({
      accentHue: 9999,
      uiSolidity: 12,
      popupSolidity: -3,
      uiFontScale: 99,
      backgroundOpacity: 5,
      sideWindowSplit: 999,
    })
    expect(values.accentHue).toBe(360)
    expect(values.uiSolidity).toBe(1)
    expect(values.popupSolidity).toBe(0)
    expect(values.uiFontScale).toBeCloseTo(18 / 14, 5)
    expect(values.backgroundOpacity).toBe(0.8)
    expect(values.sideWindowSplit).toBe(60)
  })

  it('类型不对与空数据回落设计默认值', () => {
    expect(normalizeAppearanceValues(null)).toEqual(normalizeAppearanceValues({}))
    expect(normalizeAppearanceValues('垃圾')).toMatchObject({
      isDark: true,
      accentHue: 180,
      proseTheme: 'system',
      backgroundMode: 'glow',
      backgroundImage: '',
      sideWindowSplit: 30,
      sessionInfoBarExpanded: true,
    })
  })

  it('非法背景模式回落 glow，且非图片模式清掉背景图', () => {
    expect(normalizeAppearanceValues({ backgroundMode: 'video' }).backgroundMode).toBe('glow')
    const dropped = normalizeAppearanceValues({ backgroundMode: 'glow', backgroundImage: 'http://a/b.png' })
    expect(dropped.backgroundImage).toBe('')
    // 图片模式下保留
    expect(normalizeAppearanceValues({ backgroundMode: 'image', backgroundImage: 'http://a/b.png' }).backgroundImage).toBe(
      'http://a/b.png',
    )
  })
})

describe('「是否贴着某套主题」现算', () => {
  it('完全一致才相等；改任一字段都不等（调乱后掉高亮）', () => {
    expect(appearanceValuesEqual(tweaked, { ...tweaked })).toBe(true)
    const changed: Array<Partial<AppearanceValues>> = [
      { isDark: true },
      { accentHue: 291 },
      { uiSolidity: 0 },
      { popupSolidity: 0.5 },
      { uiFontScale: 1 },
      { motionEnabled: true },
      { proseTheme: 'system' },
      { backgroundMode: 'glow' },
      { backgroundImage: '' },
      { backgroundOpacity: 0.22 },
      { sideWindowSplit: 30 },
      { sessionInfoBarExpanded: true },
    ]
    for (const patch of changed) {
      expect(appearanceValuesEqual(tweaked, { ...tweaked, ...patch }), JSON.stringify(patch)).toBe(false)
    }
  })
})

describe('上限与预算', () => {
  it('主题名：空名与超长名被拒，重名判大小写无关且可排除自己', () => {
    expect(validAppearanceThemeName('  夜间  ')).toBe(true)
    expect(validAppearanceThemeName('   ')).toBe(false)
    expect(validAppearanceThemeName('x'.repeat(APPEARANCE_THEME_NAME_MAX + 1))).toBe(false)

    const themes: AppearanceTheme[] = [{ id: 'a', label: '夜间青绿', values: tweaked }]
    expect(appearanceThemeNameTaken('夜间青绿', themes)).toBe(true)
    expect(appearanceThemeNameTaken('夜间青绿 ', themes)).toBe(true)
    expect(appearanceThemeNameTaken('夜间青绿', themes, 'a')).toBe(false)
    expect(appearanceThemeNameTaken('别的名字', themes)).toBe(false)
  })

  it('大壁纸主题超预算，普通主题在预算内', () => {
    const small: AppearanceTheme = { id: 'a', label: '小', values: tweaked }
    expect(appearanceThemesWithinBudget([], small)).toBe(true)
    expect(appearanceThemesBytes([small])).toBeLessThan(APPEARANCE_THEMES_MAX_BYTES)

    const huge: AppearanceTheme = {
      id: 'b',
      label: '大壁纸',
      values: { ...tweaked, backgroundImage: `data:image/png;base64,${'A'.repeat(300 * 1024)}` },
    }
    expect(appearanceThemesWithinBudget([], huge)).toBe(false)
    expect(APPEARANCE_THEMES_MAX).toBe(12)
  })

  it('新 id 不重复', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newAppearanceThemeId()))
    expect(ids.size).toBe(50)
  })
})

describe('面板交互', () => {
  it('空列表显示空态，保存按钮可用', () => {
    const wrapper = mountPanel()
    expect(wrapper.text()).toContain('还没有保存主题')
    const save = wrapper.findAll('button').find((button) => button.text().includes('保存当前外观'))
    expect(save).toBeTruthy()
    expect(save!.attributes('disabled')).toBeUndefined()
  })

  it('保存：promptDialog 取名后写入当前外观快照', async () => {
    promptDialogMock.mockResolvedValue('夜间青绿')
    const wrapper = mountPanel()
    const global = useGlobalStore()
    const settings = useOmpSettingsStore()
    global.accentHue = 290
    settings.sideWindowSplit = 40

    await wrapper.findAll('button').find((button) => button.text().includes('保存当前外观'))!.trigger('click')
    await flushPromises()

    const themes = global.appearanceThemes
    expect(themes).toHaveLength(1)
    expect(themes[0]?.label).toBe('夜间青绿')
    expect(themes[0]?.values.accentHue).toBe(290)
    expect(themes[0]?.values.sideWindowSplit).toBe(40)
    expect(wrapper.text()).toContain('夜间青绿')
  })

  it('保存：用户取消（null）不建主题', async () => {
    promptDialogMock.mockResolvedValue(null)
    const wrapper = mountPanel()
    await wrapper.findAll('button').find((button) => button.text().includes('保存当前外观'))!.trigger('click')
    await flushPromises()
    expect(useGlobalStore().appearanceThemes).toHaveLength(0)
  })

  it('保存：超预算的大壁纸被拦下，不落库', async () => {
    promptDialogMock.mockResolvedValue('大壁纸')
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.backgroundMode = 'image'
    global.backgroundImage = `data:image/png;base64,${'A'.repeat(300 * 1024)}`

    await wrapper.findAll('button').find((button) => button.text().includes('保存当前外观'))!.trigger('click')
    await flushPromises()
    expect(global.appearanceThemes).toHaveLength(0)
  })

  it('点击主题：整套外观写回两个 store', async () => {
    const wrapper = mountPanel()
    const global = useGlobalStore()
    const settings = useOmpSettingsStore()
    global.appearanceThemes = [{ id: 't1', label: '夜间青绿', values: tweaked }]
    await flushPromises()

    await wrapper.findAll('button').find((button) => button.text() === '确认')!.trigger('click')
    await flushPromises()
    expect(global.isDark).toBe(false)
    expect(global.accentHue).toBe(290)
    expect(settings.sideWindowSplit).toBe(45)
    // 贴着了才显示「当前」徽标
    expect(wrapper.find('.theme-active').exists()).toBe(true)
  })

  it('apply 后改任一字段即掉高亮（没有残留的 activeThemeId 说谎）', async () => {
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.appearanceThemes = [{ id: 't1', label: '夜间青绿', values: tweaked }]
    applyAppearanceValues({ global, settings: useOmpSettingsStore() }, tweaked)
    await flushPromises()
    expect(wrapper.find('.theme-active').exists()).toBe(true)

    global.accentHue = 291
    await flushPromises()
    expect(wrapper.find('.theme-active').exists()).toBe(false)
  })

  it('更新：把当前外观写回该主题（调乱之后的保存修改）', async () => {
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.appearanceThemes = [{ id: 't1', label: '夜间青绿', values: tweaked }]
    await flushPromises()
    global.accentHue = 60

    await wrapper.findAll('button').find((button) => button.text() === '更新')!.trigger('click')
    await flushPromises()
    expect(global.appearanceThemes[0]?.values.accentHue).toBe(60)
    expect(document.body.textContent ?? '').toContain('已更新')
  })

  it('删除：确认后移除，取消则保留', async () => {
    confirmDialogMock.mockResolvedValue(true)
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.appearanceThemes = [{ id: 't1', label: '夜间青绿', values: tweaked }]
    await flushPromises()

    await wrapper.findAll('button').filter((button) => button.text() === '').at(-1)!.trigger('click')
    await flushPromises()
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(global.appearanceThemes).toHaveLength(0)
    expect(wrapper.text()).toContain('还没有保存主题')

    // 取消：不删
    confirmDialogMock.mockResolvedValue(false)
    global.appearanceThemes = [{ id: 't2', label: '别的', values: tweaked }]
    await flushPromises()
    await wrapper.findAll('button').filter((button) => button.text() === '').at(-1)!.trigger('click')
    await flushPromises()
    expect(global.appearanceThemes).toHaveLength(1)
  })

  it('删掉的正是当前贴着的那套：界面值不动，只是从此没有高亮', async () => {
    confirmDialogMock.mockResolvedValue(true)
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.appearanceThemes = [{ id: 't1', label: '夜间青绿', values: tweaked }]
    applyAppearanceValues({ global, settings: useOmpSettingsStore() }, tweaked)
    await flushPromises()
    expect(global.accentHue).toBe(290)

    await wrapper.findAll('button').filter((button) => button.text() === '').at(-1)!.trigger('click')
    await flushPromises()
    expect(global.accentHue).toBe(290)
    expect(wrapper.find('.theme-active').exists()).toBe(false)
  })

  it('重命名：promptDialog 改名后写回', async () => {
    promptDialogMock.mockResolvedValue('深海')
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.appearanceThemes = [{ id: 't1', label: '夜间青绿', values: tweaked }]
    await flushPromises()

    await wrapper.findAll('button').find((button) => button.text() === '重命名')!.trigger('click')
    await flushPromises()
    expect(global.appearanceThemes[0]?.label).toBe('深海')
  })

  it('满额后保存按钮禁用（不再靠 toast 事后拦）', async () => {
    const wrapper = mountPanel()
    const global = useGlobalStore()
    global.appearanceThemes = Array.from({ length: APPEARANCE_THEMES_MAX }, (_, index) => ({
      id: `t${index}`,
      label: `主题 ${index}`,
      values: tweaked,
    }))
    await flushPromises()
    const save = wrapper.findAll('button').find((button) => button.text().includes('保存当前外观'))
    expect(save!.attributes('disabled')).toBeDefined()
  })
})

describe('落位', () => {
  const settings = readFileSync(resolve(ROOT, 'src/views/settings/index.vue'), 'utf8')

  it('面板挂在外观分区，且只挂一次', () => {
    const appearanceAt = settings.indexOf("<template v-if=\"activeKey === 'appearance'\">")
    const panelAt = settings.indexOf('<AppearanceThemePanel />')
    expect(appearanceAt).toBeGreaterThan(-1)
    expect(panelAt).toBeGreaterThan(appearanceAt)
    // 只挂一次（同一功能只有一处入口）
    expect(settings.split('<AppearanceThemePanel />').length - 1).toBe(1)
    // 基础分区在文件里位于外观分区之前，面板不可能落进它
    const basicAt = settings.indexOf("<template v-if=\"activeKey === 'basic'\">")
    expect(basicAt).toBeGreaterThan(-1)
    expect(basicAt).toBeLessThan(panelAt)
  })
})
