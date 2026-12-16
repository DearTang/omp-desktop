import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import type { GlobalState } from '@/stores/interface'
import { PROSE_THEME_SYSTEM } from '@/config/proseThemes'
import type { AppearanceTheme } from '@/config/appearanceThemes'
import { systemPrefersDark, WINDOW_FROST_DEFAULT } from '@/utils/appearance'
import type { ThemeMode } from '@/utils/appearance'

const PERSISTED_GLOBAL_KEYS = [
  'isDark', 'followSystemTheme', 'isCollapse', 'sidebarWidth', 'accordion', 'breadcrumb', 'tabs', 'footer', 'cnMarketColor',
  'backgroundMode', 'backgroundImage', 'backgroundOpacity', 'accentHue', 'uiSolidity', 'popupSolidity',
  'windowMaterial', 'windowFrost',
  'uiFontScale', 'motionEnabled', 'shortcutBindings', 'proseThemeDark', 'proseThemeLight',
  'customProseThemes', 'appearanceThemes',
] as const

/**
 * 全局 UI 状态 store（web-next 精简版）
 *
 * 设计取舍：旧版 (web/) 声明了 4 种 layout 模式但全部映射到同一组件，是虚假的多布局。
 * 本版去掉假布局模式，只保留真实使用的 UI 开关，默认暗色主题。
 */
export const useGlobalStore = defineStore('myui-global', {
  state: () => ({
    /** 主题模式：暗色为主交付，可切换浅色 */
    isDark: true,
    /**
     * 跟随系统明暗：true 时 App.vue 用 matchMedia 把系统偏好写进 isDark。
     * 默认 false —— 存量用户升级后观感不变。
     */
    followSystemTheme: false,
    /** 侧边栏折叠 */
    isCollapse: false,
    /** 侧边栏宽度（px）：拖拽右缘调整，180-420 夹取并持久化 */
    sidebarWidth: 210,
    /** 菜单手风琴（同时只展开一个父级） */
    accordion: true,
    /** 面包屑开关 */
    breadcrumb: true,
    /** 标签页开关 */
    tabs: true,
    /** 页脚开关 */
    footer: true,
    /** 最大化内容区（隐藏 sidebar/topbar/tabs） */
    maximize: false,
    /** 移动端（≤768px） */
    isMobile: false,
    /** 移动端抽屉打开 */
    isDrawerOpen: false,
    /** A 股惯例涨跌色（红涨绿跌）；false = 美股惯例（绿涨红跌） */
    cnMarketColor: true,
    /** 全局背景：内置光晕 / 网格 / 自定义图片 / 关闭 */
    backgroundMode: 'glow' as GlobalState['backgroundMode'],
    /** 自定义背景图 URL（只允许 http/https/data:image，由 App 再次校验） */
    backgroundImage: '',
    /** 背景图/网格强度 0.05-0.8 */
    backgroundOpacity: 0.22,
    /** 主题色相（oklch hue，默认青绿 180；外观设置主题色） */
    accentHue: 180,
    /** 界面实心度 0-1（常驻界面：侧栏/顶栏/标签栏/输入栏/内容面板）；0 = 设计基线玻璃，1 = 完全不透明 */
    uiSolidity: 0,
    /** 弹窗实心度 0-1（浮层：下拉/对话框/通知）；默认比界面更实，避免弹层文字被背后内容糊住 */
    popupSolidity: 0.5,
    /** 主窗口背景材质：默认不透明，存量用户观感不变（透明档需显式开启） */
    windowMaterial: 'opaque' as GlobalState['windowMaterial'],
    /** 透明模式的磨砂强度（页面遮盖浓度 0-1） */
    windowFrost: WINDOW_FROST_DEFAULT,
    /**
     * 界面字号缩放倍数（设置页「界面字号」滑杆，12-18px → 0.857-1.286 倍）。
     *
     * 乘在整套 --fs-* 阶梯上（见 tokens.scss）：应用侧 $fs-* 与 EP 的
     * --el-font-size-* 都吃它，所以正文、按钮、下拉选项、弹窗文字一起缩放，
     * 不会出现「界面字大了、选项没大」的割裂。1 = 设计基线（正文 14px）。
     */
    uiFontScale: 1,
    /**
     * 界面动效（呼吸点 / 转圈 / 明灭）：默认开。
     *
     * v1.8.0 因空闲 CPU 把全部无限动画归零（29% → 7.5% 单核），界面退化成
     * 一堆静止色块，长任务期间侧栏看着像死了。这里把取舍交还给用户：帧泵是
     * 「有或没有」的阶跃而非线性成本，所以要么全开要么全关，不存在省一点的中间档。
     * 关掉时由 html.motion-off 一次性掐断（见 styles/utilities.scss）。
     */
    motionEnabled: true,
    /**
     * 自定义快捷键绑定（id → 按键序列，定义见 config/shortcuts）。
     * 空表 = 全部用默认键；设置页「快捷键」分区改键后写这里并持久化。
     */
    shortcutBindings: {} as GlobalState['shortcutBindings'],
    /**
     * 助手正文字体风格（mweb-themes 资产库的一套，见 config/proseThemes.ts）。
     * 'system' = 不着色，与引入本能力之前的观感完全一致。
     *
     * **明暗各记一份**：31 套内置主题各带 mode（light / dark），深色套把正文
     * 设成浅色、假定背景是深的。只有一个字段时，暗色下选的深色套切到亮色
     * 界面会继续生效——助手输出一片白字（2026-11-05 用户报）。分成两个字段
     * 后，切明暗自动用「那个模式下选过的」，互不抢占。
     *
     * 只影响 `.message-prose`（助手正文段），不碰工具卡、输入栏与壳层。
     * 主题色相不跟随它：那些主题自带配色（第三方资产的硬编码色值），
     * 与「主题色」是两条独立的线，设置项文案里已说明。
     */
    proseThemeDark: PROSE_THEME_SYSTEM,
    proseThemeLight: PROSE_THEME_SYSTEM,
    /**
     * 用户自己写的正文字体风格（CSS + 名称 + 明暗归属）。
     *
     * 与内置 31 套合并展示，id 撞车时以内置为准（不能覆盖官方资产）。
     * 上限见 config/proseThemes.ts 的 CUSTOM_PROSE_THEME_* 常量：
     * 40 套、名称 40 字、单套 CSS 20KB——localStorage 总额通常 5MB，
     * 这些上限保证它永远占不到一个零头。
     */
    customProseThemes: [] as GlobalState['customProseThemes'],
    /**
     * 外观主题：外观设置的命名快照，点击一键整套切换。
     *
     * 快照字段与归一 / 上限都在 config/appearanceThemes.ts，那里有完整口径。
     */
    appearanceThemes: [] as GlobalState['appearanceThemes'],
  }),
  actions: {
    setGlobalState<K extends keyof GlobalState>(key: K, value: GlobalState[K]) {
      this.$patch({ [key]: value })
    },
    /**
     * 三态主题：'system' 立即按系统偏好落成实际明暗（之后由 App.vue 的
     * matchMedia 监听持续同步）；显式档位直接写 isDark 并退出跟随。
     */
    setThemeMode(mode: ThemeMode) {
      this.followSystemTheme = mode === 'system'
      this.isDark = mode === 'system' ? systemPrefersDark() : mode === 'dark'
    },
    /** 明暗按钮：翻到当前实际明暗的反色并退出跟随，否则下次系统切换会把手动选择盖回去 */
    toggleTheme() {
      this.setThemeMode(this.isDark ? 'light' : 'dark')
    },
  },
  // 最大化、移动端与抽屉均为会话态，启动时必须回到默认值。
  persist: {
    ...piniaPersistConfig('myui-global'),
    pick: [...PERSISTED_GLOBAL_KEYS],
  },
})
