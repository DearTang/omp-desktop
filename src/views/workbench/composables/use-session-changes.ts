/** 胶囊与副窗口共用的会话变更统计；子智能体记录只在这一处拉取。 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch, type Ref } from 'vue'
import { gitCheckpointChain, gitCheckpointDropRewind, gitCheckpointPreview, gitCheckpointRecordRewind, gitCheckpointRewind, gitCheckpointSnapshot, gitStatus, type CheckpointFilePreview, type CheckpointHistoryEntry, type CheckpointNode, type CheckpointRewindResult } from '@/api/omp/commands'
import type { OmpSession } from '@/services/omp/rpc-client'
import { remoteGitStatus, sameRemoteScope, type RemoteFileScope } from '@/services/omp/remote-dev'
import type { ChatMessage } from '@/services/omp/transcript'
import { collectSessionChanges, collectToolChanges, mergeSubagentChanges, type SessionChanges } from '@/services/omp/session-changes'
import { GIT_WORKSPACE_CHANGED_EVENT, toWorkspaceRelative, workspaceStatusOf, type WorkspaceChange } from '@/services/omp/git-workspace'

export interface SessionChangesSource {
  changes: Ref<SessionChanges>
  gitChanges: Ref<Map<string, WorkspaceChange>>
  statsAvailable: Ref<boolean>
  loading: Ref<boolean>
  partial: Ref<boolean>
  refresh: () => Promise<void>
  rewind: SessionRewind
}

export interface SessionRewind {
  /** 本地 Git 仓库且基线检查点已就绪才可用；远程会话/非仓库为 false */
  readonly supported: boolean
  /** 会话运行中或有待处理请求：撤销暂时不可用 */
  readonly locked: boolean
  readonly busy: boolean
  /** 已撤销的文件（相对项目目录的路径） */
  readonly rewound: Set<string>
  readonly canReapply: boolean
  readonly nodes: CheckpointNode[]
  readonly history: CheckpointHistoryEntry[]
  preview: (paths: string[], targetRef?: string) => Promise<CheckpointFilePreview[]>
  apply: (paths: string[], targetRef?: string) => Promise<CheckpointRewindResult>
  reapply: (paths: string[], entry?: CheckpointHistoryEntry) => Promise<CheckpointRewindResult>
}

export type SessionChangesView = {
  readonly changes: SessionChanges
  readonly gitChanges: Map<string, WorkspaceChange>
  readonly statsAvailable: boolean
  readonly loading: boolean
  readonly partial: boolean
  readonly refresh: () => Promise<void>
  readonly rewind: SessionRewind
}

/**
 * 取某个变更文件在当前工作区里的 Git 行数统计。
 * 盘符 / UNC 路径（Windows）大小写不敏感；POSIX 路径保留原样——
 * 否则 /srv/App 与 /srv/app 会被误判成同一工作区，取到别人的统计。
 */
export function gitChangeFor(
  gitChanges: Map<string, WorkspaceChange>,
  workspace: string | undefined,
  root: string,
  path: string,
): WorkspaceChange | undefined {
  const normalize = (value: string) => {
    const cleaned = value.replaceAll('\\', '/').replace(/\/+$/, '')
    return /^[A-Za-z]:|^\/\//.test(cleaned) ? cleaned.toLowerCase() : cleaned
  }
  return normalize(root) === normalize(workspace ?? '') ? gitChanges.get(path) : undefined
}

export function useSessionChanges(
  session: Ref<OmpSession | null>,
  workspace: Ref<string | undefined>,
  remoteScope: Ref<RemoteFileScope | undefined>,
): SessionChangesSource {
  const subagents = ref<Array<{ id: string; label: string; data: SessionChanges }>>([])
  const gitChanges = ref(new Map<string, WorkspaceChange>())
  const statsAvailable = ref(false)
  const loading = ref(false)
  const partial = ref(false)
  /** 基线检查点已就绪的 `${sessionKey}|${workspace}`；空串 = 未就绪 */
  const baselineReadyFor = ref('')
  const rewindBusy = ref(false)
  const rewoundPaths = ref<Set<string>>(new Set())
  const redoReady = ref(false)
  /** 持久化检查点链与撤销历史；ref 可能被用户清理，写入时后端会报缺失 */
  const checkpointNodes = ref<CheckpointNode[]>([])
  const checkpointHistory = ref<CheckpointHistoryEntry[]>([])
  let checkpointSequence = 0
  let active = false
  let generation = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let subagentTimer: ReturnType<typeof setInterval> | undefined
  let afterTimer: ReturnType<typeof setTimeout> | undefined
  /** 基线建链的单飞：文件事件与轮询会并发触发，重复快照会覆盖已就绪的基线。 */
  let baselineLoad: { marker: string; promise: Promise<void> } | null = null

  const main = computed<SessionChanges>(() => {
    const roots = remoteScope.value
      ? [{ path: workspace.value ?? '' }]
      : [{ path: workspace.value ?? '' }, ...(session.value?.fileChangeRoots ?? [])]
    return collectToolChanges(session.value?.state.fileChanges ?? [], roots)
  })
  const changes = computed<SessionChanges>(() => {
    let result = main.value
    for (const item of subagents.value) result = mergeSubagentChanges(result, item.data, `${item.id}:${item.label}`)
    return result
  })

  // 单飞：文件变更事件与 5s 轮询会并发触发，重复读取整段子智能体转录只会浪费 I/O。
  let subagentLoad: Promise<void> | null = null

  async function loadSubagents(): Promise<void> {
    if (subagentLoad) return subagentLoad
    const load = runLoadSubagents().finally(() => {
      if (subagentLoad === load) subagentLoad = null
    })
    subagentLoad = load
    return load
  }

  async function runLoadSubagents(): Promise<void> {
    const current = session.value
    const seq = ++generation
    const items = current?.state.subagents.filter((item) => item.detached !== false) ?? []
    if (!current || !items.length) {
      subagents.value = []
      partial.value = false
      loading.value = false
      return
    }
    loading.value = true
    const roots = remoteScope.value ? [{ path: workspace.value ?? '' }] : current.fileChangeRoots
    const loaded = await Promise.all(items.map(async (item) => {
      try {
        const messages: ChatMessage[] = []
        let fromByte = 0
        for (let page = 0; page < 64; page += 1) {
          const result = await current.subagentMessages({
            subagentId: item.id,
            sessionFile: item.sessionFile,
            fromByte,
            existingMessages: messages,
          })
          if (result.reset) messages.length = 0
          messages.push(...result.messages)
          if (result.nextByte <= fromByte) break
          fromByte = result.nextByte
          if (page === 63) throw new Error('subagent transcript page limit')
        }
        return {
          id: item.id,
          label: item.description || item.task || item.agent,
          data: collectSessionChanges(messages, roots),
        }
      } catch {
        return null
      }
    }))
    if (seq !== generation || session.value !== current) return
    const valid = loaded.filter((item): item is { id: string; label: string; data: SessionChanges } => item !== null)
    subagents.value = valid
    partial.value = valid.length !== loaded.length
    loading.value = false
  }

  async function loadGit(): Promise<void> {
    const dir = workspace.value
    const remote = remoteScope.value
    if (!dir) {
      gitChanges.value = new Map()
      statsAvailable.value = false
      return
    }
    try {
      if (remote) {
        const status = await remoteGitStatus(remote)
        if (!sameRemoteScope(remote, remoteScope.value)) return
        const map = new Map<string, WorkspaceChange>()
        for (const change of status.changes) {
          const path = toWorkspaceRelative(status.repoRoot, dir, change.path)
          if (!path) continue
          map.set(path, { path, kind: change.kind as WorkspaceChange['kind'], section: change.section as WorkspaceChange['section'], added: 0, removed: 0 })
        }
        gitChanges.value = map
        statsAvailable.value = false
      } else {
        const status = await gitStatus(dir)
        if (remoteScope.value || workspace.value !== dir) return
        gitChanges.value = workspaceStatusOf(status, dir).changes
        statsAvailable.value = status.gitAvailable && status.isRepository
        if (statsAvailable.value) void ensureBaseline(dir)
      }
    } catch {
      // 迟到的失败同样不能覆盖新工作区的结果；Git 不可用也不影响会话清单。
      const stillCurrent = remote
        ? sameRemoteScope(remote, remoteScope.value)
        : !remoteScope.value && workspace.value === dir
      if (!stillCurrent) return
      gitChanges.value = new Map()
      statsAvailable.value = false
    }
  }

  /** 检查点 ref 后缀 `<sessionKey>/baseline|after|redo`；会话 id 先归一成安全字符 */
  const sessionKey = computed(() => {
    // status 在真实会话里恒存在；用可选链兜住测试桩/半初始化状态
    const raw = session.value?.state.status?.sessionId || ''
    return (raw.replace(/[^A-Za-z0-9._-]/g, '_') || 'session').slice(0, 80)
  })
  const rewindLocked = computed(() =>
    Boolean(
      session.value?.state.status?.streaming || session.value?.state.status?.awaitingResponse,
    ),
  )
  const rewindSupported = computed(
    () => !remoteScope.value && statsAvailable.value && baselineReadyFor.value !== '',
  )

  function checkpointName(suffix: string, key = sessionKey.value): string {
    return `${key}/${suffix}`
  }

  /**
   * 会话基线：记录打开会话时的工作区状态，撤销恢复到它。
   * 只在本地 Git 仓库建一次；失败不影响面板其它功能。
   */
  async function ensureBaseline(dir: string): Promise<void> {
    if (remoteScope.value || !dir) return
    const key = sessionKey.value
    const marker = `${key}|${dir}`
    if (baselineReadyFor.value === marker) return
    if (baselineLoad?.marker === marker) return baselineLoad.promise
    const load = runEnsureBaseline(dir, key, marker).finally(() => {
      if (baselineLoad?.promise === load) baselineLoad = null
    })
    baselineLoad = { marker, promise: load }
    return load
  }

  async function runEnsureBaseline(dir: string, key: string, marker: string): Promise<void> {
    try {
      const chain = await gitCheckpointChain(dir, key)
      if (remoteScope.value || workspace.value !== dir || sessionKey.value !== key) return
      if (!chain.entries.length) {
        await gitCheckpointSnapshot(dir, checkpointName('baseline', key), 'baseline')
        await gitCheckpointSnapshot(dir, checkpointName('after', key), 'after')
      }
      const restored = await gitCheckpointChain(dir, key)
      if (remoteScope.value || workspace.value !== dir || sessionKey.value !== key) return
      checkpointNodes.value = restored.entries
      checkpointHistory.value = restored.history
      checkpointSequence = restored.entries.length
      baselineReadyFor.value = marker
      rewoundPaths.value = new Set(restored.history.flatMap((item) => item.paths))
      redoReady.value = restored.history.length > 0
    } catch {
      baselineReadyFor.value = ''
    }
  }

  function latestRef(): string {
    for (let index = checkpointNodes.value.length - 1; index >= 0; index -= 1) {
      if (checkpointNodes.value[index]?.kind !== 'redo') return checkpointNodes.value[index]!.refName
    }
    return checkpointName('after')
  }

  /** 一个文件事件对应一个新节点，恢复后仍可追到每一次修改。 */
  async function scheduleAfter(dir: string): Promise<void> {
    const key = sessionKey.value
    if (baselineReadyFor.value !== `${key}|${dir}`) return
    clearTimeout(afterTimer)
    afterTimer = setTimeout(async () => {
      if (!active || baselineReadyFor.value !== `${key}|${dir}` || sessionKey.value !== key) return
      checkpointSequence += 1
      try {
        await gitCheckpointSnapshot(dir, checkpointName(`change-${Date.now()}-${checkpointSequence}`, key), 'change')
        const chain = await gitCheckpointChain(dir, key)
        if (workspace.value !== dir || sessionKey.value !== key) return
        checkpointNodes.value = chain.entries
        checkpointHistory.value = chain.history
      } catch {
        // 快照失败不影响变更清单；撤销时仍以最后成功的节点校验。
      }
    }, 800)
  }

  async function previewRewind(paths: string[], _targetRef?: string): Promise<CheckpointFilePreview[]> {
    const dir = workspace.value
    if (!dir || !rewindSupported.value) return []
    return gitCheckpointPreview(dir, latestRef(), paths)
  }

  async function applyRewind(paths: string[], targetRef?: string): Promise<CheckpointRewindResult> {
    const dir = workspace.value
    const key = sessionKey.value
    const baseline = checkpointNodes.value.find((item) => item.kind === 'baseline')?.refName
    if (!dir || !rewindSupported.value || !paths.length || !baseline || rewindLocked.value) {
      return { ok: false, output: 'locked', files: [] }
    }
    const target = targetRef ?? baseline
    if (!checkpointNodes.value.some((item) => item.refName === target)) {
      return { ok: false, output: '目标检查点不存在', files: [] }
    }
    const verify = latestRef()
    rewindBusy.value = true
    try {
      // 每次撤销单独保存重做 ref；历史记录持久化，不覆盖上一笔。
      const redoName = checkpointName(`redo-${Date.now()}-${++checkpointSequence}`, key)
      const redoRef = await gitCheckpointSnapshot(dir, redoName, 'redo')
      const result = await gitCheckpointRewind(dir, target, verify, paths, false)
      if (result.ok) {
        // 撤销期间切了会话/工作区：结果属于旧会话，不能记到新会话名下。
        if (workspace.value !== dir || sessionKey.value !== key) return result
        await gitCheckpointRecordRewind(dir, key, redoRef, target, verify, paths)
        // 撤销后的工作区成为新的校验基准，下一次撤销才能继续逐级回退。
        await gitCheckpointSnapshot(dir, checkpointName(`rewound-${Date.now()}-${++checkpointSequence}`, key), 'rewound')
        const chain = await gitCheckpointChain(dir, key)
        if (workspace.value !== dir || sessionKey.value !== key) return result
        checkpointNodes.value = chain.entries
        checkpointHistory.value = chain.history
        rewoundPaths.value = new Set(chain.history.flatMap((item) => item.paths))
        redoReady.value = chain.history.length > 0
        void refresh()
      }
      return result
    } finally {
      rewindBusy.value = false
    }
  }

  async function reapplyRewind(paths: string[], entry?: CheckpointHistoryEntry): Promise<CheckpointRewindResult> {
    const dir = workspace.value
    const key = sessionKey.value
    const selected = entry ?? [...checkpointHistory.value].reverse().find((item) => item.paths.includes(paths[0]!))
    if (!dir || !paths.length || !selected) return { ok: false, output: '没有可重新应用的撤销记录', files: [] }
    if (rewindLocked.value) return { ok: false, output: 'locked', files: [] }
    rewindBusy.value = true
    try {
      const result = await gitCheckpointRewind(dir, selected.redoRef, selected.targetRef, paths, false)
      if (result.ok) {
        if (workspace.value !== dir || sessionKey.value !== key) return result
        await gitCheckpointDropRewind(dir, key, selected.redoRef, paths)
        await gitCheckpointSnapshot(dir, checkpointName(`reapplied-${Date.now()}-${++checkpointSequence}`, key), 'reapplied')
        const chain = await gitCheckpointChain(dir, key)
        if (workspace.value !== dir || sessionKey.value !== key) return result
        checkpointNodes.value = chain.entries
        checkpointHistory.value = chain.history
        const removed = new Set(paths)
        for (const path of removed) rewoundPaths.value.delete(path)
        redoReady.value = checkpointHistory.value.length > 0
        void refresh()
      }
      return result
    } finally {
      rewindBusy.value = false
    }
  }

  const rewind: SessionRewind = reactive({
    get supported() { return rewindSupported.value },
    get locked() { return rewindLocked.value },
    get busy() { return rewindBusy.value },
    get rewound() { return rewoundPaths.value },
    get canReapply() { return redoReady.value },
    get nodes() { return checkpointNodes.value.filter((item) => item.kind !== 'redo' && item.kind !== 'after') },
    get history() { return checkpointHistory.value },
    preview: previewRewind,
    apply: applyRewind,
    reapply: reapplyRewind,
  })

  async function refresh(): Promise<void> {
    if (!active) return
    await Promise.all([loadSubagents(), loadGit()])
  }

  function syncTimer(): void {
    clearInterval(timer)
    clearInterval(subagentTimer)
    timer = undefined
    subagentTimer = undefined
    if (!active) return
    if (!remoteScope.value) {
      timer = setInterval(() => {
        if (!document.hidden) void loadGit()
      }, 20_000)
    }
    subagentTimer = setInterval(() => {
      if (!document.hidden && session.value?.state.subagents.some((item) => item.status === 'running')) void loadSubagents()
    }, 5000)
  }

  function start(): void {
    if (active) return
    active = true
    void refresh()
    syncTimer()
    window.addEventListener(GIT_WORKSPACE_CHANGED_EVENT, refresh)
  }

  function stop(): void {
    active = false
    generation += 1
    subagentLoad = null
    loading.value = false
    clearInterval(timer)
    clearInterval(subagentTimer)
    timer = undefined
    subagentTimer = undefined
    window.removeEventListener(GIT_WORKSPACE_CHANGED_EVENT, refresh)
  }

  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onBeforeUnmount(stop)
  // 检查点 ref 与 manifest 都保留在仓库内，重开应用后可继续撤销和重新应用。
  onBeforeUnmount(() => clearTimeout(afterTimer))
  watch(() => [session.value, workspace.value, sessionKey.value, remoteScope.value?.hostId, remoteScope.value?.workspace] as const, () => {
    generation += 1
    // 换会话 / 换工作区：旧的子智能体读取作废，别让新会话等它跑完。
    subagentLoad = null
    subagents.value = []
    gitChanges.value = new Map()
    statsAvailable.value = false
    // 离开旧会话只丢弃内存状态；仓库里的检查点与撤销历史保留，重开可继续使用。
    baselineReadyFor.value = ''
    checkpointNodes.value = []
    checkpointHistory.value = []
    rewoundPaths.value = new Set()
    redoReady.value = false
    clearTimeout(afterTimer)
    partial.value = false
    if (active) {
      void refresh()
      syncTimer()
    }
  }, { immediate: true })
  watch(() => session.value?.state.fileChanges.length, () => {
    if (!active) return
    void refresh()
    const dir = workspace.value
    if (dir) scheduleAfter(dir)
  })
  watch(() => session.value?.state.subagents.map((item) => `${item.id}:${item.status}`).join('|'), () => {
    if (active) void loadSubagents()
  })

  return { changes, gitChanges, statsAvailable, loading, partial, refresh, rewind }
}
