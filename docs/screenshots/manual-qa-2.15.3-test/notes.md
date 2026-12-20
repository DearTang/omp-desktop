# 2.15.3-test 真机测试收口

运行环境：Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test；build 2.15.3-test-1797732656；PID 14392；omp 19.8.4；Cargo 2.15.3。

## 本轮结果

- QA-039：项目菜单打开、限高、名称/路径搜索、空态、Esc 关闭、选择闭环，以及今日用量比例条和悬浮提示均有真实 WebView2 证据；未配置远程主机，远程主机搜索未完成，保留阻塞。
- QA-017：文件树打开 `docs/screenshots/workbench.png`，Image 745x467 完整渲染；Ctrl 点击后在 `screenshots - rustyfiles` 中定位，`workbench.png` SelectionItemPattern.IsSelected=True。本轮未完成关闭预览与窗口恢复，保留阻塞。
- QA-061：真实回合调用 todo、bash、task(scout)，输出 `QA061-TOOL-OK`、`QA061-AGENT-OK`、`QA061-DONE`，任务面板 `Remaining items: none`、`Overall: 2/2 done`。后续纯问答回复 `QA061-PLAIN-OK`，运行期间未调用新 todo，任务面板未展示旧待办。长任务中断与可控模型异常未形成完整闭环，保留阻塞。
- QA-064：会话态与新建会话态完成文件/目录拖拽、光标处插入、预览多行代码划选拖入；路径、行号与 json 围栏正确，原草稿保留。
- QA-066：1100+ 条长会话连续滚动与历史问题列表可见；点击早期“继续”误触分支入口，随后“加载完整会话并跳转”出现“无法定位到该条提问：完整历史已被裁剪或与当前发言不一致”，记失败。
- QA-002、QA-003：重启会终止承载本执行器的 PID 14392，未完成关闭后重开与异常标识持久化闭环。
- QA-072、QA-074：未通过本轮受控桌面流程完成隔离工作树创建/拒绝对照及安全生命周期；稳定版与测试版共享应用状态，未修改真实用户工作树。

## 证据

关键截图位于 `docs/screenshots/manual-qa-2.15.3-test/`。QA-064 实测回填值：会话文件拖入为 `@.release-notes-2.10.0.md `，目录拖入为 `@docs `；代码划选拖入生成 `@package.json#L3-L9` 与 json 围栏引用块。

## 限制

- 应用控制接口连接稳定版实例，不能用于驱动 2.15.3-test。
- 桌面输入自动化多次出现焦点/忙碌态导致提交未进入消息流；未把这些尝试计为通过。
- 磁盘空间紧张，只保留关键截图；完整临时控件树位于 `C:/Users/argus/AppData/Local/Temp/omp-qa2153-continue/`。
