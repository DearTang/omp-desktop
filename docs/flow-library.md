# 流程库（可复用任务）

把重复做过的事固化成「流程」，统一入口在侧栏顶部（原 Agent 管理按钮位置）。
本文写清数据来源、运行链路、沉淀规则与边界，改这条链路前先读它。

## 1. 定位

流程库是**编目层**，不是第七套执行机制：

| 类型 | 真相 | 运行方式 |
|---|---|---|
| 技能 | `~/.omp/agent/skills/<名>/SKILL.md`（或项目 `.omp/skills`） | 新建会话发送 `/skill:<名> [参数]` |
| 命令 | `<cfg>/commands/<名>.md` | 新建会话发送 `/<名> [参数]` |
| 工作流 | `.pi/workflows/.../saved/*.json` | 打开工作流中心（不在这里执行） |
| 定时任务 | localStorage（`omp-schedules`） | 打开定时任务面板 |

流程库只存元数据（标签、使用次数、忽略的候选）。原生文件是真相：
文件被删/改名后条目标「已不存在」，不自动消失，也不丢用户整理过的标签。

**为什么默认落技能**：omp 在会话启动时把所有技能的名称与描述放进系统提示，
模型能自动发现并匹配；命令只在用户输入 `/` 时出现。要「问模型它会告诉你有
哪些能力」，任务就必须是技能。

## 2. 存储

- 元数据：localStorage `ompdesktop-flow-library`（`entries` / `dismissed` /
  `pendingDrafts`）。清缓存会丢标签、统计与待审核草稿，原生文件仍在，
  条目可由扫描重建。
- 技能备份：`~/.omp/agent/.ompdesktop/skill-backups/<技能名>/<时间戳>/`
  （整目录快照，含 `scripts/`，保留 10 份）。
- 写入前自动备份：`save_skill` 覆盖、附件写入覆盖、回滚前。

## 3. 运行链路

```
FlowLibraryDialog 点运行
  → flowLibraryStore.requestRun({ text, cwd, mode })
  → router.push('/workbench?task=new&cwd=...&flow=<id>')
  → workbench/index.vue 的 watch 消费一次（consumeRun）
  → setActiveWorkspace → welcomeDraft = text → sendWelcomeMessage()
```

- 路由只带 `flow` id 作为触发信号，正文在 store 里，避免长文本进 URL。
- `mode: 'prefill'` 只回填输入框，不自动发送。
- 技能类不弹参数框；命令类运行前弹一次参数输入（`argumentHint` 只是提示文案）。
- 运行时 `touch()` 记使用次数，纯本地，不做会话回填。

## 4. 沉淀

只保留显式入口，不做任何自动候选（不扫描提问索引、不统计工作流运行次数）：

1. 会话输入栏点「存为流程」，弹窗填写用途说明；
2. 读取当前会话的处理过程（用户问题、助手回复、工具名与成败；长会话保留
   头尾，默认上限 1.2 万字符）；
3. 作为侧问（btw）发给当前会话模型，要求只输出一个 JSON：技能或动态工作流；
4. 校验后存入流程库「待审核」（localStorage 的 `pendingDrafts`），**不落盘**；
5. 在「待审核」里点审核：技能草稿进技能编辑器，工作流草稿进工作流中心；
   用户确认保存后才写 `SKILL.md` / 工作流定义，保存成功自动移除草稿。

生成依赖当前会话进程存活；会话已退出或属于远程会话时直接提示原因，不静默
退化成模板填空。侧栏徽标显示待审核草稿数，不再是「重复问题提醒」。

## 5. 演进与回滚

- 编辑器读 `SKILL.md` 正文（`read_capability_file`），保存走 `save_skill`：
  Rust 侧保留桌面端不管理的 frontmatter 字段（`origin` / `version` 等），
  并在覆盖前备份。
- 历史版本列表来自备份目录，可一键回滚（回滚前先把当前状态再备份一份）。
- 附件只允许 `scripts/` / `assets/` / `references/`，单文件 ≤ 8MB，拒绝路径穿越。
- 「仅手动调用」写 frontmatter `hide: true`：不进模型自动匹配，`/skill:<名>`
  仍可用。

## 6. 与记忆、工作流的边界

- **记忆**：桌面端 RPC 会话默认 `memory.backend: off`，记忆工具不注册。流程库
  不读写记忆，也不做双向同步——任务正文是权威，记忆是背景上下文且会过时。
  开启 local 记忆后端会生成 `memories/<project>/skills/` 的程序性手册，
  语义与流程库重叠，但不在技能发现目录里；权威以流程库为准。
- **动态工作流**：适合单次多 agent 编排。流程库可以引用工作流，但不在 DAG 里
  承载日常「一段带参数的提示词」。
- **提示词库 / 人格**：互不引用。提示词是输入区短语，人格是角色定义。

## 7. 权限与远程端

新增的 Tauri 命令与远程分档（`src/services/omp/remote-cmd-policy.ts`）：

| 命令 | 档位 | 说明 |
|---|---|---|
| `read_capability_file` | read | 只读技能/命令目录内文本，扩展名与 256KB 上限 |
| `skill_list_files` | read | 只列路径/大小/时间 |
| `skill_write_file` | deny | `source_path` 由调用方给，复制进技能目录后又能被 `read_capability_file` 读回——等于任意绝对路径读取通道（与 `read_project_file` 同级）；远程端也没有本地文件选择器 |
| `skill_restore_backup` | write | 回滚技能目录（目录与备份 id 均受 Rust 侧校验） |

远程端（手机/浏览器）共享同一份 `src/`，可浏览与运行；`save_skill` / `skill_restore_backup`
等写操作需要可控制房间，附件复制（`skill_write_file`）对远程端关闭。

## 8. 已知限制

- 检索是多词 + 中文二元组，不是语义搜索；真正「只记得大概」的路径是直接问模型
  （技能描述进系统提示）。
- 工作流/定时条目只做发现与跳转，不在流程库内编辑或运行。
- 命令类条目的正文编辑仍去设置页「斜杠命令」。
- 使用统计只记流程库里的点击；模型自动触发的次数暂未回填。
- 技能描述会进系统提示：条目多时注意「仅手动调用」与项目作用域，控制上下文成本。
