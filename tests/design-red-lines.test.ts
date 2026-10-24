/**
 * 设计红线静态守卫：docs/11-dev-and-ui-spec.md 第 5 节与 docs/12-design-review.md
 * 第 1 条总纲的机械部分。
 *
 * 为什么用源码扫描而不是 lint：仓库没有 eslint 配置，而这四类违规都是固定的
 * 语法形状（标签名 / API 名 / 单位 / 变量兜底），正则可判。同理
 * tests/design-system-tokens.test.ts 也是 readFileSync 读 src/ 做断言。
 *
 * 存量怎么登记：docs/11 的规矩是「新代码零新增，存量触碰该文件时顺手清」。
 * 所以断言只盯两件事——(a) 未登记文件出现即失败；(b) 已登记文件超出登记数
 * 也失败。存量被清掉时同步删登记项，数量只减不增，登记表不会腐烂成永久豁免单。
 *
 * 2026-10-24 首次登记的基线（当时实测）：el-dialog 16 处 / 9 文件、
 * El*Message* 26 处 / 9 文件、font-size 127 处 / 42 文件、hex 兜底 51 处 / 12 文件。
 * 登记数比 docs/11 正文写的估值大（正文说 60 处 el-dialog / 130 处字号）——
 * 按实测登记，不按文档估值，否则守卫第一天就是红的。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

/** 已登记存量：file -> 数量。新代码零新增；触碰该文件时顺手清，清完删登记。 */
const LEGACY: Record<string, number> = {
  // <el-dialog>：docs/11 第 1.6 节登记的存量 + demo 陈列
  'src/layouts/components/TopBar/components/SearchMenu.vue': 1,
  'src/views/demo/sections/FeedbackSection.vue': 6,
  'src/views/settings/components/CommandsPanel.vue': 1,
  'src/views/settings/components/HooksPanel.vue': 1,
  'src/views/settings/components/McpPanel.vue': 6,
  'src/views/settings/components/PluginsPanel.vue': 34,
  'src/views/settings/components/SkillsPanel.vue': 2,
  'src/views/settings/components/SubagentsPanel.vue': 2,
  'src/views/settings/components/ToolsPanel.vue': 1,
  // ElMessage / ElNotification / ElMessageBox：MyUI 的 overlay.ts 是薄封装本身，
  // 必须调 EP 原生 API；demo / showcase 按 docs/11 第 5.5 节豁免（「demo/showcase 除外」）
  'src/components/MyUI/overlay.ts': 9,
  'src/layouts/components/TopBar/components/SettingsDrawer.vue': 1,
  'src/showcase/components/DemoBlock.vue': 2,
  'src/views/demo/sections/FormSection.vue': 1,
  'src/views/demo/sections/TableSection.vue': 3,
  'src/views/showcase/icons.vue': 2,
  'src/views/showcase/media.vue': 1,
  'src/views/showcase/upload.vue': 2,
  // 硬编码 font-size / hex 兜底：docs/11 第 5.1 节「已知待清存量」
  'src/components/AppImageViewer.vue': 2,
  'src/components/AppUpdateNotice/index.vue': 1,
  'src/components/RemoteAccessDialog/index.vue': 1,
  'src/layouts/WorkbenchSidebar.vue': 11,
  'src/layouts/components/SidebarSessionRow.vue': 1,
  'src/mobile/views/ApproveView.vue': 1,
  'src/mobile/views/ChatView.vue': 1,
  'src/mobile/views/CodeView.vue': 1,
  'src/mobile/views/TaskPanel.vue': 2,
  'src/views/demo/sections/V012Section.vue': 8,
  'src/views/settings/components/AutoRetryPanel.vue': 1,
  'src/views/settings/components/CompactThresholdDialog.vue': 1,
  'src/views/settings/components/ContextFilesPanel.vue': 5,
  'src/views/settings/components/MarketplaceSourcesDialog.vue': 3,
  'src/views/settings/components/ModelsPanel.vue': 4,
  'src/views/settings/components/PersonasPanel.vue': 3,
  'src/views/settings/components/PluginDetailDialog.vue': 6,
  'src/views/settings/components/PromptsPanel.vue': 4,
  'src/views/settings/components/RemoteControlPanel.vue': 1,
  'src/views/settings/components/ResourceListPanel.vue': 1,
  'src/views/settings/components/UsageDonut.vue': 2,
  'src/views/settings/components/UsagePanel.vue': 1,
  'src/views/settings/index.vue': 4,
  'src/views/workbench/components/AgentDetailPanel.vue': 4,
  'src/views/workbench/components/CapabilityPanel.vue': 1,
  'src/views/workbench/components/ComposerBar.vue': 11,
  'src/views/workbench/components/MarkdownCodeBlock.vue': 1,
  'src/views/workbench/components/MessageRow.vue': 5,
  'src/views/workbench/components/ModelPicker.vue': 3,
  'src/views/workbench/components/PersonaChip.vue': 1,
  'src/views/workbench/components/ProjectTypeBadge.vue': 1,
  'src/views/workbench/components/QuestionHistoryPanel.vue': 2,
  'src/views/workbench/components/ScheduleManagerDialog.vue': 2,
  'src/views/workbench/components/SessionTreeView.vue': 3,
  'src/views/workbench/components/SlashCommandMenu.vue': 3,
  'src/views/workbench/components/TaskHudPanel.vue': 8,
  'src/views/workbench/components/TaskSidePanel.vue': 4,
  'src/views/workbench/components/TerminalDock.vue': 1,
  'src/views/workbench/components/TerminalRunPanel.vue': 4,
  'src/views/workbench/components/ToolCard.vue': 2,
  'src/views/workbench/components/ToolGroupRow.vue': 2,
  'src/views/workbench/components/TranscriptPane.vue': 5,
  'src/views/workbench/components/TranscriptRawOutput.vue': 6,
  'src/views/workbench/components/WorkflowGraphEditor.vue': 4,
  'src/views/workbench/index.vue': 6,
}

function walkSource(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(resolve(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      walkSource(rel, out)
      continue
    }
    if (/\.(vue|ts)$/.test(entry.name)) out.push(rel)
  }
  return out
}

/** file -> 该文件的违规行号；只遍历 src/ 一次，四条红线共用同一份文件清单 */
function countByFile(pattern: RegExp): Map<string, number[]> {
  const counts = new Map<string, number[]>()
  for (const file of walkSource('src')) {
    const lines = readFileSync(resolve(ROOT, file), 'utf8').split(/\r?\n/)
    lines.forEach((text, index) => {
      if (pattern.test(text)) {
        const at = counts.get(file)
        if (at) at.push(index + 1)
        else counts.set(file, [index + 1])
      }
    })
  }
  return counts
}

/** 超限的违规：未登记文件按 0 计，已登记文件按登记数计 */
function overflow(pattern: RegExp): string[] {
  const messages: string[] = []
  for (const [file, lines] of countByFile(pattern)) {
    const allowed = LEGACY[file] ?? 0
    const excess = lines.length - allowed
    if (excess <= 0) continue
    messages.push(`${file}:${lines.join(',')}  ${excess} 处超出登记数 ${allowed}`)
  }
  return messages
}

describe('设计红线静态守卫', () => {
  it('扫描范围覆盖整个 src/（guard 本身不能空转）', () => {
    expect(walkSource('src').length).toBeGreaterThan(50)
  })

  it('新代码不新增 <el-dialog>（弹层唯一入口 MyDialog，docs/11 第 1.1 节）', () => {
    expect(overflow(/<el-dialog[\s/>]/).join('\n')).toBe('')
  })

  it('新代码不新增 ElMessage / ElNotification / ElMessageBox 调用', () => {
    expect(overflow(/\bEl(?:Message|Notification|MessageBox)\s*\./).join('\n')).toBe('')
  })

  it('新代码不新增硬编码 font-size（一律 $fs-* / var(--fs-*)，docs/11 第 5.1 节）', () => {
    expect(overflow(/(?:^|[;{\s])font-size\s*:\s*\d+(?:\.\d+)?px/).join('\n')).toBe('')
  })

  it('新代码不新增 var(--token, #hex) 兜底色（渲染的是 EP 旧色板）', () => {
    expect(overflow(/var\(\s*--[a-zA-Z0-9-]+\s*,\s*#[0-9a-fA-F]{3,8}\s*\)/).join('\n')).toBe('')
  })
})
