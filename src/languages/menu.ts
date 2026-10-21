/**
 * 仅 MyUI 内置菜单使用翻译键；后端业务菜单没有匹配键时继续展示接口原文。
 * 通过 path 绑定而非中文 title，避免改展示语言后破坏路由/权限身份。
 */
export const menuI18nKeys: Record<string, string> = {
  '/login': 'nav.signIn',
  '/workbench': 'menu.agent',
  '/settings': 'menu.settings',
  '/demo': 'menu.demo',
  '/showcase': 'menu.showcase',
  '/showcase/cat-foundations': 'menu.foundations',
  '/showcase/cat-layout': 'menu.layout',
  '/showcase/cat-advanced-forms': 'menu.formsAdvanced',
  '/showcase/cat-data-display': 'menu.dataDisplay',
  '/showcase/cat-navigation': 'menu.navigation',
  '/showcase/cat-interaction': 'menu.interaction',
  '/showcase/cat-page-patterns': 'menu.pagePatterns',
  '/showcase/foundations': 'menu.foundations',
  '/showcase/icons': 'menu.icons',
  '/showcase/i18n': 'menu.i18n',
  '/showcase/forms-basic': 'menu.formsBasic',
  '/showcase/feedback': 'menu.feedback',
  '/showcase/layout': 'menu.layout',
  '/showcase/forms-advanced': 'menu.formsAdvanced',
  '/showcase/upload': 'menu.upload',
  '/showcase/table-advanced': 'menu.tableAdvanced',
  '/showcase/data-display': 'menu.dataDisplay',
  '/showcase/charts': 'menu.charts',
  '/showcase/kline': 'menu.kline',
  '/showcase/navigation': 'menu.navigation',
  '/showcase/interaction': 'menu.interaction',
  '/showcase/pattern-list': 'menu.patternList',
  '/showcase/pattern-dashboard': 'menu.patternDashboard',
  '/showcase/pattern-security': 'menu.patternSecurity',
  '/showcase/pattern-detail': 'menu.patternDetail',
  '/docs': 'menu.developerDocs',
  '/docs/structure': 'menu.structure',
  '/docs/conventions': 'menu.conventions',
}

export function getMenuI18nKey(path: string): string | undefined {
  return menuI18nKeys[path]
}
