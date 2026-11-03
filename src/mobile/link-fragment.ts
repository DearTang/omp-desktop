/**
 * 页面加载瞬间的原始 URL fragment(含 '#' 前缀)。
 *
 * 手机链接把房间密钥放在 fragment 里:`/r/<room>#<key>`。但 v1.77.0 起远程端
 * 复用桌面壳(src/App.vue + src/routers),桌面路由是 hash 模式
 * (createWebHashHistory)——它把 fragment 当成自己的路由路径,模块求值时
 * 就把 '#<key>' 归一化成 '#/<key>'(路由路径必须以 '/' 开头)。
 * transport.parseLink() 那时再读 location.hash,密钥就多了一个前导 '/',
 * 发给 relay 的是 '/<key>',比对失败 → bad_key(2026-11-02 线上故障)。
 *
 * 这个模块必须作为 main.ts 的第一个 import:抢在路由模块求值之前把原始
 * fragment 截下来,parseLink 优先使用它;同一时机也把密钥 fragment 从地址栏
 * 抹掉(见 stripLinkFragment),否则 hash 路由会把它当成路由路径并补前导
 * 斜杠,整个壳层落到 404 catch-all。
 */

/** 页面加载瞬间的原始 fragment;非浏览器环境(纯 Node 测试/SSR)为空串。 */
export const initialLinkFragment: string = typeof location === 'undefined' ? '' : location.hash

/**
 * relay 签发的房间密钥形状:randomBytes(16).toString('base64url') → 恰好
 * 22 字符的 base64url(A-Za-z0-9_-),不含 '/'——这也是它与 hash 路由
 * 路由路径(#/workbench 之类)的本质区别。
 *
 * 若 relay 侧调整签发长度,这里要同步(deploy/remote-relay/relay.mjs randomToken)。
 */
const LINK_KEY_RE = /^[A-Za-z0-9_-]{22}$/

/**
 * 从原始 fragment 提取房间密钥。容忍 hash 路由补的前导 '/'(无论改写发生在
 * 捕获之前还是之后);含其余 '/' 或形状不符的(hash 路由自己的路由路径,
 * 如 #/workbench)一律不算密钥,返回空串。
 */
export function extractLinkKey(raw: string): string {
  const candidate = raw.replace(/^#+/, '').replace(/^\/+/, '')
  return LINK_KEY_RE.test(candidate) ? candidate : ''
}

/**
 * 把「形状是房间密钥」的 fragment 从地址栏抹掉,返回是否抹过。
 *
 * 为什么必须在模块求值时做:远程端复用桌面壳后路由是 hash 模式
 * (createWebHashHistory),它把 fragment 当成自己的路由路径,并在
 * createCurrentLocation(vue-router) 里补一个前导 '/'——于是 '#<key>'
 * 变成路由路径 '/<key>',静态路由表里没有这一条,落到 errorRouter 的
 * catch-all `/:pathMatch(.*)*`,用户看到的是桌面壳的 404 页(线上故障
 * 2026-11-03:验证通过后界面仍停在「页面不存在」,手动返回首页才恢复)。
 * 抹掉 fragment 后路由从 '/' 起步,被 staticRouter 的 '/' → /workbench
 * 接走,不再经过 catch-all。
 *
 * 只认 22 位 base64url:hash 路由自己的路径(#/workbench)形状不符,
 * 一律不动——误伤路由 fragment 会让深链(section 定位之类)失效。
 *
 * 密钥不会丢:模块顶部的 initialLinkFragment 已经截下原始值,
 * transport.parseLink() 也把它写进 sessionStorage(刷新免重扫),
 * 这条 replaceState 之后地址栏里不再留密钥——顺带堵住
 * 「密钥进浏览器历史/书签/截图」这个既有缺口。
 */
export function stripLinkFragment(): boolean {
  if (typeof location === 'undefined') return false
  if (!extractLinkKey(location.hash)) return false
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}`)
    return true
  } catch {
    // 某些环境下 replaceState 会被拦(跨域、file://)。抹不掉不是致命的:
    // 密钥仍在 fragment 里,连接照常走,只是路由仍会把它当成路径。
    return false
  }
}

stripLinkFragment()
