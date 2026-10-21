# 03 · API 层规范

## 架构

```
views/components（消费方）
   ↓ 只 import 命名函数与类型
api/<domain>.ts（一域一文件）
   ↓
api/index.ts（axios 实例：token 注入、401 登出、滑动续期）【框架】
```

**红线：页面/组件/store 禁止直接 `import http from '@/api'` 发请求。**
所有 URL、参数名、响应类型必须收敛在 api 模块里。（历史上 7 个管理页直连 http，
改后端路由时要全局搜 URL 字符串才能找全，已全部收敛。）

## 文件与命名

- 文件名：**kebab-case**，一个业务域一个文件（`push-log.ts`、`exit-analysis.ts`、`stock-pool.ts`）。
- 函数名：动词前缀 `get / create / update / delete / run / stop ...`，后接资源名：`getUsers`、`createTask`、`assignRolePermissions`。
- **禁止** `apiXxx` 前缀、禁止裸 `export const xxx = () => http.get(...)` 箭头风格、统一 `export async function`。
- 与 store action 同名冲突时，import 加别名：`import { login as loginApi } from '@/api/auth'`。

## 模块模板

```ts
/**
 * <域> API。
 *
 * 包含：一句话列出本文件的接口能力。
 */
import http from './index'
import type { PagedResponse } from './index'

export interface DemoItem {   // 响应实体：字段与后端 snake_case 对齐
  id: number
  name: string
  created_at: string
}

export interface DemoQuery {  // 查询参数：可选字段用 ?
  page?: number
  page_size?: number
  name?: string
}

export interface DemoCreate {
  name: string
}

export async function getDemos(params: DemoQuery = {}): Promise<PagedResponse<DemoItem>> {
  return http.get('/demos/', { params })
}

export async function createDemo(data: DemoCreate): Promise<DemoItem> {
  return http.post('/demos/', data)
}

export async function updateDemo(id: number, data: Partial<DemoCreate>): Promise<void> {
  return http.put(`/demos/${id}`, data)
}

export async function deleteDemo(id: number): Promise<void> {
  return http.delete(`/demos/${id}`)
}
```

要点：

1. **类型必填**：每个函数都有显式返回类型；实体/查询/提交三类 interface 都导出，页面不再自造类型。
2. **分页统一**：响应 `Promise<PagedResponse<T>>`（`{ items, total }`），参数 `page` / `page_size`。
3. **空参不传**：可选筛选用 `xxx: filter.xxx || undefined`，让 axios 自动丢弃（与"仅非空传参"约定一致）。
4. 命名与后端路由对齐：`/api/users/` ↔ `api/users.ts`。

## 错误处理约定（消费方）

```ts
// 交互操作（提交/删除）：toast 后端 detail，兜底固定文案
try {
  await createDemo(form)
  ElMessage.success('已创建')
} catch (e: any) {
  ElMessage.error(e.response?.data?.detail || '操作失败')
}

// 列表加载：有 error-state UI 的页面置错误态（如 UserManage），否则 toast

// 静默加载（下拉选项等辅助数据）：catch 空处理 + 注释说明
```

禁止：整页 `try { ... } catch {}` 吞掉主流程错误；禁止 `(res as any).items`（api 有类型后直取）。

## axios 封装能力（api/index.ts，框架）

- `baseURL = VITE_API_BASE || '/api'`，timeout 120s。
- 请求拦截：注入 `Authorization: Bearer`；无操作过期检查（1h，rememberMe 豁免）。
- 响应拦截：读 `x-new-token` 滑动续期；401 自动登出并跳登录；**剥壳返回 `res.data`**（api 函数里拿到的直接是业务 JSON）。

新增通用协议（如新 token 头、trace id）只改 `api/index.ts`，不许在业务模块散写。
