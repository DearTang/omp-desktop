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
 * fragment 截下来,parseLink 优先使用它。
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
