<script setup lang="ts">
/**
 * MCP 服务器管理：真实清单（项目 .omp/mcp.json + 用户 ~/.omp/agent/mcp.json），
 * 展示传输方式与命令串，stdio 服务器可发起 initialize 握手探活（绿/红状态点），
 * 逐项 enabled 开关由 omp 原生生效。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, confirmDialog, toast } from '@/components/MyUI'
import type { McpServerEntry } from '@/api/omp/types'
import { deleteMcpServer, listCapabilities, probeMcpServer, saveMcpServer, setMcpEnabled } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useWorkspaceScopedRefresh } from '@/composables/useWorkspaceScopedRefresh'
import { invalidateMcpDefaultSetCache } from '@/composables/useMcpDefaultSet'
import { overlapsBuiltinBrowser } from '@/services/omp/browser-mcp-overlap'

type ProbeState = { probing: boolean; ok: boolean | null; detail: string }

const { t } = useLocale()
const settings = useOmpSettingsStore()

const entries = ref<McpServerEntry[]>([])
const loading = ref(false)
const loadError = ref('')
const keyword = ref('')
const probes = ref(new Map<string, ProbeState>())

const dialogVisible = ref(false)
const draft = ref({
  name: '',
  transport: 'stdio' as 'stdio' | 'http',
  command: '',
  args: '',
  url: '',
  env: '',
  scope: 'user' as 'user' | 'project',
})

const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return entries.value
  return entries.value.filter(
    (entry) =>
      entry.name.toLowerCase().includes(query) ||
      (entry.command ?? '').toLowerCase().includes(query) ||
      (entry.url ?? '').toLowerCase().includes(query),
  )
})

function endpointLabel(entry: McpServerEntry): string {
  if (entry.transport === 'stdio') {
    const command = [entry.command ?? '', ...entry.args].filter(Boolean).join(' ')
    return `stdio · ${command}`
  }
  return `${entry.transport} · ${entry.url ?? ''}`
}

function sourceLabel(entry: McpServerEntry): string {
  return entry.source === 'project' ? t('omp.capSourceProject') : t('omp.capSourceUser')
}

/** 当前工作区名（项目级作用域需要它；没有工作区时只能写用户级） */
const workspaceLabel = computed(() => settings.activeWorkspace || '')

/** 项目级作用域是否可选：没选工作区就写不了 `<cwd>/.omp/mcp.json` */
const canUseProjectScope = computed(() => Boolean(settings.activeWorkspace))

/** 与引擎内建 browser 能力重叠的条目（引擎的过滤名单没覆盖 chrome-devtools） */
function isBrowserOverlap(entry: McpServerEntry): boolean {
  return overlapsBuiltinBrowser({ name: entry.name, command: entry.command, args: entry.args })
}

function probeOf(entry: McpServerEntry): ProbeState {
  return probes.value.get(entry.name) ?? { probing: false, ok: null, detail: '' }
}

const generation = useWorkspaceScopedRefresh(refresh)

/** 自动探活并发上限：每个 stdio 探活都会拉起真实子进程，一次性全开会把机器拖住 */
const AUTO_PROBE_CONCURRENCY = 2

/** 自动探活：面板打开即给每个启用的服务器一次真实状态，不必用户逐条点「测试」 */
async function autoProbe(): Promise<void> {
  const current = generation()
  const targets = entries.value.filter((entry) => entry.enabled)
  const results = new Map<string, ProbeState>()
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const entry = targets[cursor++]
      results.set(entry.name, await probeOnce(entry))
    }
  }
  await Promise.all(Array.from({ length: Math.min(AUTO_PROBE_CONCURRENCY, targets.length) }, worker))
  // 探活要几秒：期间可能切了工作区（探的是旧工作区的服务器）或用户手点了某条
  if (current !== generation()) return
  probes.value = new Map([...probes.value, ...results])
}

async function refresh() {
  const current = generation()
  loading.value = true
  loadError.value = ''
  try {
    const snapshot = await listCapabilities(settings.activeWorkspace || undefined)
    if (current !== generation()) return // 已被工作区切换后的请求取代，丢弃迟到结果
    entries.value = snapshot.mcpServers
    probes.value = new Map()
    void autoProbe()
  } catch (error) {
    if (current !== generation()) return
    loadError.value = error instanceof Error ? error.message : t('omp.capLoadFailed')
  } finally {
    if (current !== generation()) return
    loading.value = false
  }
}

function openCreate() {
  draft.value = {
    name: '',
    transport: 'stdio',
    command: '',
    args: '',
    url: '',
    env: '',
    scope: canUseProjectScope.value ? 'project' : 'user',
  }
  dialogVisible.value = true
}

async function confirmSave() {
  const name = draft.value.name.trim()
  if (!name) {
    toast(t('omp.mcpRequired'), { type: 'warning' })
    return
  }
  if (draft.value.transport === 'stdio' && !draft.value.command.trim()) {
    toast(t('omp.mcpRequired'), { type: 'warning' })
    return
  }
  if (draft.value.transport === 'http' && !draft.value.url.trim()) {
    toast(t('omp.mcpRequired'), { type: 'warning' })
    return
  }
  if (draft.value.scope === 'project' && !canUseProjectScope.value) {
    toast(t('omp.mcpScopeNeedsWorkspace'), { type: 'warning' })
    return
  }
  const env: Record<string, string> = {}
  // 格式错误的行原本被 `continue` 静默丢掉：用户输入的环境变量无声消失，
  // 界面上看不出少了东西。收集起来在保存前一次性提示。
  const dropped: string[] = []
  for (const line of draft.value.env.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) {
      dropped.push(trimmed)
      continue
    }
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  if (dropped.length) {
    toast(t('omp.mcpEnvInvalid', { lines: dropped.join('、') }), { type: 'warning' })
    return
  }
  try {
    // 写用户级时，项目作用域（<cwd>/.omp/mcp.json）的同名服务器优先级更高：
    // 同名时新建项会被完全遮蔽（界面提示成功但列表不可见），保存前拦截。
    // 写项目级则是覆盖同一文件里的同名项——那是正常的编辑，放行。
    if (
      draft.value.scope === 'user' &&
      entries.value.some((entry) => entry.name === name && entry.source === 'project')
    ) {
      toast(t('omp.mcpShadowedByProject', { name }), { type: 'warning' })
      return
    }
    await saveMcpServer(
      {
        name,
        transport: draft.value.transport,
        command: draft.value.command.trim() || undefined,
        args: draft.value.args.split(/[,\s]+/).map((arg) => arg.trim()).filter(Boolean),
        url: draft.value.url.trim() || undefined,
        env: Object.keys(env).length ? env : undefined,
        scope: draft.value.scope,
      },
      settings.activeWorkspace || undefined,
    )
    dialogVisible.value = false
    toast(t('omp.mcpSaved'), { type: 'success' })
    // 新登记的服务器同样改变默认集：不失效的话新会话还是旧名单
    invalidateMcpDefaultSetCache()
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}

async function toggle(entry: McpServerEntry, enabled: boolean) {
  try {
    await setMcpEnabled(entry.name, enabled, settings.activeWorkspace || undefined)
    entry.enabled = enabled
    // 默认集是「全局启用的服务器」的快照：启停不进这一刀，新会话仍按旧名单加载
    invalidateMcpDefaultSetCache()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}

/**
 * 「新会话默认加载」开关（默认勾选 = 跟随全局，取消 = 从默认集排除）。
 *
 * 与上面的 enabled 开关分工明确：enabled 写 `mcp.json`，决定这台服务器是否**参与**
 * 默认集（CLI 与所有来源共用）；这个开关只决定桌面端新会话要不要把它从默认集里剔掉。
 *
 * 默认集 = 全局已启用的服务器 − 这份排除名单，与 omp CLI 行为对齐。它**不动磁盘**，
 * 改完只影响下一次启动的会话；被排除的服务器仍可在会话能力面板里临时打开。
 *
 * 全局停用（`enabled: false`）的行禁用此开关：它本来就不在默认集里，没有可排除的。
 */
function setDefaultEnabled(entry: McpServerEntry, enabled: boolean) {
  const rest = settings.mcpExcludedFromDefault.filter((name) => name !== entry.name)
  settings.mcpExcludedFromDefault = enabled ? rest : [...rest, entry.name]
}

async function remove(entry: McpServerEntry) {
  const confirmed = await confirmDialog({
    title: t('omp.mcpRemoveTitle'),
    message: t('omp.mcpRemoveConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await deleteMcpServer(entry.name, settings.activeWorkspace || undefined)
    // 排除名单也要清：它落在 localStorage，服务器删了名字仍留着，
    // 日后重建同名服务器会静默变成「新会话不默认加载」，用户看不出原因。
    if (settings.mcpExcludedFromDefault.includes(entry.name)) {
      settings.mcpExcludedFromDefault = settings.mcpExcludedFromDefault.filter((name) => name !== entry.name)
    }
    toast(t('omp.mcpRemoved'), { type: 'info' })
    invalidateMcpDefaultSetCache()
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}

/** 单次探活（无 UI 态）：自动探活与手动「测试」共用，手动那条负责 probing 指示 */
async function probeOnce(entry: McpServerEntry): Promise<ProbeState> {
  try {
    const result = await probeMcpServer(entry.name, settings.activeWorkspace || undefined)
    return {
      probing: false,
      ok: result.ok,
      detail: result.detail || (result.ok ? t('omp.mcpProbeOk') : t('omp.mcpProbeFail')),
    }
  } catch (error) {
    return { probing: false, ok: false, detail: error instanceof Error ? error.message : t('omp.mcpProbeFail') }
  }
}

async function probe(entry: McpServerEntry) {
  const state = probeOf(entry)
  if (state.probing) return
  probes.value.set(entry.name, { probing: true, ok: null, detail: t('omp.mcpProbing') })
  const result = await probeOnce(entry)
  probes.value.set(entry.name, result)
}
</script>

<template>
  <div class="cap-panel">
    <div class="cap-head">
      <div class="cap-head-main">
        <h3 class="cap-title">{{ t('omp.settingsMcp') }}</h3>
        <span class="cap-count">{{ t('omp.mcpInstalled', { n: entries.length }) }}</span>
      </div>
      <div class="cap-head-tools">
        <el-input v-model="keyword" :placeholder="t('omp.capSearchPlaceholder')" clearable size="small" class="cap-search" />
        <MyButton variant="secondary" size="small" :loading="loading" @click="refresh">{{ t('omp.capRefresh') }}</MyButton>
        <MyButton size="small" @click="openCreate">{{ t('omp.mcpNew') }}</MyButton>
      </div>
    </div>

    <p v-if="loadError" class="cap-error">{{ loadError }}</p>

    <div v-if="filtered.length === 0 && !loading" class="cap-empty">
      <p class="cap-empty-text">{{ t('omp.mcpEmpty') }}</p>
      <MyButton size="small" @click="openCreate">{{ t('omp.mcpNew') }}</MyButton>
    </div>

    <div v-else class="cap-list" v-loading="loading">
      <div v-for="entry in filtered" :key="entry.source + entry.name" class="cap-row" :class="{ disabled: !entry.enabled }">
        <div class="cap-row-main">
          <div class="cap-row-title">
            <span class="mcp-dot" :class="{ ok: probeOf(entry).ok === true, fail: probeOf(entry).ok === false }" :title="probeOf(entry).detail || t('omp.mcpNotProbed')" />
            <span class="cap-name">{{ entry.name }}</span>
            <el-tag size="small" effect="plain" :type="entry.source === 'project' ? 'warning' : 'success'">{{ sourceLabel(entry) }}</el-tag>
            <span v-if="entry.envKeys.length" class="cap-meta">{{ t('omp.mcpEnvCount', { n: entry.envKeys.length }) }}</span>
          </div>
          <p class="cap-desc mono">{{ endpointLabel(entry) }}</p>
          <p v-if="isBrowserOverlap(entry)" class="cap-desc mcp-overlap-hint">{{ t('omp.mcpBrowserOverlapHint') }}</p>
          <!-- 桌面端「新会话默认加载」开关：默认勾选（跟随全局启用状态），取消勾选 =
               从默认集里排除这台服务器（不动 mcp.json，被排除的仍可在会话能力面板
               临时打开）。与上面的 enabled 开关不是一回事——那个写 mcp.json，决定
               它是否参与默认集。 -->
          <label class="mcp-default-row" :class="{ muted: !entry.enabled }">
            <el-switch
              :model-value="!settings.mcpExcludedFromDefault.includes(entry.name)"
              size="small"
              :disabled="!entry.enabled"
              :aria-label="t('omp.mcpDefaultLoadToggle', { name: entry.name })"
              :title="entry.enabled ? '' : t('omp.mcpDefaultLoadDisabledHint')"
              @change="(value: string | number | boolean) => setDefaultEnabled(entry, Boolean(value))"
            />
            <span class="mcp-default-label">{{ t('omp.mcpDefaultLoad') }}</span>
            <span class="mcp-default-hint">{{ t('omp.mcpDefaultLoadHint') }}</span>
          </label>
          <p v-if="probeOf(entry).detail" class="cap-probe-detail" :class="{ ok: probeOf(entry).ok === true, fail: probeOf(entry).ok === false }">
            {{ probeOf(entry).detail }}
          </p>
        </div>
        <div class="cap-row-actions">
          <el-switch :model-value="entry.enabled" size="small" @change="(value: string | number | boolean) => toggle(entry, Boolean(value))" />
          <span class="cap-action-buttons">
            <!-- 停用的服务器 omp 根本不启动它，探活只会报一条误导性的失败：按钮停用并说明原因 -->
            <MyButton
              variant="secondary"
              size="small"
              :loading="probeOf(entry).probing"
              :disabled="!entry.enabled"
              :title="entry.enabled ? '' : t('omp.mcpProbeDisabled')"
              @click="probe(entry)"
            >{{ t('omp.mcpProbe') }}</MyButton>
            <el-button size="small" text type="danger" @click="remove(entry)">{{ t('omp.remove') }}</el-button>
          </span>
        </div>
      </div>
    </div>

    <MyDialog v-model="dialogVisible" :title="t('omp.mcpNew')" width="560px" appendToBody dismissable>
      <el-form label-width="92px">
        <el-form-item :label="t('omp.mcpName')" required>
          <el-input v-model="draft.name" :placeholder="t('omp.mcpNamePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.mcpTransport')">
          <el-radio-group v-model="draft.transport">
            <el-radio value="stdio">stdio</el-radio>
            <el-radio value="http">http</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item :label="t('omp.mcpScope')">
          <el-radio-group v-model="draft.scope">
            <el-radio value="user">{{ t('omp.capSourceUser') }}</el-radio>
            <el-radio value="project" :disabled="!canUseProjectScope">{{ t('omp.capSourceProject') }}</el-radio>
          </el-radio-group>
          <p class="block-hint">
            {{ draft.scope === 'project'
              ? t('omp.mcpScopeProjectHint', { workspace: workspaceLabel })
              : t('omp.mcpScopeUserHint') }}
          </p>
        </el-form-item>
        <template v-if="draft.transport === 'stdio'">
          <el-form-item :label="t('omp.mcpCommand')" required>
            <el-input v-model="draft.command" :placeholder="t('omp.mcpCommandPlaceholder')" />
          </el-form-item>
          <el-form-item :label="t('omp.mcpArgs')">
            <el-input v-model="draft.args" :placeholder="t('omp.mcpArgsPlaceholder')" />
          </el-form-item>
          <el-form-item :label="t('omp.mcpEnv')">
            <el-input v-model="draft.env" type="textarea" :rows="3" :placeholder="t('omp.mcpEnvPlaceholder')" />
          </el-form-item>
        </template>
        <el-form-item v-else :label="t('omp.mcpUrl')" required>
          <el-input v-model="draft.url" :placeholder="t('omp.mcpUrlPlaceholder')" />
        </el-form-item>
      </el-form>
      <template #footer>
        <MyButton @click="dialogVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmSave">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.cap-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.cap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  flex-wrap: wrap;
}

.cap-head-main {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.cap-title {
  margin: 0;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.cap-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-head-tools {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.cap-search {
  width: 220px;
}

.cap-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
}

.cap-empty {
  padding: $space-8 $space-4;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $space-3;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-md;
}

.cap-empty-text {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.cap-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: $space-2;
  min-height: 60px;
  align-items: stretch;
}

.cap-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  min-width: 0;

  &.disabled {
    opacity: 0.6;
  }
}

.mcp-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-disabled);

  &.ok {
    background: var(--success, #67c23a);
  }

  &.fail {
    background: var(--danger, #f56c6c);
  }
}

.cap-row-main {
  flex: 1;
  min-width: 0;
}

.cap-row-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.cap-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.cap-meta {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-desc {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 重叠提示要能读完：与 .cap-desc 的省略号相反，多行展开 */
.mcp-overlap-hint {
  white-space: normal;
  color: var(--text-tertiary);
}

/* 默认加载策略一行：开关 + 名称 + 一句口径，不抢主行（enabled 与探活）的注意力 */
.mcp-default-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-1 $space-2;
  margin: $space-1 0 0;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
  cursor: pointer;
}

.mcp-default-label {
  flex-shrink: 0;
  white-space: nowrap;
  color: var(--text-secondary);
}

/* 全局已停用时不提供「默认不加载」的意义：那个开关只决定桌面端会话加载不加载，
   全局关闭时服务器压根不存在于任何会话，设了也看不出效果 */
.mcp-default-row.muted {
  opacity: 0.6;
  cursor: default;
}

.mcp-default-hint {
  flex-basis: 100%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mono {
  font-family: $font-mono;
}

.cap-probe-detail {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);

  &.ok {
    color: var(--success, #67c23a);
  }

  &.fail {
    color: var(--danger, #f56c6c);
  }
}

.cap-row-actions {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-top: auto;
}

.cap-action-buttons {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-left: auto;
}
</style>
