# 缓存与发布

前端更新检测依赖构建产物根目录的 `version.json`。每次生产构建会输出：

```json
{
  "buildId": "本次部署的唯一标识",
  "semver": "0.1.0",
  "buildTime": "2026-09-11T00:00:00.000Z"
}
```

`semver` 仅用于产品版本展示，`buildTime` 用于诊断；客户端只用 `buildId` 是否不同来判断部署更新。CI 应通过 `BUILD_ID` 注入全局唯一、不可复用的发布标识（例如提交 SHA 或发布流水线 ID）；未注入时 Vite 使用语义版本和构建时间生成标识。

## Cache-Control

不同资源必须使用不同缓存策略：

| 资源 | 建议响应头 | 原因 |
| --- | --- | --- |
| `index.html` | `Cache-Control: no-cache` | 每次访问都向源站验证入口，避免长期引用旧资源清单 |
| `version.json` | `Cache-Control: no-store, max-age=0` | 轮询必须观察到最新部署；客户端也使用 `cache: no-store` 和查询参数 |
| 带内容哈希的 `/assets/*` | `Cache-Control: public, max-age=31536000, immutable` | 文件名随内容变化，可安全长期缓存 |
| 不带内容哈希的静态文件 | `Cache-Control: no-cache` | 发布后需要重新验证 |

CDN 规则应覆盖实际 `base` 路径。例如部署到 `/console/` 时，规则目标是 `/console/index.html`、`/console/version.json` 与 `/console/assets/*`。不要让 CDN 的默认长期缓存规则覆盖 `version.json`。

## 原子发布

不要直接覆盖正在服务的目录。建议流程：

1. 在新目录完整上传本次构建产物，例如 `releases/<buildId>/`。
2. 校验 `index.html`、`version.json` 和关键 assets 均已上传且可读取。
3. 用软链接切换、目录重命名或平台提供的 release promotion 一次性切换当前版本。
4. 最后再刷新 CDN 的 `index.html` 与 `version.json`；带哈希 assets 无需清除缓存。
5. 发布失败时保持旧 release 指针不变；回滚时将指针原子切回上一个完整 release。

这样不会出现新 `index.html` 已生效但新 chunk 尚未上传的半发布状态。

## 保留旧 chunk

发布切换后仍有用户停留在旧页面，旧页面可能继续请求其构建清单中的懒加载 chunk。至少保留上一版 assets，推荐按最长页面会话或业务回滚窗口保留最近若干完整 release，不要在发布切换时立即删除旧 chunk。

路由层会在识别到动态 import/chunk 加载失败时，用当前 `buildId` 添加缓存破坏参数并通过 `location.replace` 自动刷新。每个 `BASE_URL + buildId` 在单个标签页会话中最多自动刷新一次；如果服务器没有保留所需旧 chunk且刷新后问题仍存在，不会形成刷新循环。该自愈是兜底，不能替代原子发布和旧资源保留。

## 生产安全响应头

缓存策略之外，生产网关/CDN 必须下发安全响应头。仓库提供 `deploy/nginx.example.conf` 作为起点；请按实际 API、图片与字体域调整：

```text
Content-Security-Policy: default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://明确的API域名; upgrade-insecure-requests
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
Strict-Transport-Security: max-age=31536000; includeSubDomains
```

说明：Element Plus 会使用行内 style，因此基线暂时保留 `style-src 'unsafe-inline'`；不得为脚本增加 `unsafe-eval`。CSP、安全头和 Cache-Control 必须由真实 HTTP 响应下发，HTML `<meta>` 不能替代生产网关配置。

## 多应用与子路径

版本轮询、稍后提醒和 chunk 刷新标记都按 `import.meta.env.BASE_URL` 隔离。多个应用共享域名或 `localStorage` 时，应为每个应用配置稳定且不同的 Vite `base`，并确保反向代理保留该路径下的 `version.json` 和 assets。
