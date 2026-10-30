import type { IconName } from '@/icons'

/**
 * Showcase 文档站清单：分类/页面元数据的单一来源。
 *
 * 路由、侧边栏菜单、页面注册全部由本清单生成（staticRouter.ts 消费），
 * 新增文档页只需在这里登记一项。
 */

export interface ShowcasePageMeta {
  /** 路由路径（同时是菜单 path 与 nameMap key） */
  path: string
  /** 路由 name（与组件 defineOptions name 一致） */
  name: string
  title: string
  desc?: string
  icon: IconName
  /** views 下的组件路径（不含 /src/views 前缀与 .vue 后缀） */
  view: string
}

export interface ShowcaseCategory {
  /** 永久稳定的程序标识，不得由展示文案派生。 */
  id: string
  /** 永久稳定的 URL 片段。 */
  slug: string
  /** 旧版中文分类路径片段，仅用于兼容既有 URL。 */
  legacySlug: string
  label: string
  icon: IconName
  pages: ShowcasePageMeta[]
}

export const showcaseManifest = [
  {
    id: 'foundations',
    slug: 'foundations',
    legacySlug: '基础',
    label: '基础',
    icon: 'MagicStick',
    pages: [
      { path: '/showcase/foundations', name: 'ScFoundations', title: '设计令牌与基础', icon: 'Brush', view: '/showcase/foundations' },
      { path: '/showcase/icons', name: 'ScIcons', title: '图标体系', icon: 'Star', view: '/showcase/icons' },
      { path: '/showcase/i18n', name: 'ScI18n', title: '国际化', icon: 'ChatLineSquare', view: '/showcase/i18n' },
      { path: '/showcase/forms-basic', name: 'ScFormsBasic', title: '基础表单', icon: 'EditPen', view: '/showcase/forms-basic' },
      { path: '/showcase/feedback', name: 'ScFeedback', title: '反馈与弹层', icon: 'ChatLineSquare', view: '/showcase/feedback' },
    ],
  },
  {
    id: 'layout',
    slug: 'layout',
    legacySlug: '布局',
    label: '布局',
    icon: 'Layout',
    pages: [
      { path: '/showcase/layout', name: 'ScLayout', title: '容器与栅格', icon: 'Grid', view: '/showcase/layout' },
    ],
  },
  {
    id: 'advanced-forms',
    slug: 'advanced-forms',
    legacySlug: '表单进阶',
    label: '表单进阶',
    icon: 'DocumentChecked',
    pages: [
      { path: '/showcase/forms-advanced', name: 'ScFormsAdvanced', title: '高级表单', icon: 'List', view: '/showcase/forms-advanced' },
      { path: '/showcase/upload', name: 'ScUpload', title: '上传', icon: 'UploadFilled', view: '/showcase/upload' },
    ],
  },
  {
    id: 'data-display',
    slug: 'data-display',
    legacySlug: '数据展示',
    label: '数据展示',
    icon: 'Histogram',
    pages: [
      { path: '/showcase/table-advanced', name: 'ScTableAdvanced', title: '表格进阶', icon: 'Tickets', view: '/showcase/table-advanced' },
      { path: '/showcase/data-display', name: 'ScDataDisplay', title: '展示组件', icon: 'Postcard', view: '/showcase/data-display' },
      { path: '/showcase/transcript-notes', name: 'ScTranscriptNotes', title: '转录引擎摘要', icon: 'Fold', view: '/showcase/transcript-notes' },
      { path: '/showcase/media', name: 'ScMedia', title: '媒体', icon: 'VideoCamera', view: '/showcase/media' },
      { path: '/showcase/charts', name: 'ScCharts', title: '图表', icon: 'TrendCharts', view: '/showcase/charts' },
      { path: '/showcase/kline', name: 'ScKline', title: 'K 线工作台', icon: 'Histogram', view: '/showcase/kline' },
    ],
  },
  {
    id: 'navigation',
    slug: 'navigation',
    legacySlug: '导航',
    label: '导航',
    icon: 'Guide',
    pages: [
      { path: '/showcase/navigation', name: 'ScNavigation', title: '导航组件', icon: 'Compass', view: '/showcase/navigation' },
    ],
  },
  {
    id: 'interaction',
    slug: 'interaction',
    legacySlug: '交互',
    label: '交互',
    icon: 'Pointer',
    pages: [
      { path: '/showcase/interaction', name: 'ScInteraction', title: '交互组件', icon: 'MagicStick', view: '/showcase/interaction' },
    ],
  },
  {
    id: 'page-patterns',
    slug: 'page-patterns',
    legacySlug: '页面模式',
    label: '页面模式',
    icon: 'Files',
    pages: [
      { path: '/showcase/pattern-list', name: 'ScPatternList', title: '标准列表页', icon: 'List', view: '/showcase/pattern-list' },
      { path: '/showcase/pattern-dashboard', name: 'ScPatternDashboard', title: '仪表盘', icon: 'Odometer', view: '/showcase/pattern-dashboard' },
      { path: '/showcase/pattern-security', name: 'ScPatternSecurity', title: '安全监控看板', icon: 'Lock', view: '/showcase/pattern-security' },
      { path: '/showcase/pattern-detail', name: 'ScPatternDetail', title: '详情页', icon: 'Document', view: '/showcase/pattern-detail' },
    ],
  },
] as const satisfies readonly ShowcaseCategory[]

/** 全部页面（展平） */
export const showcasePages: ShowcasePageMeta[] = showcaseManifest.flatMap((category) => [...category.pages])
