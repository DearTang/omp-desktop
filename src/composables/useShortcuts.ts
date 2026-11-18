/**
 * 应用级快捷键的接线层：一个 window 监听器派发 + 设置页改键录制。
 *
 * 定义与匹配规则在 `@/config/shortcuts`（纯函数），这里只管三件事：
 * 1. 安装/卸载唯一的 keydown 监听器（capture 阶段：要抢在终端的 xterm 之前，
 *    否则 Ctrl+- 会被当成控制字符投递给 PTY，终端里会多出乱码）；
 * 2. 维护 id → handler 的注册表。handler 由各Owner 组件自行注册（壳层注册
 *    命令面板/新建会话，App.vue 注册字号三件套），模块级 Map 保证组件卸载
 *    重挂后不丢；
 * 3. 录制新键：设置页点「修改」后接管下一波按键，校验合法性、查冲突、写 store。
 *
 * 录制期间注册表整体静默（capturing 标志）：这波按键是拿来录制的，不能再触发动作。
 */
import { computed, onBeforeUnmount, ref } from 'vue'
import { useGlobalStore } from '@/stores/modules/global'
import { toast, isImeKeyEvent } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import {
  SHORTCUT_DEFS,
  effectiveBinding,
  findBindingConflict,
  formatBinding,
  isBindingCustom,
  isEditableTarget,
  isMacPlatform,
  matchBinding,
  bindingFromEvent,
  type ShortcutBindings,
  type ShortcutId,
} from '@/config/shortcuts'

type ShortcutHandler = (event: KeyboardEvent) => void

/** 模块级：壳层与 App.vue 会随路由/窗口卸载重挂，注册表不能跟着没了 */
const handlers = new Map<ShortcutId, ShortcutHandler>()
/** 运行期绑定快照：改键后由 syncShortcutBindings 刷新，免得每次按键都读 store */
let currentBindings: ShortcutBindings = {}
let capturing = false
let installed = false

/** 注册某个快捷键的执行体，返回注销函数（组件卸载时调用） */
export function registerShortcutHandler(id: ShortcutId, handler: ShortcutHandler): () => void {
  handlers.set(id, handler)
  return () => {
    if (handlers.get(id) === handler) handlers.delete(id)
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (capturing) return
  if (isImeKeyEvent(event)) return
  const isMac = isMacPlatform()
  for (const def of SHORTCUT_DEFS) {
    if (!matchBinding(event, effectiveBinding(def, currentBindings), isMac)) continue
    // 视口类操作（命令面板、字号）允许在输入框里触发；其余不抢打字与终端控制字符
    if (!def.allowInEditable && isEditableTarget(event.target)) continue
    const handler = handlers.get(def.id)
    if (!handler) continue
    event.preventDefault()
    event.stopPropagation()
    handler(event)
    return
  }
}

/** 安装全局监听器（重复调用无副作用） */
export function installShortcuts(bindings: ShortcutBindings = {}): void {
  currentBindings = bindings
  if (installed) return
  window.addEventListener('keydown', onKeydown, true)
  installed = true
}

export function uninstallShortcuts(): void {
  if (!installed) return
  window.removeEventListener('keydown', onKeydown, true)
  installed = false
}

/** 运行期改键后刷新快照（不用重装监听器） */
export function syncShortcutBindings(bindings: ShortcutBindings): void {
  currentBindings = bindings
}

export interface ShortcutRow {
  id: ShortcutId
  labelKey: string
  descKey: string
  /** 展示用按键文本（按平台渲染 Ctrl / ⌘） */
  bindingText: string
  /** 是否为用户改过的键（决定要不要显示「恢复默认」） */
  isCustom: boolean
  /** 是否正在录制新键 */
  recording: boolean
}

/**
 * 设置页「快捷键」分区的状态与操作。
 *
 * 录制用一次性 window capture 监听器：Esc 取消、非法/冲突即时 toast 并结束录制，
 * 成功则写 store（pinia persist 自动落盘，重启后仍是改过的键）。
 */
export function useShortcutSettings() {
  const { t } = useLocale()
  const globalStore = useGlobalStore()
  const recordingId = ref<ShortcutId | null>(null)
  const isMac = isMacPlatform()

  const bindings = computed(() => globalStore.shortcutBindings)

  const rows = computed<ShortcutRow[]>(() =>
    SHORTCUT_DEFS.map((def) => ({
      id: def.id,
      labelKey: def.labelKey,
      descKey: def.descKey,
      bindingText: formatBinding(effectiveBinding(def, bindings.value), isMac),
      isCustom: isBindingCustom(def, bindings.value),
      recording: recordingId.value === def.id,
    })),
  )

  function stopRecording(): void {
    capturing = false
    recordingId.value = null
    window.removeEventListener('keydown', onCaptureKeydown, true)
  }

  function setBinding(id: ShortcutId, binding: string): void {
    globalStore.shortcutBindings = { ...bindings.value, [id]: binding }
    syncShortcutBindings(globalStore.shortcutBindings)
  }

  function onCaptureKeydown(event: KeyboardEvent): void {
    event.preventDefault()
    event.stopPropagation()
    const id = recordingId.value
    // 先收尾再校验：后面任何一步出错都不能把录制态留在 window 上
    stopRecording()
    if (event.key === 'Escape') return
    if (!id) return
    const binding = bindingFromEvent(event)
    if (!binding) {
      toast(t('omp.shortcutInvalid'), { type: 'warning' })
      return
    }
    const conflict = findBindingConflict(binding, bindings.value, id)
    if (conflict) {
      const label = SHORTCUT_DEFS.find((def) => def.id === conflict)?.labelKey
      toast(t('omp.shortcutConflict', { name: label ? t(label) : conflict }), { type: 'warning' })
      return
    }
    setBinding(id, binding)
    toast(t('omp.shortcutUpdated', { keys: formatBinding(binding, isMac) }), { type: 'success' })
  }

  function resetBinding(id: ShortcutId): void {
    const next = { ...bindings.value }
    delete next[id]
    globalStore.shortcutBindings = next
    syncShortcutBindings(next)
  }

  function resetAllBindings(): void {
    globalStore.shortcutBindings = {}
    syncShortcutBindings({})
  }

  function startRecording(id: ShortcutId): void {
    if (recordingId.value === id) {
      stopRecording()
      return
    }
    if (recordingId.value) stopRecording()
    recordingId.value = id
    capturing = true
    window.addEventListener('keydown', onCaptureKeydown, true)
  }

  // 离开设置页时结束录制：否则监听器挂在 window 上，下次按键会被无声吞掉
  onBeforeUnmount(stopRecording)

  return {
    rows,
    recordingId,
    startRecording,
    resetBinding,
    resetAllBindings,
  }
}
