import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { confirmDialog, toast } from '@/components/MyUI'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { FILE_PREVIEW_OPEN_EVENT, FILE_TREE_OPEN_EVENT, previewFileTarget } from '@/services/omp/file-tree'
import { GIT_PANEL_OPEN_EVENT } from '@/services/omp/git-workspace'
import { sameWorkspacePath } from '@/services/omp/worktree-owners'
import { remoteRelativePath } from '@/services/omp/remote-projects'
import type { NewSessionBranchChoice } from './session-branch'
import type { SessionUiState } from './session-ui-state'
import { openSidePanel } from './session-ui-state'
import type { BrowserDetailsView } from '@/services/omp/transcript'
import type { OpenTask } from './workbench-types'

interface FileOptions {
  activeTask: Ref<OpenTask | null>
  activeSession: Ref<OmpSession | null>
  selectedRemoteHostId: Ref<string>
  currentProjectPath: Ref<string>
  currentProjectHome: Ref<string>
  sessionUi: Ref<SessionUiState>
  projectsStore: ReturnType<typeof useOmpProjectsStore>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 项目文件预览、Git 面板定位、新会话分支意图与文件域事件。 */
export function useWorkbenchFiles(options: FileOptions) {
  const {
    activeTask,
    activeSession,
    selectedRemoteHostId,
    currentProjectPath,
    currentProjectHome,
    sessionUi,
    projectsStore,
    t,
  } = options

  /** Git tab 打开时要定位的文件（工具卡路径按钮写入；空 = 不定位） */
  const gitPreselectPath = ref('')

  /** 工具卡上的文件路径 → 展开副窗口 Git tab 并定位到该文件。 */
  function openGitAtFile(path: string): void {
    gitPreselectPath.value = path
    openSidePanel(sessionUi.value, 'git')
  }

  /** 胶囊/tips → 本会话变更；指定文件时直接打开该文件的差异视图。 */
  async function openSessionChange(root: string, path: string): Promise<void> {
    const ui = sessionUi.value
    const tabId = activeSession.value?.tabId
    if (!await confirmDiscardFileDraft()) return
    // 确认框期间可能切会话；旧请求不能落到新会话的副窗口。
    if (activeSession.value?.tabId !== tabId || sessionUi.value !== ui) return
    ui.fileDraftDirty = false
    ui.changeRequest += 1
    ui.changePreselect = path ? { root, path, request: ui.changeRequest } : null
    openSidePanel(ui, 'changes')
  }

  /** browser 工具结果 → 预览侧窗；远程会话不把服务器 URL 当成本机服务。 */
  function openBrowserPreview(details: BrowserDetailsView): void {
    if (activeTask.value?.remoteHostId) return
    sessionUi.value.previewUrl = details.url ?? sessionUi.value.previewUrl
    const screenshot = details.screenshots?.at(-1)?.dest
    if (screenshot) sessionUi.value.previewScreenshot = screenshot
    openSidePanel(sessionUi.value, 'preview')
  }

  watch(
    () => sessionUi.value.sideTab,
    (tab, prev) => {
      if (prev === 'git' && tab !== 'git') gitPreselectPath.value = ''
    },
  )

  /** 父级发起的文件切换先确认未保存草稿；组件自己的返回与关闭已自行确认。 */
  async function confirmDiscardFileDraft(): Promise<boolean> {
    if (!sessionUi.value.fileDraftDirty) return true
    return confirmDialog({
      title: t('omp.fileViewUnsavedTitle'),
      message: t('omp.fileViewUnsavedMessage'),
      confirmButtonText: t('omp.fileViewDiscard'),
      cancelButtonText: t('common.cancel'),
      type: 'warning',
    })
  }

  /** 侧栏项目组头的「文件树」按钮 → 展开副窗口的「项目」tab。 */
  function onOpenFileTree(event: Event): void {
    const cwd = (event as CustomEvent<string>).detail ?? ''
    if (!currentProjectPath.value) {
      toast(t('omp.pickWorkspace'), { type: 'info' })
      return
    }
    if (cwd && !sameWorkspacePath(cwd, currentProjectHome.value)) {
      toast(t('omp.fileTreeOtherProject'), { type: 'info' })
      return
    }
    void confirmDiscardFileDraft().then((confirmed) => {
      if (!confirmed) return
      sessionUi.value.fileDraftDirty = false
      sessionUi.value.focusedFilePath = ''
      sessionUi.value.focusedFileRoot = ''
      sessionUi.value.focusedFileLine = 0
      sessionUi.value.focusedFileEndLine = 0
      openSidePanel(sessionUi.value, 'files')
    })
  }

  /** 会话正文里双击文件路径 → 副窗口「项目文件」直接打开该文件。 */
  function onOpenFilePreview(event: Event): void {
    if (!activeTask.value || !activeSession.value) return
    const detail = (event as CustomEvent<string | { path?: string; line?: number; endLine?: number }>)
      .detail
    const raw = (typeof detail === 'string' ? detail : String(detail?.path ?? '')).trim()
    if (!raw) return
    const givenLine = typeof detail === 'object' && detail ? Number(detail.line) : 0
    const givenEnd = typeof detail === 'object' && detail ? Number(detail.endLine) : 0
    const line = Number.isSafeInteger(givenLine) && givenLine > 0 ? givenLine : 0
    const endLine = Number.isSafeInteger(givenEnd) && givenEnd > 0 ? givenEnd : 0
    const cwd = activeTask.value.workspace
    if (!cwd) {
      toast(t('omp.fileTreeNeedWorkspace'), { type: 'info' })
      return
    }
    // 远端会话：文件域在服务器上，路径按工作区相对口径交给 FileViewPane
    // （带工作区前缀的绝对路径先剥掉；越界由远端读取的后端校验兜底）。
    if (activeTask.value.remoteHostId) {
      const workspace = activeTask.value.remoteWorkspace || activeTask.value.workspace
      const rel = remoteRelativePath(workspace, raw)
      if (!rel) {
        toast(t('omp.filePreviewOutside'), { type: 'info' })
        return
      }
      void confirmDiscardFileDraft().then((confirmed) => {
        if (!confirmed) return
        sessionUi.value.fileDraftDirty = false
        sessionUi.value.focusedFileRoot = ''
        sessionUi.value.focusedFilePath = rel
        sessionUi.value.focusedFileLine = line
        sessionUi.value.focusedFileEndLine = endLine
        openSidePanel(sessionUi.value, 'files')
      })
      return
    }
    const target = previewFileTarget(cwd, projectsStore.projectExtraDirsOf(cwd), raw)
    if (!target) {
      toast(t('omp.filePreviewOutside'), { type: 'info' })
      return
    }
    const root = sameWorkspacePath(target.root, cwd) ? '' : target.root
    if (
      target.path === sessionUi.value.focusedFilePath &&
      root === sessionUi.value.focusedFileRoot &&
      sessionUi.value.sideTab === 'files'
    ) {
      sessionUi.value.focusedFileLine = line
      sessionUi.value.focusedFileEndLine = endLine
      return
    }
    void confirmDiscardFileDraft().then((confirmed) => {
      if (!confirmed) return
      sessionUi.value.fileDraftDirty = false
      sessionUi.value.focusedFileRoot = root
      sessionUi.value.focusedFilePath = target.path
      sessionUi.value.focusedFileLine = line
      sessionUi.value.focusedFileEndLine = endLine
      openSidePanel(sessionUi.value, 'files')
    })
  }

  /** 新会话的分支意图与 worktree 开关；不持久化，每次新建任务回到默认。 */
  const newSessionBranch = ref<NewSessionBranchChoice | null>(null)
  const newSessionWorktree = ref(false)
  /** 新会话的精简模式开关：不持久化，新建后由会话级标记表接管。 */
  const newSessionLean = ref(false)
  watch(selectedRemoteHostId, () => {
    newSessionBranch.value = null
    newSessionWorktree.value = false
    newSessionLean.value = false
    if (!activeTask.value) {
      sessionUi.value.focusedFilePath = ''
      sessionUi.value.focusedFileRoot = ''
      sessionUi.value.focusedFileLine = 0
      sessionUi.value.focusedFileEndLine = 0
    }
  })

  watch(currentProjectPath, () => {
    newSessionBranch.value = null
    newSessionWorktree.value = false
    newSessionLean.value = false
    if (!activeTask.value) {
      sessionUi.value.focusedFilePath = ''
      sessionUi.value.focusedFileRoot = ''
      sessionUi.value.focusedFileLine = 0
      sessionUi.value.focusedFileEndLine = 0
    }
  })

  watch(
    () => activeTask.value?.taskId,
    (taskId) => {
      if (!taskId) {
        newSessionWorktree.value = false
        newSessionLean.value = false
      }
    },
  )

  /** Git 面板入口：会话态与欢迎态都切到项目级 Git tab。 */
  function openGitPanelSurface(): void {
    if (!currentProjectPath.value) {
      toast(t('omp.pickWorkspace'), { type: 'info' })
      return
    }
    openSidePanel(sessionUi.value, 'git')
  }

  function onOpenGitPanel(): void {
    openGitPanelSurface()
  }

  /** 侧栏远端项目入口：路由带上 files=1，复用或重开会话后展开它的文件树。 */
  function openRemoteFileTree(task: OpenTask): void {
    if (!task.remoteHostId) return
    const ui = sessionUi.value
    void confirmDiscardFileDraft().then((confirmed) => {
      if (!confirmed || activeTask.value !== task) return
      ui.fileDraftDirty = false
      ui.focusedFilePath = ''
      ui.focusedFileRoot = ''
      ui.focusedFileLine = 0
      ui.focusedFileEndLine = 0
      openSidePanel(ui, 'files')
    })
  }

  onMounted(() => {
    window.addEventListener(FILE_TREE_OPEN_EVENT, onOpenFileTree)
    window.addEventListener(FILE_PREVIEW_OPEN_EVENT, onOpenFilePreview)
    window.addEventListener(GIT_PANEL_OPEN_EVENT, onOpenGitPanel)
  })

  onBeforeUnmount(() => {
    window.removeEventListener(FILE_TREE_OPEN_EVENT, onOpenFileTree)
    window.removeEventListener(FILE_PREVIEW_OPEN_EVENT, onOpenFilePreview)
    window.removeEventListener(GIT_PANEL_OPEN_EVENT, onOpenGitPanel)
  })

  return {
    gitPreselectPath,
    openGitAtFile,
    openSessionChange,
    openBrowserPreview,
    openGitPanelSurface,
    onOpenGitPanel,
    newSessionBranch,
    newSessionWorktree,
    newSessionLean,
    openRemoteFileTree,
  }
}
