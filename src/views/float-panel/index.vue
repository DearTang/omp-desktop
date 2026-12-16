<script setup lang="ts">
/**
 * 悬浮球的悬停信息面板（独立 float-panel 窗口）：按供应商列出全部配额档位。
 *
 * 收起联动：鼠标在面板内或还在球上 → 不收起；两者都没有 → 250ms 后收起。
 * 面板自己知道「鼠标在面板内」（mouseenter/mouseleave），「鼠标在球上」靠
 * 球的 float://ball-enter / float://ball-leave 广播同步（跨窗口 hover 必须
 * 经后端，前端 JS emit 不保证投递到别的 webview）。
 *
 * 展示口径全部来自 `@/utils/quota` 的纯函数：档位名、值文案、颜色阈值与托盘同源，
 * 面板说 70% 是黄、球说 70% 是绿这种事不允许发生。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { closeFloatPanel, floatPanelPinned, floatPanelReposition, hideFloatPanel, lastQuota, minimaxCreditSetFallback, minimaxCreditStatus, minimaxResetStatus, minimaxResetUse, openLoginCapture, zcodeResetIdempotencyKey, zcodeResetStatus, zcodeResetUse } from '@/api/omp/commands'
import { isTauriRuntime, listenChannel, emitChannelRequest } from '@/api/omp/bridge'
import { MyTooltip, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import type { MinimaxCreditStatus, MinimaxResetCard, MinimaxResetStatus, QuotaBroadcast, QuotaMetric, QuotaSnapshot, ResetStatus } from '@/api/omp/types'
import { metricLabel, metricPercent, metricValueText, snapshotTitle, sortMetrics, usageTone, canResetWindow, QUOTA_RESET_MIN_PERCENT } from '@/utils/quota'
import type { QuotaDisplayMode } from '@/utils/quota'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

defineOptions({ name: 'FloatPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

const HIDE_DELAY = 250
/** 窗口高度唯一上限：屏幕工作区（再高的面板也放不下，物理约束而非人为截断） */
const panelMaxHeight = (): number => Math.max(240, window.screen.availHeight - 40)

const broadcast = ref<QuotaBroadcast | null>(null)

/**
 * 展示口径（已用 / 剩余）：面板、球、托盘共用同一设置值，不各自为政。
 *
 * 优先取广播载荷：本面板是独立 webview，Pinia 只在创建时水合一次，主窗口改口径
 * 不会推到这边；载荷带 displayMode 正是为了托盘文案，这里同源取用。
 * store 只做载荷到达前的初值。
 */
const displayMode = computed<QuotaDisplayMode>(() => broadcast.value?.displayMode ?? settings.quotaDisplayMode)

/**
 * 环的填充值：随展示口径翻转，与悬浮球同规则（球在 remaining 下是 `100 - 已用`）。
 * 颜色阈值仍走 metricPercent（已用占比）——「还剩 63%」不该显示成红色。
 */
function ringPercent(metric: QuotaMetric): number | null {
  const used = metricPercent(metric)
  if (used == null) return null
  return displayMode.value === 'remaining' ? 100 - used : used
}
/** 正在查看的供应商；null = 跟随「主供应商」自动选 */
const selectedId = ref<string | null>(null)
const pinned = ref(false)
let hideTimer: ReturnType<typeof setTimeout> | null = null

/** 事件回调里读最新固定态（闭包旧值问题） */
const pinnedRef = ref(false)
watch(pinned, (value) => (pinnedRef.value = value), { immediate: true })

/** 鼠标是否在面板内 */
const hovering = ref(false)
/** 鼠标是否在悬浮球上（跨窗口：球 enter/leave 广播同步） */
const ballHovered = ref(false)

function cancelHide(): void {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

/**
 * 唯一的隐藏入口：固定态、鼠标在面板内、鼠标还在球上——任一成立都不隐藏。
 *
 * 「离开面板立即隐藏」在跨窗口 hover 下必然出错，两个方向都会翻车：
 * - 鼠标从面板移回球：面板的 mouseleave 先到、球的 mouseenter 后到，
 *   立即隐藏会在鼠标还停在球上时把面板收掉（球不会再触发 mouseenter，面板就没了）；
 * - 鼠标从球移到面板：球的 float://ball-leave 广播可能**晚于**面板的 mouseenter
 *   到达，cancelHide 先跑（当时还没有定时器，等于什么都没取消），
 *   随后 ball-leave 又起一个定时器 → 面板在鼠标底下消失。
 * 所以改成「延迟 + 到期再查一次状态」：两个方向的乱序都能兜住。
 */
function requestHide(): void {
  if (pinnedRef.value) return
  if (hovering.value) return
  if (ballHovered.value) return
  cancelHide()
  hideTimer = setTimeout(() => {
    hideTimer = null
    // 等待期间鼠标可能又回来了：到期再查一次
    if (hovering.value || ballHovered.value) return
    void hideFloatPanel().catch(() => undefined)
  }, HIDE_DELAY)
}

/** 鼠标进入面板：不收起 */
function onPanelEnter(): void {
  hovering.value = true
  cancelHide()
}

/** 鼠标离开面板：延迟收起（鼠标可能只是移回球上，那边会取消这次收起） */
function onPanelLeave(): void {
  hovering.value = false
  requestHide()
}

const unlisten: Array<() => void> = []
let disposed = false

const refreshing = ref(false)
let refreshTimeout: ReturnType<typeof setTimeout> | null = null
function finishRefresh(): void {
  if (refreshTimeout) {
    clearTimeout(refreshTimeout)
    refreshTimeout = null
  }
  refreshing.value = false
}
/**
 * 手动刷新：交给主窗口的配额 store（`quota://refresh-requested`），不直接调 Rust
 * `quota_refresh_all`。后者只读磁盘上的源配置，不掌握模型管理里已删除 / 禁用的供应商，
 * 会把它们的配额重新广播回来，在面板上「复活」直到下一次过滤后的广播覆盖。
 * 本面板靠 quota://updated 收数，收到即收掉转圈。
 */
function refreshNow(): void {
  if (refreshing.value) return
  refreshing.value = true
  // 主窗口没有可查的源或查询失败时不产生 quota://updated，兜底收掉转圈
  refreshTimeout = setTimeout(finishRefresh, 15_000)
  void emitChannelRequest('quota://refresh-requested', {}).catch(finishRefresh)
}

/** 注册监听并登记退订句柄。
 *
 * 卸载发生在 listenChannel 的 await 期间时，句柄会在 onBeforeUnmount 走完之后才到手，
 * 直接 push 进 unlisten 就永远不会被调用——监听泄漏。已卸载时立刻退订。
 * 与 float-ball 的同名处理保持一致。
 */
function track(off: () => void): void {
  if (disposed) {
    off()
    return
  }
  unlisten.push(off)
}

/**
 * 主供应商排最前（托盘 tooltip / 悬浮球用的就是它）。
 *
 * 星标移进「供应商」行之后不再需要换位抑制：星不再跟着胶囊移动，
 * 点星后胶囊立刻换位不会造成「在原位再点一次把别家设成默认」的误操作。
 */
const snapshots = computed<QuotaSnapshot[]>(() => {
  const list = broadcast.value?.snapshots ?? []
  const primary = broadcast.value?.primary
  if (!primary) return list
  return [...list].sort((a, b) => {
    if (a.providerId === primary) return -1
    if (b.providerId === primary) return 1
    return 0
  })
})

const current = computed<QuotaSnapshot | null>(() => {
  const list = snapshots.value
  if (list.length === 0) return null
  return list.find((snapshot) => snapshot.providerId === selectedId.value) ?? list[0]
})

/** 主供应商 id（托盘 tooltip / 悬浮球读的就是它） */
const primaryId = computed(() => broadcast.value?.primary ?? '')

/**
 * 空态文案：**「一个源都没配」和「配了但一家都没查通」是两回事**，合并成一句
 * 「未配置配额查询」会把用户引到设置页反复开关，而真正的问题是查询失败。
 * 载荷里存在带 error 的快照即说明配过，只是这一轮没查通。
 */
const emptyHint = computed(() => {
  const list = snapshots.value
  if (list.length > 0) return list[0]?.error || '暂无数据'
  return '未配置配额查询，暂无数据'
})

/**
 * 设主供应商：**不直接写 store**，而是把意图回传给主窗口。
 *
 * 主供应商的真源在主窗口的 settings store（持久化 localStorage），托盘只吃广播载荷，
 * 本面板既不能调 `broadcast_quota`（不在白名单）也没有独立写权限。走事件回传链：
 *   面板 emit → 主窗口监听 → 改 store + broadcast() → Rust refresh_tray + emit quota://updated
 * 结果与在设置页点星标完全一致（托盘菜单排序、tooltip、球与面板的默认项一起变）。
 */
const primaryPending = ref('')
function setPrimary(providerId: string): void {
  if (!providerId || primaryPending.value) return
  primaryPending.value = providerId
  void emitChannelRequest('quota://set-primary-requested', { providerId })
    .catch((error) => {
      toast(t('omp.quotaPrimaryFailed'), { type: 'error' })
      console.warn('[float-panel] 设主供应商请求发送失败', error)
    })
    .finally(() => {
      // 广播回来后 primaryId 会变；这里只做短时防抖（避免连点）
      setTimeout(() => {
        primaryPending.value = ''
      }, 600)
    })
}

/**
 * 星标点击：已是默认的那颗不做动作（否则白跑一次请求），其余交给 setPrimary。
 *
 * 模板上用的是 `aria-disabled` 而不是 `disabled`：真的 disabled 的按钮在设主
 * 成功后会立刻变成 disabled，浏览器把焦点丢回 body，键盘用户直接失去位置。
 */
function starClick(providerId: string): void {
  if (!providerId || providerId === primaryId.value || primaryPending.value) return
  setPrimary(providerId)
}

/** 星标的可访问名：可点时说动作，已是默认时说状态 */
function starLabel(providerId: string): string {
  return providerId === primaryId.value ? t('omp.quotaPrimaryAlready') : t('omp.quotaPrimarySet')
}

/** 当前供应商的档位：时间窗排序在前，占比档优先于余额档 */
const rows = computed(() => (current.value ? sortMetrics(current.value.metrics) : []))

/**
 * 当前供应商的补充指标：参考性用量档，同样按时间窗 + 类型排序。
 *
 * 与 `rows` 分开而不是合并后一次渲染：补充指标不画环（没有参照系）、
 * 不参与主配色的告警语义，且要在视觉上与主配额分区。
 */
const supplementRows = computed(() =>
  current.value?.supplements ? sortMetrics(current.value.supplements) : [],
)

/* ---------- 可重置额度（智谱 Coding Plan / MiniMax 编程套餐） ----------
 * 两家的重置模型**不一样**，所以是两条独立通道而不是共用一套 UI：
 * - 智谱 ZCode：按**时间窗**给次数（5 小时 / 每周各一栏），次数会过期；
 * - MiniMax：按**券**给，一张券 = 一次「完全重置」，每张带自己的到期日。
 * 强行套同一结构会让其中一家的「最早到期」和「重置的是哪一档」都说错。
 *
 * 两家都按**端点**识别而不是 provider id：同一个 provider id 换个 baseUrl
 * 就可能不是套餐站（或反之），id 判定会误展示。
 */
const ZHIPU_HOST_SUFFIXES = ['bigmodel.cn', 'z.ai']
const MINIMAX_HOST_SUFFIXES = ['minimaxi.com', 'minimax.cn', 'minimax.io', 'minimax.chat']
/** StepFun 控制台登录态（Step Plan 订阅额度只认它）：API 域名即套餐站 */
const STEP_HOSTS = ['api.stepfun.com', 'api.stepfun.ai']

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return ''
  }
}

const resetStatus = ref<ResetStatus | null>(null)
/** 取数失败的原因（如「尚未登录 ZCode 账号」）；非空时只展示提示，不展示按钮 */
const resetError = ref('')
const resetting = ref<string>('')
const minimaxStatus = ref<MinimaxResetStatus | null>(null)
const minimaxError = ref('')
const resettingCard = ref('')

/** 当前查看的供应商属于哪一家的套餐站；都不是则不展示重置区 */
const resetVendor = computed<'zhipu' | 'minimax' | 'step' | null>(() => {
  const host = hostOf(current.value?.baseUrl ?? '')
  if (!host) return null
  if (ZHIPU_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return 'zhipu'
  if (MINIMAX_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return 'minimax'
  if (STEP_HOSTS.includes(host)) return 'step'
  return null
})

/** 重置区只对真有「可重置额度」的两家展示；StepFun 没有重置券/次数概念 */
const showReset = computed(() => resetVendor.value === 'zhipu' || resetVendor.value === 'minimax')

/**
 * 配额错误是否属于登录态失效。判据是两家服务端自己的措辞
 * （「登录」/ not login / cookie is missing），而不是错误码——
 * 1004 在不同端点含义不同，认文案才稳。
 * Key 无效、网络失败之类的错误**不**给登录按钮：给了也修不了，反而误导。
 */
const quotaErrorNeedsLogin = computed(() => {
  const error = current.value?.error ?? ''
  if (!error || !resetVendor.value) return false
  return /登录|not login|cookie is missing/i.test(error)
})

/** 配额错误旁的「去登录」：按识别出的供应商走对应登录通道 */
function quotaLogin(): void {
  if (resetVendor.value === 'minimax') void goMinimaxLogin()
  else if (resetVendor.value === 'zhipu') void goLoginCapture()
  else if (resetVendor.value === 'step') void goStepLogin()
}

/**
 * 两个窗口的可重置档；次数为 0 的排在后面（有的先点）。
 *
 * 同时挂上**对应配额档的已用占比**（resetType `fiveHour`/`week` 与 metric key 同名）：
 * 重置按钮只在用量达到 QUOTA_RESET_MIN_PERCENT 时解锁——额度还够用时重置纯属浪费次数，
 * 而重置次数本身很稀缺（见设置页说明），不能让用户顺手点掉。
 */
const resetWindows = computed(() => {
  const status = resetStatus.value
  if (!status) return []
  const labelKey: Record<string, string> = {
    fiveHour: 'omp.quotaResetFiveHour',
    week: 'omp.quotaResetWeek',
  }
  const metricsByKey = new Map(rows.value.map((metric) => [metric.key, metric]))
  return [status.fiveHour, status.week]
    // 变量名避开 window：模板作用域里同名 v-for 变量会遮蔽全局 window
    .map((win) => {
      const metric = metricsByKey.get(win.resetType) ?? null
      const percent = metricPercent(metric)
      return {
        ...win,
        label: t(labelKey[win.resetType] ?? 'omp.quotaResetWeek'),
        percent,
        // 拿不到该档占比时**不放行**：宁可让用户看到按钮灰着（附原因），
        // 也不要因为「数据缺失」而误判成「额度用满了」白扣一次重置
        unlocked: canResetWindow(win.available, percent),
      }
    })
    .sort((a, b) => b.available - a.available)
})

/** 重置按钮不可用时的原因（悬停提示）：次数用尽 > 数据缺失 > 用量未达门槛 */
function resetBlockReason(win: { available: number; percent: number | null }): string {
  if (win.available === 0) return t('omp.quotaResetNoneLeft')
  if (win.percent == null) return t('omp.quotaResetNeedUsageUnknown')
  return t('omp.quotaResetNeedUsage', {
    percent: Math.round(win.percent),
    threshold: QUOTA_RESET_MIN_PERCENT,
  })
}

/** 取数序号：快速切换供应商时，迟到响应不得覆盖新一轮结果 */
let resetLoadSeq = 0

async function loadResetStatus(): Promise<void> {
  const seq = ++resetLoadSeq
  const vendor = resetVendor.value
  // 券与积分是**账号级**资源：按当前查看的供应商取它自己的登录态，
  // 取不到就是这家没登录（不拿别家的数字顶上）。
  // 档案由 Rust 随快照下发：两家同供应商的账号各有各的档案，
  // 用 providerId 当键会让两个账号共用一把会话（看错账）。
  const profile = current.value?.accountProfile ?? ''
  if (!vendor || !profile) {
    resetStatus.value = null
    resetError.value = ''
    minimaxStatus.value = null
    minimaxError.value = ''
    credit.value = null
    creditError.value = ''
    return
  }
  try {
    if (vendor === 'zhipu') {
      const status = await zcodeResetStatus(profile)
      // await 期间供应商可能已切换：迟到的旧响应不得写进新供应商的状态
      //（catch 里本就有同款代数校验，try 成功路径此前漏了）
      if (seq !== resetLoadSeq) return
      resetStatus.value = status
      resetError.value = ''
      minimaxStatus.value = null
      minimaxError.value = ''
    } else {
      // 券与积分是两路独立凭据（控制台会话 / MiniMax Code OAuth）：并发发起，
      // 券失败也不阻断积分取数，否则「只登录 Code」的用户连积分池都看不到。
      const creditTask = loadCreditStatus(profile)
      try {
        const status = await minimaxResetStatus(profile)
        if (seq !== resetLoadSeq) return
        minimaxStatus.value = status
        minimaxError.value = ''
        resetStatus.value = null
        resetError.value = ''
      } catch (error) {
        if (seq !== resetLoadSeq) return
        minimaxStatus.value = null
        minimaxError.value = error instanceof Error ? error.message : String(error)
        resetStatus.value = null
        resetError.value = ''
      }
      await creditTask
    }
  } catch (error) {
    if (seq !== resetLoadSeq) return
    // 只剩智谱那条路会走到这里
    resetStatus.value = null
    resetError.value = error instanceof Error ? error.message : String(error)
    minimaxStatus.value = null
    minimaxError.value = ''
  } finally {
    // 高度必须在这里补量一次：重置区是异步返回后才进 DOM 的，而 syncWindowHeight
    // 原先只挂在 watch(rows) 与挂载上——数据到位时 DOM 变高但没人再量，窗口停在旧高度，
    // 底部的「最早 {time} 过期」行被 overflow:hidden 裁掉（用户实测截图即此现象）。
    // 不能只靠 watch(resetStatus)：同一供应商重复拉取时值未变，watch 不触发。
    if (seq === resetLoadSeq) syncWindowHeight()
  }
}

/** 执行重置：90% 用量门控 + 次数 > 0 已在按钮层拦住误触，不再二次确认 */
async function runReset(resetType: string, label: string): Promise<void> {
  if (resetting.value) return
  resetting.value = resetType
  try {
    // 幂等键一次点击一个：失败重试复用它，服务端按键去重，不会二次扣额度
    const key = await zcodeResetIdempotencyKey()
    const result = await zcodeResetUse(current.value?.accountProfile ?? '', resetType, key)
    toast(
      result.used ? t('omp.quotaResetDone', { label }) : t('omp.quotaResetNotApplied'),
      { type: result.used ? 'success' : 'warning' },
    )
    await loadResetStatus()
    // 重置调用已完成：配额数字仍是重置前那轮查询的结果，立刻重查一次并广播
    // （面板靠 quota://updated 收数，否则要等下一轮 30 秒轮询才变）。
    // 不按 used 判定：幂等重放时服务端可能回 used=false，但额度其实已生效。
    refreshNow()
  } catch (error) {
    toast(t('omp.quotaResetFailed', { reason: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  } finally {
    resetting.value = ''
  }
}

/**
 * 未登录 ZCode：直接开登录窗口抓取凭据，抓到后自动重取重置状态。
 *
 * 档案与模板都来自快照（Rust 侧算好）：同一家第二个账号有自己的档案，
 * 登录页则沿用内置 zcode 模板（登录页一样，只有账号不同）。
 */
async function goLoginCapture(): Promise<void> {
  const profile = current.value?.accountProfile ?? ''
  const template = current.value?.captureTemplate ?? ''
  if (!profile) return
  try {
    await openLoginCapture(profile, template || undefined)
    // 登录窗口在独立 webview 里跑；抓到 token 后 Rust 广播 auth://token-captured
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  }
}

/** 未登录 StepFun 控制台：按该源的账号档案登录（内置 stepfun 档案是模板） */
async function goStepLogin(): Promise<void> {
  const profile = current.value?.accountProfile ?? ''
  const template = current.value?.captureTemplate ?? ''
  if (!profile) return
  try {
    await openLoginCapture(profile, template || undefined)
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  }
}

/* ---------- 可重置额度：MiniMax（按券消耗） ---------- */

/**
 * MiniMax 的「完全重置」是**一次清空所有档位**（5 小时 + 每周 + 工具调用），
 * 不是按档重置。所以解锁只看**整体最紧张的那一档**：任一档逼近上限就该重置，
 * 而全都不紧张时不该浪费券。
 */
const minimaxResetPercent = computed<number | null>(() => {
  const percents = rows.value
    .map((metric) => metricPercent(metric))
    .filter((value): value is number => value != null)
  return percents.length ? Math.max(...percents) : null
})

/** 券可不可点：有券 + 知道用量 + 整体最紧的一档达到门槛（复用智谱同一个判定函数） */
const minimaxUnlocked = computed(() =>
  canResetWindow(minimaxStatus.value?.cards.length ?? 0, minimaxResetPercent.value),
)

function minimaxBlockReason(): string {
  if (!minimaxStatus.value?.cards.length) return t('omp.quotaResetNoneLeft')
  if (minimaxResetPercent.value == null) return t('omp.quotaResetNeedUsageUnknown')
  return t('omp.quotaResetNeedUsage', {
    percent: Math.round(minimaxResetPercent.value),
    threshold: QUOTA_RESET_MIN_PERCENT,
  })
}

const minimaxCards = computed<MinimaxResetCard[]>(() => minimaxStatus.value?.cards ?? [])

/** 消耗一张券。传整张卡（幂等键 outBizNo 在卡里）；失败重试复用同一张，服务端回 REPLAYED 不二次扣 */
async function runMinimaxReset(card: MinimaxResetCard): Promise<void> {
  if (resettingCard.value) return
  const profile = current.value?.accountProfile ?? ''
  if (!profile) return
  resettingCard.value = card.cardId
  try {
    const result = await minimaxResetUse(profile, card)
    if (result.used) {
      toast(t('omp.quotaResetDone', { label: t('omp.quotaResetFull') }), { type: 'success' })
    } else if (result.outcome === 'LOCK_BUSY') {
      toast(t('omp.quotaResetBusy'), { type: 'warning' })
    } else if (result.outcome === 'EXPIRED' || result.outcome === 'NOT_FOUND') {
      toast(t('omp.quotaResetCardGone'), { type: 'warning' })
    } else {
      toast(t('omp.quotaResetNotApplied'), { type: 'warning' })
    }
    await loadResetStatus()
    // 券调用已完成：配额数字立刻重查一次，不等下一轮轮询（REPLAYED 也算已生效）
    refreshNow()
  } catch (error) {
    toast(t('omp.quotaResetFailed', { reason: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  } finally {
    resettingCard.value = ''
  }
}

/**
 * 未登录 MiniMax 控制台：开登录窗口抓会话，抓到后自动重取重置状态。
 *
 * 登录的是**当前查看的这家**账号：以内置 `minimax` 档案为模板派生一条
 * （登录页与取回字段一样，只有账号不同），凭据因此落在独立的 provider 键下。
 */
async function goMinimaxLogin(): Promise<void> {
  const profile = current.value?.accountProfile ?? ''
  const template = current.value?.captureTemplate ?? ''
  if (!profile) return
  try {
    await openLoginCapture(profile, template || undefined)
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  }
}

/* ---------- 积分余额与「积分自动消耗」开关（MiniMax） ----------
 * 与重置券同一套登录态、同一批接口网关，但读的是另一组端点：
 * `token_plan_credit`（余额 + 开关状态）与 `token_plan_credit/fallback`（PUT 开关）。
 * 两者都只在 MiniMax 套餐站出现，非 MiniMax 供应商整个区块不渲染。
 */
const credit = ref<MinimaxCreditStatus | null>(null)
/** 积分取数失败原因（未登录 / 网络）；非空时只展示提示 */
const creditError = ref('')
const creditUpdating = ref(false)
/** 序号：快速切换供应商时，迟到响应不得覆盖新一轮结果 */
let creditLoadSeq = 0

/** 积分区块只在 MiniMax 供应商下出现（余额取自当前账号档案） */
const showCredit = computed(() => resetVendor.value === 'minimax')

/**
 * 余额文案：面板自己取到的剩余积分。
 *
 * Rust 侧只在**会话通道**（accountToken）把积分合成进主配额列表；
 * Key 通道（providerKey）拿不到那一档——但面板已经按账号档案取到余额了，
 * 数字在手却不显示，就是「看不到积分余额」这个故障。
 */
const creditRemainingText = computed(() =>
  credit.value ? credit.value.remainingCredits.toLocaleString() : '—',
)

/**
 * 账户积分池文案：`付费 + 免费`（免费为 0 时只显示付费）。
 *
 * 与 MiniMax Code 客户端同一规则：8531 + 12371；免费为 0 时官方只显示付费那一个数，
 * 不拖一个「+ 0」的尾巴。
 */
const creditPoolText = computed(() => {
  const pool = credit.value?.opCredits
  if (!pool) return ''
  return pool.free > 0
    ? `${pool.purchased.toLocaleString()} + ${pool.free.toLocaleString()}`
    : pool.purchased.toLocaleString()
})

/** 积分池明细（付费 / 免费），数字统一千分位；
 *  不显示合计：服务端两个余额的小数各自截断，合计会比两项相加多 1，列出来反而让人怀疑账目 */
const creditPoolDesc = computed(() => {
  const pool = credit.value?.opCredits
  if (!pool) return ''
  return t('omp.creditPoolDesc', {
    purchased: pool.purchased.toLocaleString(),
    free: pool.free.toLocaleString(),
  })
})

/** 订阅积分明细（累计 / 已用）：主列表的 credits 档只讲剩余，这里补口径 */
const creditSessionDesc = computed(() => {
  const status = credit.value
  if (!status) return ''
  return t('omp.creditSessionDesc', {
    total: status.totalCredits.toLocaleString(),
    used: status.usedCredits.toLocaleString(),
  })
})

/**
 * 主配额列表里已经有积分档（Rust 合成的 credits 档）：余额已在上面那行显示，
 * 这里不再重复。反之（Key 通道）才由本区块补上余额。
 */
const creditInMainList = computed(() => rows.value.some((metric) => metric.kind === 'credits'))

/**
 * 积分取数：按**当前查看的供应商**取它自己的登录态。
 *
 * 取回来的余额在主配额列表里没有对应档位时（Key 通道）由本区块显示；
 * 取数失败时连开关也不给——没有登录态就谈不上升降。
 *
 * `providerId` 由调用方传入（切换供应商时由 loadResetStatus 传入当前那家），
 * 不在这里读 current —— await 期间供应商可能已切走，参数化才不会串号。
 */
async function loadCreditStatus(profile: string): Promise<void> {
  const seq = ++creditLoadSeq
  if (resetVendor.value !== 'minimax' || !profile) {
    credit.value = null
    creditError.value = ''
    return
  }
  try {
    const status = await minimaxCreditStatus(profile)
    if (seq !== creditLoadSeq) return
    credit.value = status
    creditError.value = ''
  } catch (error) {
    if (seq !== creditLoadSeq) return
    credit.value = null
    creditError.value = error instanceof Error ? error.message : String(error)
  } finally {
    // 与重置区同因：本区也是异步进 DOM，数据到位要补量一次窗口高度
    if (seq === creditLoadSeq) syncWindowHeight()
  }
}

/**
 * 切换「积分自动消耗」开关。
 *
 * 用服务端回读值收敛状态而不是乐观更新：写失败时返回旧值，
 * UI 自然回弹，不会出现「开关显示开着、实际没开」的假象。
 */
async function toggleCreditFallback(next: boolean): Promise<void> {
  if (creditUpdating.value) return
  const profile = current.value?.accountProfile ?? ''
  if (!profile) return
  creditUpdating.value = true
  try {
    const result = await minimaxCreditSetFallback(profile, next)
    if (credit.value) credit.value = { ...credit.value, fallbackEnabled: result.fallbackEnabled }
    toast(next ? t('omp.creditFallbackOn') : t('omp.creditFallbackOff'), { type: 'success' })
  } catch (error) {
    toast(t('omp.creditFallbackFailed', { reason: error instanceof Error ? error.message : String(error) }), {
      type: 'error',
    })
    // 失败后回读一次真实状态：乐观更新已被服务端返回值挡住，但请求根本没成功时
    // 本地状态仍停在切换前，这里确保与服务端一致
    await loadCreditStatus(profile)
  } finally {
    creditUpdating.value = false
  }
}

/* ---------- 窗口高度随内容自适应 ----------
 * 窗口默认 252×210 是「单档余额」时代的尺寸；智谱这类供应商有三档（5小时/周/工具调用），
 * 固定高度会把档位列表截掉——「有几档显示几档」要求面板高度跟着快照走。
 * 做法：数据落定后量 .fp-card 的内容需求高度，把窗口 resize 到该高度（完整展示，不滚动）。
 */
let heightTimer: ReturnType<typeof setTimeout> | null = null

function syncWindowHeight(): void {
  if (!isTauriRuntime()) return
  if (heightTimer) clearTimeout(heightTimer)
  heightTimer = setTimeout(() => {
    heightTimer = null
    // 量「最后一个内容元素的底边 − 卡片顶边」：卡片的 min-height:100% 会把它撑到窗口高，
    // 直接量卡片自身会形成「窗口→卡片→窗口」的增高回路；底边差只反映内容真实需求。
    const card = document.querySelector('.fp-card')
    if (!card || card.children.length === 0) return
    const last = card.children[card.children.length - 1]
    const measured = Math.ceil(last.getBoundingClientRect().bottom - card.getBoundingClientRect().top + 14 /* card 底 padding */)
    const height = measured + 2 /* 边框余量（fp-root 无内边距，卡片贴窗口边） */
    const target = Math.min(panelMaxHeight(), height)
    // 数值留痕：再出现截断，app.log 里直接能看到量测值与目标窗口高
    console.info('[float-panel] 内容高度', measured, '→ 窗口高度', target)
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow, LogicalSize }) => getCurrentWindow().setSize(new LogicalSize(252, target)))
      // 高度变了要按新高度重摆（球在屏幕底部时，长高的面板得收回屏幕内）
      .then(() => floatPanelReposition())
      .catch((error) => console.error('[float-panel] 面板高度调整失败', error))
  }, 50)
}

watch(rows, () => syncWindowHeight())

/** 切供应商：重置额度与积分按当前这家的登录态取，换源就重取一次 */
watch(selectedId, () => {
  void loadResetStatus()
})

/**
 * 当前查看的供应商变了就重取（不只 watch 胶囊）。
 *
 * 胶囊以外的路径也会换掉当前供应商：面板收起再打开时 `selectedId` 被重置为 null
 * （回到主供应商）、广播刷新后主供应商可能换人。只 watch 胶囊的话，
 * 这两种情况下券与积分还是上一家的数据——而它们是账号级资源，串号等于看错账。
 */
watch(
  () => current.value?.providerId ?? '',
  () => {
    void loadResetStatus()
  },
)

// 冷启动/广播迟到：onMounted 时快照可能还没到（showReset=false，loadResetStatus 直接
// 返回），之后快照到位时没人再触发加载——重置区就永远空白。判定从「不展示」翻到
// 「展示」时补一次。
watch(showReset, (on) => {
  if (on) void loadResetStatus()
})

onMounted(async () => {
  try {
    broadcast.value = await lastQuota<QuotaBroadcast>()
    pinned.value = await floatPanelPinned()
  } catch {
    // 忽略：主窗口广播到位后会补上
  }
  syncWindowHeight()
  // 重置额度与配额是两条独立通道：快照到了不代表登录态就绪，各自取数
  void loadResetStatus()
  // Rust emit 的事件：payload 即事件值本身（不是 { payload } 包装）
  void listenChannel('quota://updated', (payload) => {
    broadcast.value = (payload as unknown as QuotaBroadcast) ?? null
    finishRefresh()
  }).then(track)
  // 从收起态重新打开：把浏览位置收回默认供应商（面板是 hide 而非销毁，
  // 上次手动切换的 selectedId 会留着，不重置就会「重开还停在上次看的那家」）
  void listenChannel('float://panel-shown', () => {
    selectedId.value = null
    void loadResetStatus()
  }).then(track)
  // 球的鼠标进出：跨窗口 hover 的唯一真源（前端 JS emit 不保证投递到别的 webview）
  void listenChannel('float://ball-enter', () => {
    ballHovered.value = true
    cancelHide()
  }).then(track)
  void listenChannel('float://ball-leave', () => {
    ballHovered.value = false
    requestHide()
  }).then(track)
  // 登录窗口抓到凭据：立刻重取重置额度，用户不用手动刷新
  void listenChannel('auth://token-captured', () => {
    void loadResetStatus()
  }).then(track)
  void listenChannel('float://panel-pinned', (payload) => {
    pinned.value = (payload as unknown) === true
  }).then(track)
})

onBeforeUnmount(() => {
  disposed = true
  for (const off of unlisten) off()
  unlisten.length = 0
  cancelHide()
  if (heightTimer) clearTimeout(heightTimer)
  if (refreshTimeout) clearTimeout(refreshTimeout)
})

/** 重置时间：今天 HH:mm，跨天 MM-dd HH:mm */
function fmtReset(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const now = new Date()
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  if (date.toDateString() === now.toDateString()) return `${hh}:${mi}`
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

/** 有占比的档位画环，纯余额档画不了环，用一条细进度线代替 */
function ring(percent: number | null, size = 30): { circumference: number; offset: number } {
  const c = size / 2
  const circumference = 2 * Math.PI * (c - 3)
  const clamped = percent == null ? 0 : Math.max(0, Math.min(100, percent))
  return { circumference, offset: circumference * (1 - clamped / 100) }
}

/** 档位配色：与托盘同一套阈值（<70 绿 / 70–89 橙 / ≥90 红） */
function toneOf(metric: QuotaMetric): string {
  return usageTone(metricPercent(metric))
}
</script>

<template>
  <div class="fp-root" @mouseenter="onPanelEnter" @mouseleave="onPanelLeave">
    <div class="fp-card">
      <div class="fp-header">
        <span class="fp-title">
          OMP Desktop<span v-if="pinned" class="fp-pin-badge">{{ t('omp.floatPanelPinnedBadge') }}</span>
        </span>
        <span class="fp-header-actions">
          <button
            type="button"
            class="fp-refresh"
            :class="{ 'is-refreshing': refreshing }"
            :disabled="refreshing"
            :aria-label="refreshing ? t('omp.floatPanelRefreshing') : t('omp.floatPanelRefresh')"
            :title="refreshing ? t('omp.floatPanelRefreshing') : t('omp.floatPanelRefresh')"
            @click="refreshNow"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
          </button>
          <button class="fp-close" type="button" :title="pinned ? t('omp.floatPanelCollapsePinned') : t('omp.floatPanelCollapse')" @click="closeFloatPanel().catch(() => undefined)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </span>
      </div>

      <!-- 多源：胶囊只负责切换查看；设为主供应商的星标在下方「供应商」行末尾（靠右） -->
      <div v-if="snapshots.length > 1" class="fp-tabs">
        <button
          v-for="snapshot in snapshots"
          :key="snapshot.providerId"
          type="button"
          class="fp-tab"
          :class="{ active: current?.providerId === snapshot.providerId }"
          @click="selectedId = snapshot.providerId"
        >
          {{ snapshot.providerName || snapshot.providerId }}
        </button>
      </div>

      <template v-if="current">
        <!-- 星标只对当前查看的这家生效：与胶囊行分开后，点星不会误触到别家 -->
        <div class="fp-row fp-row-provider">
          <span class="fp-row-label">供应商</span>
          <span class="fp-row-line">
            <span class="fp-row-value">{{ current.providerName || current.providerId }}</span>
            <button
              v-if="snapshots.length > 1"
              type="button"
              class="fp-provider-star"
              :class="{ 'is-primary': primaryId === current.providerId }"
              :aria-disabled="primaryId === current.providerId || !!primaryPending"
              :title="starLabel(current.providerId)"
              :aria-label="starLabel(current.providerId)"
              @click="starClick(current.providerId)"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" :fill="primaryId === current.providerId ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                <path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z" />
              </svg>
            </button>
          </span>
        </div>
        <div class="fp-row">
          <span class="fp-row-label">套餐</span>
          <span class="fp-row-value">{{ current.planName || '—' }}</span>
        </div>
        <!-- 账号标识：同一家两个账号的套餐数字不一样，标识让人一眼确认读到的是哪个账号 -->
        <div v-if="current.accountLabel" class="fp-row">
          <span class="fp-row-label">{{ t('omp.quotaAccount') }}</span>
          <span class="fp-row-value">{{ current.accountLabel }}</span>
        </div>

        <div class="fp-quota">
          <!-- 查询失败：说清原因，不摆空档位块（空白列表看不出是失败还是没配） -->
          <p v-if="current.error" class="fp-quota-error">
            <span>{{ current.error }}</span>
            <!-- 登录态失效就在错误旁边给出口：智谱 / MiniMax 都适用，
                 不给的话会话一过期用户只能看着报错，没有任何自救渠道 -->
            <button v-if="quotaErrorNeedsLogin" type="button" class="fp-reset-login" @click="quotaLogin">
              {{ t('omp.quotaResetGoLogin') }}
            </button>
          </p>
          <div v-else class="fp-quota-list">
            <div v-for="metric in rows" :key="metric.key" class="fp-block">
              <svg :width="30" :height="30" viewBox="0 0 30 30" style="transform: rotate(-90deg); display: block">
                <circle cx="15" cy="15" r="12" fill="none" stroke="rgba(255,255,255,0.1)" stroke-width="3" />
                <circle
                  cx="15"
                  cy="15"
                  r="12"
                  fill="none"
                  :stroke="ringPercent(metric) == null ? 'transparent' : `var(--${toneOf(metric)})`"
                  stroke-width="3"
                  stroke-linecap="round"
                  :stroke-dasharray="ring(ringPercent(metric)).circumference"
                  :stroke-dashoffset="ring(ringPercent(metric)).offset"
                  style="transition: stroke-dashoffset 0.5s ease, stroke 0.3s ease"
                />
              </svg>
              <div class="fp-block-copy">
                <div class="fp-block-head">
                  <span class="fp-block-label">{{ metricLabel(metric) }}</span>
                  <span v-if="metric.resetsAt" class="fp-block-reset">{{ metric.kind === 'credits' ? '到期' : '重置' }} {{ fmtReset(metric.resetsAt) }}</span>
                </div>
                <span class="fp-block-value" :style="{ color: toneOf(metric) == 'idle' ? undefined : `var(--${toneOf(metric)})` }">
                  {{ metricValueText(metric, displayMode) }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 补充指标：参考性用量档（工具调用次数、中转站周用量等）。
             与主配额分开渲染，让用户一眼看出「这不影响主配额」——
             它们不参与悬浮球、自动切换与托盘 tooltip。 -->
        <div v-if="supplementRows.length" class="fp-quota fp-supplements">
          <p class="fp-supplements-title">{{ t('omp.quotaSupplementsTitle') }}</p>
          <div class="fp-quota-list">
            <div v-for="metric in supplementRows" :key="metric.key" class="fp-block">
              <div class="fp-block-copy">
                <div class="fp-block-head">
                  <span class="fp-block-label">{{ metricLabel(metric) }}</span>
                  <span v-if="metric.resetsAt" class="fp-block-reset">{{ metric.kind === 'credits' ? '到期' : '重置' }} {{ fmtReset(metric.resetsAt) }}</span>
                </div>
                <span class="fp-block-value" :style="{ color: toneOf(metric) == 'idle' ? undefined : `var(--${toneOf(metric)})` }">
                  {{ metricValueText(metric, displayMode) }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 可重置额度：只有智谱 Coding Plan / MiniMax 编程套餐有；取不到就只说明原因，不摆按钮 -->
        <section v-if="showReset" class="fp-reset">
          <!-- 智谱：按时间窗给次数，各窗口各自重置 -->
          <template v-if="resetVendor === 'zhipu' && resetStatus">
            <div v-for="win in resetWindows" :key="win.resetType" class="fp-reset-row">
              <div class="fp-reset-copy">
                <span class="fp-reset-label">{{ win.label }}</span>
                <span class="fp-reset-count">{{ t('omp.quotaResetAvailable', { count: win.available }) }}</span>
                <span v-if="win.expiresAt" class="fp-reset-expire">{{ t('omp.quotaResetExpires', { time: fmtReset(win.expiresAt) }) }}</span>
              </div>
              <button
                type="button"
                class="fp-reset-btn"
                :disabled="!win.unlocked || resetting === win.resetType"
                :title="win.unlocked ? t('omp.quotaResetAction') : resetBlockReason(win)"
                @click="runReset(win.resetType, win.label)"
              >
                {{ resetting === win.resetType ? t('omp.quotaResetRunning') : t('omp.quotaResetAction') }}
              </button>
            </div>
          </template>
          <p v-else-if="resetVendor === 'zhipu' && resetError" class="fp-reset-hint">
            <span>{{ resetError }}</span>
            <button type="button" class="fp-reset-login" @click="goLoginCapture">
              {{ t('omp.quotaResetGoLogin') }}
            </button>
          </p>

          <!-- MiniMax：按券消耗；一张券 = 一次完全重置（所有档位一起清零） -->
          <template v-else-if="resetVendor === 'minimax'">
            <div v-if="minimaxCards.length" class="fp-reset-row">
              <div class="fp-reset-copy">
                <span class="fp-reset-label">{{ t('omp.quotaResetFull') }}</span>
                <span class="fp-reset-count">{{ t('omp.quotaResetAvailable', { count: minimaxCards.length }) }}</span>
                <span class="fp-reset-expire">{{ t('omp.quotaResetSoonest', { time: fmtReset(minimaxCards[0].expiresAt) }) }}</span>
              </div>
              <button
                type="button"
                class="fp-reset-btn"
                :disabled="!minimaxUnlocked || !!resettingCard"
                :title="minimaxUnlocked ? t('omp.quotaResetAction') : minimaxBlockReason()"
                @click="runMinimaxReset(minimaxCards[0])"
              >
                {{ resettingCard ? t('omp.quotaResetRunning') : t('omp.quotaResetAction') }}
              </button>
            </div>
            <p v-else-if="minimaxError" class="fp-reset-hint">
              <span>{{ minimaxError }}</span>
              <button type="button" class="fp-reset-login" @click="goMinimaxLogin">
                {{ t('omp.quotaResetGoLogin') }}
              </button>
            </p>
            <div v-else class="fp-reset-row">
              <div class="fp-reset-copy">
                <span class="fp-reset-label">{{ t('omp.quotaResetFull') }}</span>
                <span class="fp-reset-count">{{ t('omp.quotaResetNoneLeft') }}</span>
              </div>
            </div>
          </template>
        </section>

        <!-- 「积分余额 + 积分自动消耗」开关：仅 MiniMax 套餐站。
             余额与开关同属当前账号档案（面板自己取的那份登录态）。
             两路凭据各自降级：控制台会话（订阅积分/开关）与 MiniMax Code OAuth
             （付费 + 免费积分池）任一缺失都只影响自己那一块，不再整块空白。 -->
        <section v-if="showCredit" class="fp-credit">
          <template v-if="creditError && !credit">
            <div class="fp-credit-head">
              <span class="fp-credit-label">{{ t('omp.creditFallback') }}</span>
              <button type="button" class="fp-credit-login" @click="goMinimaxLogin">
                {{ t('omp.quotaResetGoLogin') }}
              </button>
            </div>
            <p class="fp-credit-error">
              <span>{{ creditError }}</span>
            </p>
          </template>
          <template v-else>
            <!-- 读到哪个账号：登错账号时这是唯一能一眼看出来的地方 -->
            <p v-if="credit?.accountLabel" class="fp-credit-account">
              {{ t('omp.creditAccount', { account: credit.accountLabel }) }}
            </p>

            <!-- 订阅积分（控制台会话）：主列表已有 credits 档时不再重复同一个数字 -->
            <template v-if="credit?.sessionAuthed">
              <template v-if="!creditInMainList">
                <div class="fp-credit-row">
                  <span class="fp-credit-label">{{ t('omp.creditSessionLabel') }}</span>
                  <span class="fp-credit-value" :class="{ 'is-zero': credit.remainingCredits === 0 }">
                    {{ creditRemainingText }}
                  </span>
                  <span class="fp-credit-unit">{{ t('omp.creditUnit') }}</span>
                </div>
                <p class="fp-credit-desc">{{ creditSessionDesc }}</p>
              </template>
            </template>
            <!-- 控制台未登录：订阅积分那一半缺失，就地给登录入口（不再整块消失） -->
            <div v-else-if="credit" class="fp-credit-login-row">
              <span class="fp-credit-hint">{{ t('omp.creditSessionLoginHint') }}</span>
              <button type="button" class="fp-credit-login" @click="goMinimaxLogin">
                {{ t('omp.quotaResetGoLogin') }}
              </button>
            </div>
            <!-- 会话缺失的原因摊开：登录态失效 / 网络失败与「没登录」是两回事，
                 只给「去登录」会让用户以为重新登录就能解决 -->
            <p
              v-if="credit && !credit.sessionAuthed && credit.sessionError"
              class="fp-credit-desc"
            >{{ credit.sessionError }}</p>

            <!-- 账号积分池（MiniMax Code OAuth）：付费 + 免费 -->
            <template v-if="credit?.opCredits">
              <div class="fp-credit-row">
                <span class="fp-credit-label">{{ t('omp.creditPoolLabel') }}</span>
                <span class="fp-credit-value" :class="{ 'is-zero': credit.opCredits.total === 0 }">
                  {{ creditPoolText }}
                </span>
                <span class="fp-credit-unit">{{ t('omp.creditUnit') }}</span>
              </div>
              <p class="fp-credit-desc">{{ creditPoolDesc }}</p>
            </template>
            <!-- 登录了 Code 但服务端没给积分摘要：是账号没有这份数据，不是加载失败 -->
            <p v-else-if="credit?.codeAuthed" class="fp-credit-desc">{{ t('omp.creditPoolEmpty') }}</p>
            <!-- 没登录 Code：免费积分（签到奖励）的凭证属于 MiniMax Code 通道，
                 登录留在设置 → 模型里做，面板只指路不重复开设备码流程 -->
            <p v-else-if="credit" class="fp-credit-desc">{{ t('omp.creditPoolNeedCodeLogin') }}</p>

            <!-- 积分自动消耗开关只属于控制台会话：没有会话就不可操作 -->
            <div v-if="credit?.sessionAuthed" class="fp-credit-toggle">
              <span class="fp-credit-toggle-label">{{ t('omp.creditFallback') }}</span>
              <MyTooltip :content="t('omp.creditFallbackHint')" placement="top">
                <button
                  type="button"
                  class="fp-switch"
                  role="switch"
                  :aria-checked="credit?.fallbackEnabled ? 'true' : 'false'"
                  :aria-label="t('omp.creditFallback')"
                  :disabled="creditUpdating"
                  @click="toggleCreditFallback(!(credit?.fallbackEnabled ?? false))"
                >
                  <span class="fp-switch-dot" />
                </button>
              </MyTooltip>
            </div>
          </template>
        </section>
      </template>

      <p v-else class="fp-empty">{{ emptyHint }}</p>
    </div>
  </div>
</template>
