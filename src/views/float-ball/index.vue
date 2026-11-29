<script setup lang="ts">
/**
 * 悬浮球（对齐 zcode-assistant）：双环显示最紧张的两档配额，中心双行百分比。
 * - 拖拽移动；悬停 → 显示信息面板（float-panel 独立窗口）；
 * - 单击 → 固定/取消固定面板；双击 → 打开主界面；
 * - 鼠标进入通过 float://ball-enter、离开通过 float://ball-leave 通知面板
 *   「鼠标还在不在球上」（跨窗口 hover 需事件协调，否则面板会在鼠标还在球上时收掉自己）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MyDualRing } from '@/components/MyUI'
import {
  emitBallEnter,
  emitBallLeave,
  floatOpenMenu,
  floatPanelPinned,
  lastQuota,
  showFloatPanel,
  showMainWindow,
  toggleFloatPanelPin,
} from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { listenChannel } from '@/api/omp/bridge'
import type { QuotaBroadcast, QuotaSnapshot } from '@/api/omp/types'
import { metricPercent, ringMetrics } from '@/utils/quota'
import type { QuotaDisplayMode } from '@/utils/quota'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useGlobalStore } from '@/stores/modules/global'
import { useWindowVisible } from '@/composables/useWindowVisible'
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'FloatBall' })

const { t } = useLocale()

const settings = useOmpSettingsStore()
const globalStore = useGlobalStore()

/** 单击判定窗口：双击时取消挂起的固定动作 */
const CLICK_DELAY = 260

const broadcast = ref<QuotaBroadcast | null>(null)
const pinned = ref(false)
let clickTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 球只讲「主供应商」（当前默认模型所属的那家）的两档占比。
 *
 * 绝对量类（余额 / 积分）没有比值，画不成环，明确不上球——44px 的圆里塞个
 * 「$12.30」信息量还不如托盘和面板，这类数据留给它们展示。
 */
const snapshotOfPrimary = computed<QuotaSnapshot | null>(() => {
  const payload = broadcast.value
  if (!payload) return null
  if (payload.primary) {
    const hit = payload.snapshots.find((snapshot) => snapshot.providerId === payload.primary)
    if (hit) return hit
  }
  return payload.snapshots[0] ?? null
})

const rings = computed(() => ringMetrics(snapshotOfPrimary.value))

/** 两档的**已用占比**：颜色分档与「还有没有数据」判定都用它，不受展示口径影响 */
const used5 = computed(() => metricPercent(rings.value[0] ?? null))
const usedW = computed(() => metricPercent(rings.value[1] ?? null))

/**
 * 展示口径：`remaining` 时环的填充与中心数字都换算成剩余量（越满 = 剩得越多），
 * 但颜色分档仍按已用占比（见模板的 :color-value）——「还剩 63%」不该显示成红色。
 *
 * 口径**优先取广播载荷**而不是本窗口的 store：球是独立 webview，Pinia 只在创建时
 * 从 localStorage 水合一次，主窗口里改口径不会推到这边。载荷本来就带 displayMode
 * （托盘文案靠它渲染），这里不取就等于把「切了不生效」写死——隐藏再打开也不行。
 * store 只做载荷尚未到达前的初值。
 */
const displayMode = computed<QuotaDisplayMode>(() => broadcast.value?.displayMode ?? settings.quotaDisplayMode)
/** 展示口径换算：无数据为 null；remaining 口径下取补数（越满 = 剩得越多） */
const ringOf = (used: number | null): number | null => {
  if (used == null) return null
  return displayMode.value === 'remaining' ? 100 - used : used
}
const ring5 = computed(() => ringOf(used5.value))
const ringW = computed(() => ringOf(usedW.value))

const unlisten: Array<() => void> = []
let disposed = false

/**
 * 无配额数据时中心点的脉冲：JS 步进而不是 CSS animation。
 *
 * 透明 WebView2 上任意无限动画都会把合成器顶在 60fps 持续重光栅
 * （项目实测：去掉无限动画后空闲 CPU 从 29% 降到 7.5%）。
 * 这里用 ~30fps 的定时器写自定义属性，CSS 只负责声明取值。
 */
const PULSE_PERIOD_MS = 1600
const PULSE_STEP_MS = 33
let pulseTimer: ReturnType<typeof setInterval> | null = null
let pulseStartedAt = 0

/** 有任一档配额可显示时就不需要脉冲点 */
const hasQuota = computed(() => used5.value != null || usedW.value != null)

/** 界面动效开关（外观设置）。关掉时脉冲定时器整个不起，见 syncPulse。 */
const motionEnabled = computed(() => globalStore.motionEnabled)

/** 球被收起（挂托盘）时停掉 33ms 脉冲定时器：隐藏 webview 里定时器照常醒 */
const windowVisible = useWindowVisible()

/**
 * 跨窗口同步：悬浮球是独立 webview，Pinia 只在创建时从 localStorage 水合一次，
 * 主窗口里切「界面动效」不会推到这边——不监听 storage 事件的话，
 * 已经开着的球会一直按旧状态跑（合上再开才生效）。
 * 只挑 motionEnabled 一个字段补丁，不整包 $patch（避免顺手改掉球窗自己的其它状态）。
 */
function onStorage(event: StorageEvent): void {
  if (event.key !== 'myui-global' || !event.newValue) return
  try {
    const next = JSON.parse(event.newValue) as { motionEnabled?: unknown }
    if (typeof next.motionEnabled === 'boolean') globalStore.motionEnabled = next.motionEnabled
  } catch {
    // 坏帧不处理：下次变更会带完整值过来
  }
}

/** 系统级无障碍偏好：桌宠的同款闸门，CSS 的 @media 掐不住 JS 定时器 */
const prefersReducedMotion = ref(false)
let motionQuery: MediaQueryList | null = null

function onReducedMotionChange(event: MediaQueryListEvent): void {
  prefersReducedMotion.value = event.matches
}

function pulseTick(): void {
  const phase = ((Date.now() - pulseStartedAt) % PULSE_PERIOD_MS) / PULSE_PERIOD_MS
  // 0.5 → 1 → 0.5 的正弦往复，对应原来的 0%/50%/100% 关键帧
  const wave = 0.5 - 0.5 * Math.cos(phase * 2 * Math.PI)
  const root = document.documentElement
  root.style.setProperty('--fb-dot-scale', (0.85 + wave * 0.25).toFixed(3))
  root.style.setProperty('--fb-dot-opacity', (0.5 + wave * 0.5).toFixed(3))
}

function syncPulse(): void {
  // 四个闸门缺一不可：有配额可显示（不需要脉冲）/ 动效开关关了 / 系统要求减少动效 /
  // 窗口收起。窗口隐藏这条不能省——html.window-hidden 只暂停 CSS 动画的渲染，
  // 掐不住这个 33ms 定时器在隐藏 webview 里继续醒（桌宠为此挂了同一个闸门，
  // 见 useWindowVisible：WebView2 隐藏后定时器照常跑，空闲唤醒毫无意义）。
  if (hasQuota.value || !motionEnabled.value || prefersReducedMotion.value || disposed || !windowVisible.value) {
    if (pulseTimer !== null) {
      clearInterval(pulseTimer)
      pulseTimer = null
    }
    if (!motionEnabled.value || prefersReducedMotion.value) {
      // 停表后把变量按静态值收尾，否则会冻结在最后一次步进的相位上（可能半透明）
      document.documentElement.style.setProperty('--fb-dot-scale', '1')
      document.documentElement.style.setProperty('--fb-dot-opacity', '1')
    }
    return
  }
  if (pulseTimer !== null) return
  pulseStartedAt = Date.now()
  pulseTick()
  pulseTimer = setInterval(pulseTick, PULSE_STEP_MS)
}

watch([hasQuota, motionEnabled, prefersReducedMotion, windowVisible], () => syncPulse(), { immediate: true })

onMounted(async () => {
  window.addEventListener('storage', onStorage)
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  prefersReducedMotion.value = motionQuery.matches
  motionQuery.addEventListener('change', onReducedMotionChange)
  if (!isTauriRuntime()) return
  try {
    broadcast.value = await lastQuota<QuotaBroadcast>()
    pinned.value = await floatPanelPinned()
  } catch {
    // 忽略：轮询到位后会补上
  }
  // 组件可能在这两个 await 期间就被卸载 —— 那时 unlisten 数组已经遍历完了，
  // 补登记进去的监听就永远没人摘。
  const track = (promise: Promise<() => void>): void => {
    void promise.then((off) => {
      if (disposed) off()
      else unlisten.push(off)
    })
  }
  // Rust emit 的事件：payload 即事件值本身（不是 { payload } 包装）
  track(
    listenChannel('quota://updated', (payload) => {
      broadcast.value = (payload as unknown as QuotaBroadcast) ?? null
    }),
  )
  track(
    listenChannel('float://panel-pinned', (payload) => {
      pinned.value = (payload as unknown) === true
    }),
  )
  track(
    listenChannel('window://dragged', (payload) => {
      // Rust 全局拖动结束（有位移）：抑制紧随其后的 click，避免拖完误切固定态
      if ((payload as unknown) === 'float-ball') suppressClickUntil = Date.now() + 400
    }),
  )
})

onBeforeUnmount(() => {
  disposed = true
  if (pulseTimer !== null) {
    clearInterval(pulseTimer)
    pulseTimer = null
  }
  for (const off of unlisten) off()
  unlisten.length = 0
  if (clickTimer) clearTimeout(clickTimer)
  window.removeEventListener('storage', onStorage)
  motionQuery?.removeEventListener('change', onReducedMotionChange)
})

/**
 * 拖动由 Rust 的全局输入监视完成（球窗收不到鼠标按下事件，见 float.rs）。
 * 拖完松手后若 webview 仍派发 click，会被误当成单击切固定态——Rust 在拖动
 * 结束时广播 `window://dragged`，这里短暂忽略紧随其后的单击。
 */
let suppressClickUntil = 0

function onMouseEnter(): void {
  // 先广播「鼠标在球上」：面板据此知道鼠标停在球上时不该把自己收起
  //（鼠标从面板移回球时，面板的 mouseleave 先到、球的 mouseenter 后到）
  void emitBallEnter().catch(() => undefined)
  void showFloatPanel().catch(() => undefined)
}

function onMouseLeave(): void {
  void emitBallLeave().catch(() => undefined)
}

function onClick(): void {
  if (Date.now() < suppressClickUntil) return
  if (clickTimer) return
  clickTimer = setTimeout(() => {
    clickTimer = null
    // 再查一次：click 可能先于 Rust 的 `window://dragged` 广播到达（松开到轮询
    // 检测有 ~16ms 延迟），只在入口判断会让拖完松手仍然切换固定态。
    if (Date.now() < suppressClickUntil) return
    void toggleFloatPanelPin().catch(() => undefined)
  }, CLICK_DELAY)
}

function onDoubleClick(): void {
  if (clickTimer) {
    clearTimeout(clickTimer)
    clickTimer = null
  }
  void showMainWindow().catch(() => undefined)
}

/** 键盘等价于原地单击；双击专属的“打开主界面”仍由鼠标手势保留。 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  onClick()
}

/**
 * 右键：原生菜单（球窗口只有 64×64，HTML 浮层会被窗口边界裁掉）。
 * 菜单项的动作全在 Rust 侧执行，这里只负责把当前语言的文案递过去。
 */
function onContextMenu(event: MouseEvent): void {
  event.preventDefault()
  void floatOpenMenu({
    hide: t('omp.floatBallHide'),
    pin: t('omp.floatBallPin'),
    showMain: t('omp.floatBallShowMain'),
    switchProvider: t('omp.floatBallSwitchProvider'),
  }).catch(() => undefined)
}
</script>

<template>
  <div class="fb-stage">
    <div
      class="fb-ball"
      :class="{ 'fb-ball-pinned': pinned }"
      role="button"
      tabindex="0"
      :aria-pressed="pinned"
      :aria-label="pinned ? t('omp.floatBallPinnedHint') : t('omp.floatBallUnpinnedHint')"
      :title="pinned ? t('omp.floatBallPinnedHint') : t('omp.floatBallUnpinnedHint')"
      @keydown="onKeydown"
      @mouseenter="onMouseEnter"
      @mouseleave="onMouseLeave"
      @click="onClick"
      @dblclick="onDoubleClick"
      @contextmenu="onContextMenu"
    >
      <span v-if="pinned" class="fb-pin-dot" />
      <div class="fb-inner">
        <div class="fb-ring-layer">
          <MyDualRing
            :size="52"
            :value="ring5"
            :color-value="used5 ?? undefined"
            :inner-value="ringW"
            :inner-color-value="usedW ?? undefined"
            :warn-at="70"
            :danger-at="90"
          />
        </div>
        <div class="fb-center">
          <template v-if="used5 != null || usedW != null">
            <div class="fb-line">
              <span class="fb-pct">{{ ring5 != null ? Math.round(ring5) : '—' }}</span>
              <span class="fb-unit">%</span>
            </div>
            <div v-if="usedW != null" class="fb-line fb-line-sub">
              <span class="fb-pct-sm">{{ ringW != null ? Math.round(ringW) : '—' }}</span>
              <span class="fb-unit-sm">%</span>
            </div>
          </template>
          <span v-else class="fb-dot" />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.fb-ball:focus-visible {
  outline: 2px solid var(--accent);
  /* 内缩：窗口已贴球盒（64×64），外扩 3px 会被窗口边裁掉 */
  outline-offset: -2px;
}
</style>
