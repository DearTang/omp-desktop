# 发布条目暂存

打包流程的唯一变更来源（规则见 AGENTS.md「打包」节）：
平时每完成一个功能 / 修复 / 优化，在「待发布条目」下追加一行
`- <emoji> <一句话描述>`（✨新增 / 🛠️优化 / 🐛修复 / 🔒安全），
与跑测试同属「改完了」的一部分；纯讨论 / 无代码变更不追加。

打包时把本节汇总进 CHANGELOG.md 的新小节，然后清空本节
（保留标题与 baseline 结构），并把 baseline 更新为刚发布的版本。

## 待发布条目

baseline: v1.88.0
- 🛠️优化 侧问问答改用与主会话一致的 MessageRow 渲染（提问带引导竖线、回答为正文流），不再是一块加粗文字，问题与回答一眼可分
- 🛠️优化 升级 myui 到 v1.9.9：表单弹窗宽度改用 size 档位（sm/md/lg）不再手写中间值，键盘输入法守卫统一走库导出的 isImeKeyEvent 并补上 keyCode 229 兜底（修中文组字期误触发快捷键）
- 🐛修复 升级 myui 到 v1.9.15：MyTooltip 的 enterable 默认改为 false，鼠标从图标滑到提示气泡上不再常驻不散（原跟随 Element Plus 的 true，内容层 mouseenter 会重新打开气泡）
- 🐛修复 悬浮面板不再多实例：球上晃动连发 mouseenter 时并发建窗被互斥锁串行化，修掉「多出一个面板、既收不掉点 ✕ 也无效」的问题（日志里同一毫秒曾打出 8 条「面板窗口已创建」）
- 🛠️优化 overlay 按钮文案注入改用 myui 库原生的 setOverlayLabels，删掉本仓复制的 overlay-labels.ts 薄封装（此前库不含该能力，两处实现必然漂移）
- 🛠️优化 分页档位收口到 myui 的 DEFAULT_PAGE_SIZES：usePagination 与 useTableQuery 不再各自硬编码 [20,50,100]，改漏一处就会出现「表格 200 条一页、分页器只给 100」
- 🛠️优化 命令管理弹窗按 myui v1.9.7 表单规范改造：裸 el-dialog/el-form 换成 MyDialog size="sm" + MyForm，去掉手写的 width="560px" 与 label-width="104px" 中间值
