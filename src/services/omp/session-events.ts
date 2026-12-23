/**
 * omp RPC 帧类型清单：会话事件白名单 + 控制帧。
 *
 * **为什么需要这份清单。** omp 默认把所有会话事件都推给客户端（RpcAgentEvent 联合，
 * 31 类），其中 `cache_warming_*` / `irc_message` / `tool_stream_update` 等我们
 * 不消费——它们仍然要经 Rust 侧 `app.emit_to` → Tauri IPC → 渲染层 JSON.parse
 * 走一遍，纯浪费。
 * 18.4.5 起 omp 支持 `set_event_filter`，只下发清单内的事件类型。
 *
 * **关键前提（已对 18.8.4 源码取证）：过滤只作用于会话事件。** 控制帧走独立 emit
 * 路径，无条件绕过 `set_event_filter`——包括 `extension_ui_request`（OAuth 登录的
 * open_url/input、工具确认弹窗全靠它），所以设白名单**不会**打断任何对话框。
 * 服务端实现见 omp `rpc-session-events.ts` 的 `RpcSessionEventForwarder.forward()`：
 * `if (this.#events && !this.#events.has(type)) return`，而控制帧根本不进这个函数。
 *
 * **维护约定：** 新增任何 `applyFrame` 分支或 `onFrame` 里的类型判断时，必须把该类型
 * 归入下面两张表之一，否则它会被挡在过滤之外、表现为「功能静默失效」而非报错。
 * `tests/omp-event-filter.test.ts` 扫描源码强制这条约定。
 */

/**
 * 放行给客户端的会话事件类型（omp `RpcAgentEvent` 联合的子集）。
 *
 * 只列我们真正消费的类型；未列出的会话事件被 omp 挡住（省 IPC 与渲染开销）。
 *
 * **注意：侧问（btw）的帧不在这里。** `btw_delta` / `btw_record` 属于通知联合
 * （RpcNotification）而非会话事件联合，omp 侧由独立 emit 路径下发，不受本白名单
 * 影响——见下方 CONTROL_FRAME_TYPES。实测确认：设了白名单后 btw_record 照常到达。
 */
export const SESSION_EVENT_ALLOWLIST: readonly string[] = [
  // 回合生命周期（streaming 状态机、状态补拉）
  'agent_start',
  'agent_end',
  'turn_end',
  // 消息流（正文渲染）
  'message_start',
  'message_update',
  'message_end',
  // 工具卡片
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  // 模型与思考档位（帧不带数据，靠它触发 get_state 补拉）
  'model_changed',
  'thinking_level_changed',
  // fast_mode_changed：防御性收录——现有 applyFrame 有该分支，而当前 omp 的
  // RpcAgentEvent 联合里没有它（fast 模式经 get_state.fastModeEnabled 同步）。
  // 留着不影响（多余条目不会被比对），删掉则有「omp 真发了却被挡」的风险。
  'fast_mode_changed',
  // 上下文压缩 / 自动重试（用户可见的系统行）
  'auto_compaction_start',
  'auto_compaction_end',
  // 手动压缩（18.13.3+）：RPC `compact` / `/compact` 会先 abort 当前 live turn 再压缩，
  // 没有这对帧时用户看到的是「回合凭空停了 → 一个压缩完成的 toast」，中间发生过什么
  // 无从得知。老版本 omp 不发即无渲染，天然降级。
  'manual_compaction_start',
  'manual_compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  // 模型降级链可见性（18.4.x 新增）：不加则用户只看到裸 model_changed，不知为何换模型
  'retry_fallback_applied',
  'retry_fallback_succeeded',
  // 计划任务：清单变化帧（19.8.7+，带完整 phases，桌面端直写面板、不必再补拉
  // get_state）与引擎判定计划作废后的清空信号（todo_reminder 桌面端不消费，
  // 已从白名单移除，省一次 IPC 下发）
  'todo_updated',
  'todo_auto_clear',
  // 系统提示（扩展 notice / omp 自身提示）
  'notice',
  // 预留：目标模式（goal）与队列快照当前未接 UI，但事件量极小，
  // 收录以避免未来接入时踩「忘了加白名单 → 静默无数据」这个坑。
  'goal_updated',
  'queue_update',
  // 行为可观测（均为低频、用户可见的「刚才为什么这样」）：
  // - ttsr_triggered：时间旅行流规则命中，引擎会中断重发——不显示的话用户只看到
  //   内容凭空重来一遍，无从解释；
  // - config_warnings_changed：config.yml / 发现层的警告，是配置错误的唯一权威来源，
  //   不放行则坏配置完全静默；
  // - advisor_yielded：第二模型审查产出了笔记（笔记本体走 custom 消息，已渲染），
  //   这帧只补一句「审查确实跑了」，避免用户把那条笔记误当成主模型的自我修正；
  // - advisor_cost_changed **不再放行**：omp 在会话初始化时会无条件 emit 一次裸的
  //   该事件（费用恢复的完成信号，不带金额），顾问没开时也照发；翻成系统行等于
  //   凭空报一笔不存在的开销。实测它还抢在 `set_event_filter` 生效前就发出，单靠
  //   白名单挡不住——transcript 里对应的渲染分支也已删除，两层一起才彻底不显示。
  'ttsr_triggered',
  'config_warnings_changed',
  'advisor_yielded',
  // 19.4.10+：主回合边界等待顾问审查赶上，期间界面需提示等待且不触发卡死恢复
  'advisor_catchup_start',
  'advisor_catchup_end',
] as const

/**
 * 不受 `set_event_filter` 约束的控制帧。
 *
 * 这些帧在 omp 侧由独立 emit 路径下发（`extension_ui_request` 走 UI 桥、
 * `prompt_result`/`session_settled` 走请求生命周期、`subagent_*` 走注册表、
 * `rpc_chunk` 是传输层分片），**白名单里有没有它们都不影响下发**。
 * 列在这里是为了：1) 契约测试能区分「该放行」与「本来就绕过」；
 * 2) 给后来者一份「这些帧为什么不在白名单里」的答案。
 */
export const CONTROL_FRAME_TYPES: readonly string[] = [
  // 握手与请求应答
  'ready',
  'response',
  // 传输层分片（v2 大帧重组）
  'rpc_chunk',
  // 宿主交互（对话框；OAuth 登录与工具确认依赖此路，务必勿动）
  'extension_ui_request',
  // 请求生命周期
  'prompt_result',
  'session_settled',
  // 会话元信息与命令目录
  'session_info_update',
  'available_commands_update',
  'command_output',
  // 运行时事件上报
  'config_update',
  'extension_error',
  // 循环模式（19.8.7+）：omp 把它放在通知联合（RpcNotification）里下发，不经事件过滤；
  // 帧内带完整 LoopState 或 null，由 transcript 的 loop_updated 分支直写状态。
  'loop_updated',
  // 子智能体（由 set_subagent_subscription 单独控档，不走事件过滤）
  'subagent_lifecycle',
  'subagent_progress',
  'subagent_event',
  // 侧问（btw）流式帧：omp 把它们放在通知联合里，不经会话事件通道
  'btw_delta',
  'btw_record',
  // 宿主工具 / 宿主 URI（协议 v2，本客户端未使用）
  'host_tool_call',
  'host_tool_cancel',
  'host_uri_request',
  'host_uri_cancel',
  // 实时语音（本客户端未使用）
  'live_phase',
  'live_levels',
  'live_transcript',
  'live_end',
  // 语音听写：同样是通知联合帧，在 rpc-client 的 onFrame 里经 isDictationFrame 分流给
  // 输入栏（不进转录），不依赖事件过滤；列在这里只是标明「本来就绕过」。
  // dictation_levels 为 19.8.3+ 的麦克风电平（RMS 0–1，录制期间每 100ms 至多一帧）。
  'dictation_state',
  'dictation_transcript',
  'dictation_levels',
  'dictation_end',
] as const

/**
 * `set_event_filter` 的 messageUpdates 档位。
 *
 * **必须与 Rust 侧 `agent.rs` 的 MessageUpdateCoalescer 联动。**
 * `'full'`：omp 每帧重发累积全文，合流器「取最新一帧」即可（当前实现）。
 * `'delta'`：omp 把 message 收缩为 `{role}` 并去掉 assistantMessageEvent.partial，
 * 合流器必须改成拼接增量，否则静默丢字。
 */
export const MESSAGE_UPDATES_MODE: 'full' | 'delta' = 'full'
