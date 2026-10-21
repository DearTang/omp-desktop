/**
 * 后端统一分页响应结构（FastAPI 分页接口返回 { items, total }）。
 *
 * 原来和 axios 实例放在 `src/api/index.ts`，但那个 axios 实例是 MyUI 脚手架
 * 遗留、全仓零引用，却把 axios 拉进产物并逼着 vite.config 留一条指向
 * 127.0.0.1:8000 的代理（本项目并没有后端）。类型本身是活代码，单独放这里。
 */
export interface PagedResponse<T> {
  items: T[]
  total: number
}
