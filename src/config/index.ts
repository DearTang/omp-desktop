/** 全局常量 */
export const HOME_URL = '/workbench'
export const LOGIN_URL = '/login'
export const FLOAT_BALL_URL = '/float-ball'
/** 悬浮球悬停信息面板（独立小窗） */
export const FLOAT_PANEL_URL = '/float-panel'
/** 桌宠（独立小窗）：不进白名单的话，未登录时 120×150 的置顶小窗里会渲染登录页 */
export const DESKTOP_PET_URL = '/desktop-pet'
/** 桌面操作提示（独立小窗）：CUA 动作执行时显示会话与目标 */
export const DESKTOP_ACTIVITY_URL = '/desktop-activity'
/** 会话提醒卡片（独立小窗）：主窗口不可见时显示授权/选择/计划/完成/失败提醒 */
export const DESKTOP_NOTICE_URL = '/desktop-notice'
/** 无需登录的路由白名单 */
export const ROUTER_WHITE_LIST = [
  LOGIN_URL,
  FLOAT_BALL_URL,
  FLOAT_PANEL_URL,
  DESKTOP_PET_URL,
  DESKTOP_ACTIVITY_URL,
  DESKTOP_NOTICE_URL,
]
export const DEFAULT_PRIMARY = '#409EFF'
export const INACTIVITY_LIMIT_MS = 60 * 60 * 1000
