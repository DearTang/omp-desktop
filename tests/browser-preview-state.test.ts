import { describe, expect, it } from 'vitest'
import { closeSidePanel, openSidePanel, type SessionUiState } from '@/views/workbench/components/session-ui-state'

function state(): SessionUiState {
  return {
    btwOpen: false, subagentsOpen: false, memoriesOpen: false, historyOpen: false,
    contextPanelOpen: false, capabilityPanelOpen: false, hudCollapsed: false,
    hudProcOpen: true, hudTerminalOpen: false, hudAgentsOpen: true, hudMyTerminalOpen: false,
    focusedAgentId: '', sideTabs: ['git'], sideTab: 'git', previewUrl: '', previewScreenshot: '',
    focusedRunId: '', focusedFilePath: '', focusedFileRoot: '', focusedFileLine: 0,
    focusedFileEndLine: 0, changePreselect: null, changeRequest: 0,
    fileDraftDirty: false, selectedSubagentId: '', forceExpanded: null,
    infoBarExpanded: null, infoOpen: false, proseOnly: false, planNotes: {},
    focusedWorkflowAgentId: '', focusedWorkflowAgentTick: 0,
  }
}

describe('预览侧窗状态', () => {
  it('按固定顺序打开并关闭，不产生幽灵面板', () => {
    const ui = state()
    openSidePanel(ui, 'preview')
    expect(ui.sideTabs).toEqual(['git', 'preview'])
    expect(ui.sideTab).toBe('preview')
    openSidePanel(ui, 'files')
    expect(ui.sideTabs).toEqual(['files', 'git', 'preview'])
    expect(closeSidePanel(ui, 'preview')).toBe(true)
    expect(ui.sideTab).toBe('files')
    expect(ui.sideTabs).not.toContain('preview')
  })
})
