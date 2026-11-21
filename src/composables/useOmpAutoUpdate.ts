/**
 * omp 后台自动更新开关（omp 的 `update.auto`，18.16.0+）。
 *
 * 这个开关 omp 只经 `omp setup` 向导提供，此前桌面壳连读都读不到（1.81.0 的
 * 「关于」面板只能给一句常驻说明，让用户自己去终端里开）。它落在 omp 的
 * `~/.omp/agent/config.yml` 里，桌面端本来就有定点读写通道，因此直接接上。
 *
 * 为什么单独一个 composable 而不是塞进 useOmpHealth：健康检查管的是「装没装 /
 * 新不新 / 要不要更新」，与这份配置正交；两处界面（「关于」与设置页）都要同一个
 * 开关，而 read_omp_config 一次读整份快照，各拉一份会并发写同一文件。
 *
 * 未设置（omp 默认关）与显式 false 在界面上都是「关」，但保存时必须分开：
 * 用户从没点过这个开关、只是在设置里改了别的项，一次保存不能把已有的 true 抹掉。
 */
import { computed, ref } from 'vue'
import { readOmpConfig, saveOmpConfig } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpHealthStatus } from '@/composables/useOmpHealth'

/** 单例状态：两处界面共用同一份，不各读一次盘 */
const enabled = ref<boolean>(false)
const loaded = ref(false)
const loading = ref(false)
const saving = ref(false)
/** 在飞的 load：并发调用共享同一次读盘结果（见 load 内注释） */
let inflight: Promise<void> | null = null
const errorText = ref('')

/**
 * 判定一次启动要不要触发 omp 后台自更新。
 *
 * 桌面端会话全部走 `--mode rpc-ui`（agent.rs 的启动模式），而 omp 的
 * `update.auto` 只由交互式启动链路执行（omp 源码 main.ts 的
 * `runInteractiveMode`，rpc 分支连 `checkForNewVersion` 都不跑）。开关开了
 * 却没有进程会执行它，所以由桌面端在启动时代跑这一趟。
 *
 * `busy` 用于排除「更新中 / 安装中」：两个状态位都由 useOmpHealth 持有，
 * 传进来而不是在这里 import，避免 composable 之间形成环依赖。
 */
export function shouldAutoInstallOmp(options: {
  /** 开关是否已开（读到了配置且为 true） */
  enabled: boolean
  /** omp 是否已安装：未安装时该触发的是安装引导，不是更新 */
  installed: boolean
  /** 健康状态：只有 outdated（已确认有新版本）才动手 */
  status: OmpHealthStatus
  /** 正在更新或一键安装中：避免两条更新通道互相覆盖输出 */
  busy: boolean
}): boolean {
  return options.enabled && options.installed && !options.busy && options.status === 'outdated'
}

export function useOmpAutoUpdate() {
  const settings = useOmpSettingsStore()

  /** 开关是否可操作：读到了配置才能改（未读到时渲染成禁用而不是误导用户） */
  const ready = computed(() => loaded.value)

  async function load(): Promise<void> {
    // 并发调用共享在飞的那一次：旧版 `if (loading) return` 让后来者立刻
    // resolve，读到的还是加载前的默认 enabled=false——「关于」页与启动链
    // 同时 load 时必踩（启动判定据此静默跳过自更新）。
    if (inflight) return inflight
    loading.value = true
    errorText.value = ''
    inflight = (async () => {
      try {
        const snapshot = await readOmpConfig(settings.activeWorkspace || undefined)
        // 未设置（undefined）按关渲染：omp 的默认就是关
        enabled.value = snapshot.updateAuto === true
        loaded.value = true
      } catch (error) {
        errorText.value = error instanceof Error ? error.message : String(error)
        loaded.value = false
      } finally {
        loading.value = false
        inflight = null
      }
    })()
    return inflight
  }

  async function set(next: boolean): Promise<boolean> {
    if (saving.value) return false
    saving.value = true
    errorText.value = ''
    // 先翻转再保存：保存失败时由 catch 回滚，用户不会看到「点了没反应」
    const previous = enabled.value
    enabled.value = next
    try {
      const snapshot = await saveOmpConfig(
        { updateAuto: next },
        settings.activeWorkspace || undefined,
      )
      // 以保存后的快照为准（含失败回退场景下的真实落盘值）
      enabled.value = snapshot.updateAuto === true
      loaded.value = true
      return true
    } catch (error) {
      enabled.value = previous
      errorText.value = error instanceof Error ? error.message : String(error)
      return false
    } finally {
      saving.value = false
    }
  }

  return { enabled, ready, loading, saving, errorText, load, set }
}