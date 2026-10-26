import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'

/**
 * 守护测试：面板源码里 t('xxx') 引用的词条必须在语言包中真实存在。
 * 运行时才暴露的 [intlify] Not found 警告（例如把键名拼成 configRoleStorageGlobal）
 * 在这里就会失败，避免只在 UI 上显示成键名。
 */
const ROOT = process.cwd()
const FILES = [
  'src/views/settings/index.vue',
  'src/views/workbench/components/ToolCard.vue',
  'src/views/workbench/components/TranscriptRawOutput.vue',
  'src/views/settings/components/OmpConfigPanel.vue',
  'src/views/settings/components/ContextFilesPanel.vue',
  'src/views/settings/components/PluginsPanel.vue',
  'src/views/settings/components/ProviderLoginPanel.vue',
  'src/views/settings/components/ProviderLoginDialog.vue',
  // 凭据管理（登出）：凭据类型/在用于/剩余来源提示等词条同样要守护
  'src/views/settings/components/ProviderLogoutDialog.vue',
  // 子智能体控制台：取消/插话的词条同样要守护
  'src/views/workbench/components/SubagentPanel.vue',
  'src/views/workbench/components/UiRequestDialog.vue',
  'src/views/workbench/components/QuestionHistoryPanel.vue',
  // 侧问面板（btw）：状态/追问/错误文案同样要守护
  'src/views/workbench/components/BtwPanel.vue',
  // 目标模式（goal）：状态/预算/生命周期文案同样要守护
  'src/views/workbench/components/GoalChip.vue',
  'src/views/settings/components/ModelsPanel.vue',
  'src/views/settings/components/AutoRetryPanel.vue',
  // 自动切换：规则/执行按钮与执行记录弹窗的词条同样要守护
  'src/views/settings/components/AutoSwitchPanel.vue',
  'src/views/settings/components/UsagePanel.vue',
  'src/views/settings/components/UsageHeatmap.vue',
  'src/views/settings/components/UsageDonut.vue',
  'src/views/settings/components/RemoteControlPanel.vue',
  'src/views/workbench/components/TerminalDock.vue',
  'src/views/workbench/components/GitPanel.vue',
  'src/views/workbench/components/GitDiffView.vue',
  'src/views/workbench/components/GitCommitGraph.vue',
  'src/views/workbench/components/ComposerBar.vue',
  // 快捷提示词条：临时提示词的新增 / 删除 / 撤销与管理入口文案同样要守护
  'src/views/workbench/components/QuickPromptBar.vue',
  // 转录区：状态条芯片（重试取消 / 用量限制）、分享确认、引擎压缩开关的词条同样要守护
  'src/views/workbench/components/TranscriptPane.vue',
  // 任务面板三件套：概览（TaskHudPanel）+ 右侧详情窗口与其两个详情面板，
  // 终端/子智能体的时间行、命令全文、会话记录词条同样要守护
  'src/views/workbench/components/TaskHudPanel.vue',
  'src/views/workbench/components/TaskSidePanel.vue',
  'src/views/workbench/components/TerminalRunPanel.vue',
  'src/views/workbench/components/AgentDetailPanel.vue',
  // 上下文面板：引擎自动压缩开关的词条同样要守护（/slow 开关在 ComposerBar 里）
  'src/views/workbench/components/ContextPanel.vue',
  // 能力面板（技能 / MCP / 扩展状态三段，含 MCP 静默失败警示）
  'src/views/workbench/components/CapabilityPanel.vue',
  // 项目会话统计弹窗 + 它的共用展示件（四分类网格 / 汇总指标 / 按模型分布）
  'src/views/workbench/components/SessionStatsDialog.vue',
  'src/views/workbench/components/UsageBreakdownGrid.vue',
  'src/views/workbench/components/UsageSummaryRows.vue',
  'src/views/workbench/components/ModelBreakdownList.vue',
  // 会话树视图（已并入历史问题面板）：节点操作与分叉提示的词条同样要守护
  'src/views/workbench/components/SessionTreeView.vue',
  'src/views/workbench/components/SessionMemoriesPanel.vue',
  'src/views/workbench/components/MarkdownCodeBlock.vue',
  'src/views/workbench/index.vue',
  // 侧栏：排序切换 / 拖拽手柄 / 失败提示等词条同样要守护
  'src/layouts/WorkbenchSidebar.vue',
  'src/layouts/components/SidebarSessionRow.vue',
  // 悬浮面板：可重置额度区（登录引导、重置确认与结果）的词条同样要守护
  'src/views/float-panel/index.vue',
]

/** 源码（含模板）中出现的 t('a.b.c') 字面量键 */
function usedKeys(source: string): string[] {
  const keys = new Set<string>()
  for (const match of source.matchAll(/\bt\(\s*'([A-Za-z0-9_.]+)'/g)) {
    keys.add(match[1])
  }
  return [...keys]
}

describe('omp 面板词条完整性', () => {
  it('组件引用的词条在中英语言包中都存在', () => {
    const missing: string[] = []
    let checked = 0

    for (const file of FILES) {
      const source = readFileSync(resolve(ROOT, file), 'utf8')
      for (const key of usedKeys(source)) {
        // 只校验项目自定义命名空间（框架通用键由 MyUI 自身测试覆盖）
        if (!key.startsWith('omp.')) continue
        checked += 1
        for (const locale of ['zh-CN', 'en'] as const) {
          if (!i18n.global.te(key, locale)) missing.push(`${file} → ${key} (${locale})`)
        }
      }
    }

    expect(checked).toBeGreaterThan(20)
    expect(missing).toEqual([])
  })
})
