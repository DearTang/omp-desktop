新增 ZCode 套餐通道本机转发器（模型请求在本地补齐成 ZCode 客户端同款形状后再发往网关），会话顶栏与输入栏按反馈收薄并统一高度。

### Added

- **ZCode 套餐通道本机转发器**：模型请求经本机 127.0.0.1 转发器再发往 zcode.z.ai 网关的 ultra 路径，由转发器补齐 omp SDK 层发不出的客户端同款请求形状——每请求重新生成的 attribution 头（`x-request-id` / `x-zcode-trace-id` / `x-query-id` / `x-session-id`）、`x-api-key` + `Authorization: Bearer` 双鉴权头、`ZCode/{ver} ai-sdk/anthropic` 的 User-Agent、请求体 `metadata.user_id`；SSE 流逐块透传不缓冲，打字机输出不受影响。转发器不存路由也不存密钥（`x-api-key` 沿用 omp 请求自带那把，令牌头只挡本机其它进程蹭用）；模型管理里重新保存套餐通道供应商即启用（baseUrl 自动指向 `http://127.0.0.1:{port}/{供应商}/anthropic`），转发器不可用自动回落远端 ultra 直连，端口漂移时自动同步 models.yml，连接测试对套餐通道可用

### Changed

- **会话顶栏窄窗口分级收纳**：状态条按自身实际宽度依次收纳次级读数（导出 HTML 按钮 → 速度对 → 累计用时 → 历史芯片），最右的上下文容量胶囊在窄窗口下不再被裁半；会话名与容量胶囊到最后都保持完整
- **顶栏与输入卡收薄、高度统一**：顶栏状态条与底部输入卡内边距收薄一档（12px → 8px，保持两卡同构），静置输入框高度从约 4 行压到与顶栏一致的 36px（输入时仍自动长高；欢迎页输入卡同源生效）
