/** 遥测状态单例：首次说明与设置页共享，失败只展示原因，不影响使用。 */
import { readonly, shallowRef } from 'vue'
import { telemetryAcknowledge, telemetryGet, telemetrySet } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import type { TelemetryStatus } from '@/api/omp/types'

const status = shallowRef<TelemetryStatus | null>(null)
const ready = shallowRef(false)
const saving = shallowRef(false)
const errorText = shallowRef('')
let loading: Promise<void> | null = null

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 旧状态没有 consentRequired 时仍须说明；默认开启只是开关的初始值。 */
function normalize(snapshot: TelemetryStatus): TelemetryStatus {
  return {
    ...snapshot,
    consentRequired: snapshot.consentRequired !== false,
    mandatory: snapshot.mandatory === true,
  }
}

async function load(): Promise<void> {
  if (loading) return loading
  // 远程 Web 端虽然能代理命令，但遥测命令被明确 deny；不向桌面发起无效请求。
  if (!isTauriRuntime() && !import.meta.env.DEV) {
    ready.value = true
    return
  }
  loading = (async () => {
    try {
      status.value = normalize(await telemetryGet())
      errorText.value = ''
    } catch (error) {
      errorText.value = messageOf(error)
    } finally {
      ready.value = true
      loading = null
    }
  })()
  return loading
}

/** 保存失败时保留原状态：首次说明保持打开，开关不假装已改变。 */
async function persist(enabled: boolean, acknowledge: boolean): Promise<boolean> {
  if (saving.value) return false
  saving.value = true
  try {
    status.value = normalize(await (acknowledge ? telemetryAcknowledge(enabled) : telemetrySet(enabled)))
    errorText.value = ''
    return true
  } catch (error) {
    errorText.value = messageOf(error)
    return false
  } finally {
    saving.value = false
  }
}

function set(enabled: boolean | string | number): Promise<boolean> {
  if (status.value?.mandatory && !Boolean(enabled)) return Promise.resolve(false)
  return persist(Boolean(enabled), false)
}

function acknowledge(enabled: boolean | string | number): Promise<boolean> {
  return persist(Boolean(enabled), true)
}

export function useTelemetry() {
  return { status: readonly(status), ready: readonly(ready), saving: readonly(saving), errorText: readonly(errorText), load, set, acknowledge }
}
