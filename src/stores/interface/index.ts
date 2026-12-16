/** Global store 状态接口（web-next 精简版） */
import type { ShortcutId } from '@/config/shortcuts'
import type { CustomProseTheme } from '@/config/proseThemes'
import type { AppearanceTheme } from '@/config/appearanceThemes'
import type { WindowMaterial } from '@/utils/appearance'

export interface GlobalState {
  /** 当前实际明暗（由 themeMode / 系统偏好解析而来，见 global store 的 setThemeMode） */
  isDark: boolean
  /**
   * 主题是否跟随系统：true 时由 App.vue 的 matchMedia 监听把系统偏好同步进 isDark。
   * false 时 isDark 就是用户显式选择（默认，与引入本能力之前一致）。
   */
  followSystemTheme: boolean
  isCollapse: boolean
  /** 侧边栏宽度（px，拖拽调整并持久化） */
  sidebarWidth: number
  accordion: boolean
  breadcrumb: boolean
  tabs: boolean
  footer: boolean
  maximize: boolean
  isMobile: boolean
  isDrawerOpen: boolean
  cnMarketColor: boolean
  backgroundMode: 'glow' | 'grid' | 'image' | 'none'
  backgroundImage: string
  backgroundOpacity: number
  /** 主题色相（oklch hue，默认 180 青绿） */
  accentHue: number
  /** 界面实心度 0-1（常驻界面：侧栏/顶栏/标签栏/输入栏/内容面板）；0 = 设计基线玻璃，1 = 完全不透明 */
  uiSolidity: number
  /** 弹窗实心度 0-1（浮层：下拉/对话框/通知）；独立于界面，避免弹层文字被背后内容糊住 */
  popupSolidity: number
  /** 主窗口背景材质：不透明（默认）/ 纯透明 / Windows 亚克力；仅桌面主窗口生效 */
  windowMaterial: WindowMaterial
  /** 透明模式下的磨砂强度 0-1（页面表面的遮盖浓度；系统模糊半径固定不可调） */
  windowFrost: number
  /** 界面字号缩放倍数（12-18px 正文 → 0.857-1.286 倍）：整套 --fs-* 阶梯乘它，1 = 设计基线 */
  uiFontScale: number
  /** 界面动效（呼吸点 / 转圈 / 明灭）：false 时由 html.motion-off 掐断全部动效与过渡 */
  motionEnabled: boolean
  /**
   * 自定义快捷键绑定（id → 按键序列，定义见 `@/config/shortcuts`）。
   * 缺省的 id 用默认键；持久化在 localStorage，重启后仍是改过的键。
   */
  shortcutBindings: Partial<Record<ShortcutId, string>>
  /**
   * 助手正文字体风格（mweb-themes 资产库的一套，见 `@/config/proseThemes.ts`），
   * `'system'` = 不着色。只作用于 `.message-prose`，与主题色是两条独立的线。
   *
   * **明暗各记一份**：31 套内置主题各带 mode（light / dark），深色套把正文设成
   * 浅色、假定背景是深的。单字段时暗色下选的深色套切到亮色界面会继续生效
   * （助手输出白字）；拆成两个字段后切明暗自动用「那个模式下选过的」。
   */
  proseThemeDark: string
  proseThemeLight: string
  /**
   * 用户自己写的正文字体风格（CSS + 名称 + 明暗归属），与内置 31 套合并展示。
   * id 撞车时以内置为准；上限见 config/proseThemes.ts。
   */
  customProseThemes: CustomProseTheme[]
  /**
   * 外观主题（外观设置的命名快照）：把当前全部外观调整固化成一套，
   * 点击一键整套切换（读取 / 应用 / 上限见 config/appearanceThemes.ts）。
   *
   * 与 customProseThemes 的分工：那是我方资产（用户自己写的 CSS 库），
   * 这是用户偏好（每次调整后的存档）。删主题不碰 CSS 库。
   */
  appearanceThemes: AppearanceTheme[]
}

/** Auth store 状态接口 */
export interface AuthState {
  token: string
  username: string
  userId: number
  email: string
  is_admin: boolean
  permissions: string[]
  authMenuList: MenuOptions[]
  routeName: string
}

/** Tabs store 状态接口 */
export interface TabsState {
  tabsMenuList: MenuOptions[]
  tabsMenuValue: string
}

/** KeepAlive store 状态接口 */
export interface KeepAliveState {
  keepAliveName: string[]
}

/** 菜单 meta 类型 */
export interface MenuMeta {
  icon?: string
  title: string
  activeMenu?: string
  isLink?: string
  isHide?: boolean
  isFull?: boolean
  isAffix?: boolean
  isKeepAlive?: boolean
  permission?: string
  component?: string
}

/** 菜单选项 */
export interface MenuOptions {
  path: string
  name?: string
  menu_type?: 'directory' | 'page'
  component?: unknown
  redirect?: string
  meta: MenuMeta
  children?: MenuOptions[]
}

/** 全局声明 Menu 命名空间 */
declare global {
  namespace Menu {
    type MenuMeta = import('./index').MenuMeta
    type MenuOptions = import('./index').MenuOptions
  }
}
