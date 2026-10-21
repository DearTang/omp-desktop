<script setup lang="ts">
/**
 * 桌宠窗口：渲染 petdex（https://petdex.dev，MIT）的社区像素桌宠。
 *
 * - 宠物来源：`https://petdex.dev/api/manifest`（slug → spritesheetUrl），选中的 slug
 *   记在设置 store（desktopPetSlug，与主窗口同源共享 localStorage）；
 * - 精灵规格是 petdex 固定约定：8 列，v1 每帧 192×208、9 个标准状态行
 *   （idle / running-right / running-left / running / waving / jumping / failed / waiting / review）；
 *   渲染即 CSS transform 逐帧位移；素材多为社区 AI 生成，部分表存在"角色画出画格"
 *   的坏帧（播到该帧桌宠整只消失 = 周期性闪烁），加载后做帧质检并生成跳帧 keyframes；
 * - 状态由主窗口经 `pet://state` 推送：running（任一会话在跑）→ waiting（omp 等
 *   用户确认 UI 请求）→ failed（最近一问失败）→ 一问完成（running→idle）先
 *   waving 2.5 秒再回 idle；另有 `pet://tool`：agent 干活期间每次工具启动闪一个
 *   jumping 小动作（petdex 官方桌面端 hook 服务器的内置版）；
 * - 交互：拖拽移动（mousedown + startDragging，位移 >4px 才算拖）、双击打开主界面、
 *   右键弹出菜单（随机换一只 / 管理宠物 / 隐藏桌宠——隐藏是显式菜单项，不再右键即消失）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useGlobalStore } from '@/stores/modules/global'
import { useWindowVisible } from '@/composables/useWindowVisible'
import { listenChannel } from '@/api/omp/bridge'
import { petOpenMenu, petSet, showMainWindow } from '@/api/omp/commands'
import { fetchPetdexPets } from '@/services/omp/petdex'
import { fetchAndCachePetSheet, listCachedPets, loadCachedPetSheet } from '@/services/omp/pet-cache'
import { analyzeSheetRows, buildKeyframesCSS } from '@/services/omp/pet-frames'
import { notifyPetHidden, notifyPetManageRequest, notifyPetSlugChanged } from '@/services/omp/pet-bridge'

const settings = useOmpSettingsStore()
const globalStore = useGlobalStore()
const { t } = useLocale()

/** petdex 精灵规格（v1/v2 的前 9 行一致） */
const COLS = 8
const FRAME_W = 192
const FRAME_H = 208
const DISPLAY_W = 96
const DISPLAY_H = 104
/** 标准状态行号（0 起） */
const STATE_ROW: Record<string, number> = {
  idle: 0,
  'running-right': 1,
  'running-left': 2,
  running: 3,
  waving: 4,
  jumping: 5,
  failed: 6,
  waiting: 7,
  review: 8,
}
/** 桌宠实际用到的状态 → 行号 + 该状态的播放节奏（秒/循环） */
const PET_STATES: Record<string, { row: number; duration: number }> = {
  idle: { row: 0, duration: 1.1 },
  running: { row: 3, duration: 0.55 },
  waving: { row: 4, duration: 0.7 },
  jumping: { row: 5, duration: 0.6 },
  failed: { row: 6, duration: 0.9 },
  waiting: { row: 7, duration: 1.2 },
}

const pet = ref<{ name: string; sheet: string } | null>(null)
const loadFailed = ref(false)
const state = ref<keyof typeof PET_STATES>('idle')
const unlistens = ref<(() => void)[]>([])
/** 帧质检结果：行号 → 保留帧序号；null = 质检未生效（按全 8 帧兜底步进） */
const framePlan = ref<Record<number, number[]> | null>(null)

/* ---------- 逐帧步进（JS 定时器驱动，替代 CSS 无限动画） ----------
 * CSS 无限动画会让 WebView2 持续按 60fps 出帧（哪怕帧内容没变），透明小窗上
 * 实测常驻 ~6% 单核；改由定时器只在换帧那一刻推进 transform（仍是合成器路径，
 * 不重绘、不闪烁），两帧之间浏览器完全不出帧。节奏与原 CSS 版一致：
 * 循环时长 = duration，每帧间隔 = duration / 8。 */
const windowVisible = useWindowVisible()
/** 用户要求减少动态效果时，JS 逐帧定时器也必须停，而不只是关 CSS。 */
const prefersReducedMotion = ref(false)
let motionQuery: MediaQueryList | null = null
/**
 * 设置页「界面动效」开关（默认开）。与 prefersReducedMotion 并列进同一个闸门：
 * 系统级无障碍偏好与应用内偏好都要能停掉这个定时器，只停 CSS 对它无效。
 * 桌宠本身是用户主动开的精灵，默认让它动；这里只是让总开关真的覆盖到 JS 步进。
 */
const motionEnabled = computed(() => globalStore.motionEnabled)
/** 当前播到保留帧列表的第几格 */
const frameIndex = ref(0)

/** 当前状态要播的帧序号列表（质检跳帧后可能少于 8） */
const activeFrames = computed<number[]>(() => {
  if (!pet.value) return []
  const conf = PET_STATES[state.value]
  return framePlan.value?.[conf?.row ?? 0] ?? [...Array(COLS).keys()]
})

/** 每帧步进间隔（ms）：循环时长 / 总列数，与原 CSS 动画逐帧节奏一致 */
const frameIntervalMs = computed(() => ((PET_STATES[state.value]?.duration ?? 1) * 1000) / COLS)

let stepTimer: ReturnType<typeof setInterval> | null = null

function stopStepping(): void {
  if (stepTimer !== null) {
    clearInterval(stepTimer)
    stepTimer = null
  }
}

function onReducedMotionChange(event: MediaQueryListEvent): void {
  prefersReducedMotion.value = event.matches
}

function startStepping(): void {
  stopStepping()
  if (prefersReducedMotion.value || !motionEnabled.value) return
  if (!pet.value || activeFrames.value.length <= 1) return
  const interval = Math.max(40, frameIntervalMs.value)
  stepTimer = setInterval(() => {
    const total = activeFrames.value.length
    if (total > 1) frameIndex.value = (frameIndex.value + 1) % total
  }, interval)
}

// 状态切换 / 质检结果就绪 / 换宠物 / 窗口隐藏恢复 → 回到首帧并按新节奏步进
watch([state, framePlan, windowVisible, prefersReducedMotion, motionEnabled, () => pet.value?.sheet], () => {
  frameIndex.value = 0
  if (windowVisible.value) startStepping()
  else stopStepping()
}, { immediate: true })

const spriteStyle = computed(() => {
  if (!pet.value) return {}
  const conf = PET_STATES[state.value]
  const frames = activeFrames.value
  const frame = frames[frameIndex.value] ?? 0
  return {
    width: `${COLS * DISPLAY_W}px`,
    height: `${DISPLAY_H}px`,
    backgroundImage: `url("${pet.value.sheet}")`,
    // 精灵整体缩到一半显示（192→96）：不设这项会按原图尺寸渲染、被视口裁掉大半
    backgroundSize: `${COLS * DISPLAY_W}px auto`,
    // 状态行（纵向偏移）随状态切换才变，不会引发逐帧重绘
    backgroundPositionY: `${-(conf?.row ?? 0) * DISPLAY_H}px`,
    // 换帧只推进 transform：位移走合成器不重绘（透明小窗重绘会闪桌面），帧间不出帧
    transform: `translateX(${-(frame * DISPLAY_W)}px)`,
  }
})

/** 播放节奏/状态行由 data-state 驱动（见样式），拖拽/hover 不影响动画 */
function applyState(next: string): void {
  if (!(next in PET_STATES)) return
  state.value = next as keyof typeof PET_STATES
}

/** 一问完成（running → idle）先挥手致意，再回待机 */
let waveTimer: ReturnType<typeof setTimeout> | null = null

function onAgentState(agentState: string): void {
  if (agentState === 'idle' && state.value === 'running') {
    applyState('waving')
    // 句柄要留着：连着两次挥手时旧定时器会把新一轮的 waving 提前切回 idle，
    // 卸载后也仍有回调在跑
    if (waveTimer !== null) clearTimeout(waveTimer)
    waveTimer = setTimeout(() => {
      waveTimer = null
      if (state.value === 'waving') applyState('idle')
    }, 2500)
    return
  }
  applyState(agentState)
}

/* ---------- 工具调用互动：agent 干活期间每次工具启动闪一个 jumping 小动作 ---------- */

let flashTimer: ReturnType<typeof setTimeout> | null = null

function onPetTool(): void {
  // 只在 agent 干活（running/waiting）时反应；待机/失败时保持原状
  if (state.value !== 'running' && state.value !== 'waiting') return
  const backTo = state.value
  applyState('jumping')
  if (flashTimer !== null) clearTimeout(flashTimer)
  flashTimer = setTimeout(() => {
    flashTimer = null
    // 期间若已切到别的状态（如回合结束进了 waving），不再抢回
    if (state.value === 'jumping') applyState(backTo)
  }, 650)
}

/**
 * 按 slug 载入宠物（空 slug = 随机）；设置页切换后会带新 slug 调 `pet://reload` 重入。
 * 加载顺序：① 本地缓存（离线秒开，已缓存宠物不再依赖 petdex 可达）
 * → ② 在线解析清单（网络抖动重试 3 次）→ Rust 侧下载精灵图并写缓存。
 * 两条路径都经 adoptPet 做帧质检（跳过"角色出格"坏帧）。
 */
/** 加载序号：`pet://reload` 连发（快速连续切换宠物）时，慢的旧轮不得
 *  覆盖新轮已展示的宠物、不得回写旧 slug 到共享设置、也不得关掉窗口 */
let loadSeq = 0

async function loadPet(slug = settings.desktopPetSlug): Promise<void> {
  const seq = ++loadSeq
  // ① 缓存优先
  if (slug) {
    const cached = await loadCachedPetSheet(slug)
    if (seq !== loadSeq) return
    if (cached) {
      await adoptPet(settings.desktopPetName || slug, cached)
      return
    }
  }
  // ② 在线解析（重试 3 次：2s/4s/6s）
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const pets = await fetchPetdexPets()
      if (seq !== loadSeq) return
      if (pets.length === 0) throw new Error('清单为空')
      const chosen =
        (slug ? pets.find((item) => item.slug === slug) : undefined) ??
        pets[Math.floor(Math.random() * pets.length)]
      settings.desktopPetSlug = chosen.slug
      settings.desktopPetName = chosen.displayName
      // Rust 侧下载 + 缓存（displayName 随缓存落 meta.json 供本地库显示；
      // 失败回退 CSS 直引 CDN：背景图不受 CORS 限制，只是没法做帧质检）
      const sheet =
        (await fetchAndCachePetSheet(chosen.slug, chosen.spritesheetUrl, chosen.displayName)) ??
        chosen.spritesheetUrl
      if (seq !== loadSeq) return
      await adoptPet(chosen.displayName, sheet)
      // 桌宠自己随机到的选择同步给主窗口设置页（pet://reload 之外的变更路径）
      void notifyPetSlugChanged(chosen.slug, chosen.displayName)
      return
    } catch {
      if (seq !== loadSeq) return
      if (attempt === 3) {
        // 拉不到清单（离线且无缓存）：不留一只"隐身"桌宠占着窗口
        loadFailed.value = true
        void petSet(false)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)))
    }
  }
}

/** 采纳一张精灵图：先注入全帧 keyframes 兜底，再做帧质检替换为跳帧版 */
async function adoptPet(name: string, sheet: string): Promise<void> {
  pet.value = { name, sheet }
  loadFailed.value = false
  const rows = [...new Set(Object.values(PET_STATES).map((item) => item.row))]
  // 渲染即注入全 8 帧 keyframes：质检完成前（约百毫秒）以及质检失败时都有动画可放
  const allFrames = [...Array(COLS).keys()]
  const fallbackPlan = Object.fromEntries(rows.map((row) => [row, allFrames]))
  setKeyframesStyle(buildKeyframesCSS(PET_STATES, fallbackPlan, DISPLAY_W))
  const plan = await analyzeSheetRows(sheet, rows)
  if (pet.value.sheet !== sheet) return // 质检期间已切到别的宠物，结果作废
  framePlan.value = plan
  if (plan) setKeyframesStyle(buildKeyframesCSS(PET_STATES, plan, DISPLAY_W))
}

/** 把动态 keyframes 注入 <style>（切宠物时整体替换） */
function setKeyframesStyle(css: string): void {
  const id = 'pet-kf-style'
  let el = document.getElementById(id) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = id
    document.head.appendChild(el)
  }
  el.textContent = css
}

/* ---------- 窗口交互：拖拽 / 双击 / 右键隐藏（同悬浮球的判定方式） ---------- */

let pressPoint: { x: number; y: number } | null = null
let clickTimer: ReturnType<typeof setTimeout> | null = null

function onMouseDown(event: MouseEvent): void {
  if (event.button !== 0) return
  pressPoint = { x: event.screenX, y: event.screenY }
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
}

async function onMouseMove(event: MouseEvent): Promise<void> {
  if (!pressPoint) return
  const moved = Math.abs(event.screenX - pressPoint.x) + Math.abs(event.screenY - pressPoint.y)
  if (moved <= 4) return
  pressPoint = null
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('mouseup', onMouseUp)
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  void getCurrentWindow().startDragging()
}

function onMouseUp(): void {
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('mouseup', onMouseUp)
  if (!pressPoint) return
  pressPoint = null
  // 原地松开 = 单击：双击窗口期内不打架（260ms 双击判定）
  if (clickTimer !== null) return
  clickTimer = setTimeout(() => {
    clickTimer = null
  }, 260)
}

function onDoubleClick(): void {
  if (clickTimer !== null) {
    clearTimeout(clickTimer)
    clickTimer = null
  }
  void showMainWindow()
}

/* ---------- 右键菜单：窗口已收紧到精灵大小（96×104），HTML 菜单放不下 → 原生菜单 ----------
 * 文案按当前语言传给后端（pet_open_menu）在鼠标处弹出；
 * 选择结果经 pet://menu 事件回来（lib.rs on_menu_event 转发），复用原有三段逻辑。 */

function onContextMenu(event: MouseEvent): void {
  event.preventDefault()
  void petOpenMenu({
    random: t('omp.petMenuRandom'),
    manage: t('omp.petMenuManage'),
    hide: t('omp.petMenuHide'),
  })
}

/** 原生菜单选择结果：random / manage / hide */
async function onMenuAction(action: string): Promise<void> {
  if (action === 'random') {
    await randomSwap()
    return
  }
  if (action === 'manage') {
    await showMainWindow()
    void notifyPetManageRequest()
    return
  }
  if (action === 'hide') {
    settings.desktopPetEnabled = false
    void petSet(false)
    // 主窗口的状态桥跟着停（桌宠窗口自己关掉这条路径，设置页不知道）
    void notifyPetHidden()
  }
}

/** 主操作获得键盘入口（Enter / Space 等同双击） */
function onPetStageKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  onDoubleClick()
}

/** 随机换一只：本地宠物库随机（避开当前）；库空或读取失败回退全量清单随机 */
async function randomSwap(): Promise<void> {
  try {
    const entries = await listCachedPets()
    const pool = entries.filter((entry) => entry.slug !== settings.desktopPetSlug)
    const candidates = pool.length > 0 ? pool : entries
    if (candidates.length > 0) {
      const chosen = candidates[Math.floor(Math.random() * candidates.length)]
      const name = chosen.displayName || settings.desktopPetName || chosen.slug
      const sheet = await loadCachedPetSheet(chosen.slug)
      if (sheet) {
        settings.desktopPetSlug = chosen.slug
        settings.desktopPetName = name
        await adoptPet(name, sheet)
        void notifyPetSlugChanged(chosen.slug, name)
        return
      }
    }
  } catch {
    // 本地库读取失败：落到全量随机
  }
  await loadPet('')
}


onMounted(async () => {
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  prefersReducedMotion.value = motionQuery.matches
  motionQuery.addEventListener('change', onReducedMotionChange)
  unlistens.value.push(
    await listenChannel('pet://state', (payload) => {
      onAgentState(String(payload.state ?? 'idle'))
    }),
    await listenChannel('pet://reload', (payload) => {
      // 设置页切换宠物：带新 slug 重载（清掉可能残留的失败态）
      void loadPet(String(payload.slug ?? ''))
    }),
    await listenChannel('pet://tool', () => onPetTool()),
    await listenChannel('pet://menu', (payload) => {
      void onMenuAction(String(payload ?? ''))
    }),
  )
  void loadPet()
  window.addEventListener('mousedown', onMouseDown)
  window.addEventListener('dblclick', onDoubleClick)
  window.addEventListener('contextmenu', onContextMenu)
  // 跨窗口同步「界面动效」：桌宠是独立 webview，Pinia 只在创建时水合一次，
  // 主窗口切开关不会推到这边（详见 float-ball 的 onStorage 注释）。只挑这一个字段。
  window.addEventListener('storage', onStorageChange)
})

onBeforeUnmount(() => {
  for (const unlisten of unlistens.value) unlisten()
  unlistens.value = []
  if (clickTimer !== null) clearTimeout(clickTimer)
  if (flashTimer !== null) clearTimeout(flashTimer)
  if (waveTimer !== null) clearTimeout(waveTimer)
  motionQuery?.removeEventListener('change', onReducedMotionChange)
  motionQuery = null
  window.removeEventListener('storage', onStorageChange)
  stopStepping()
  window.removeEventListener('mousedown', onMouseDown)
  window.removeEventListener('dblclick', onDoubleClick)
  window.removeEventListener('contextmenu', onContextMenu)
})

/** 主窗口切「界面动效」时同步过来（storage 事件只在**别的**窗口触发，方向正好） */
function onStorageChange(event: StorageEvent): void {
  if (event.key !== 'myui-global' || !event.newValue) return
  try {
    const next = JSON.parse(event.newValue) as { motionEnabled?: unknown }
    if (typeof next.motionEnabled === 'boolean') globalStore.motionEnabled = next.motionEnabled
  } catch {
    // 坏帧不处理：下次变更会带完整值过来
  }
}
</script>

<template>
  <div
    class="pet-stage"
    role="button"
    tabindex="0"
    :aria-label="pet ? `${t('omp.desktopPetLabel')}: ${pet.name}` : t('omp.desktopPetLabel')"
    :title="pet ? `${pet.name}（petdex）` : ''"
    @keydown.self="onPetStageKeydown"
  >
    <div v-if="pet" class="pet-sprite">
      <div class="pet-frames" :style="spriteStyle" />
    </div>
  </div>
</template>

<style scoped lang="scss">
.pet-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -4px;
  }
}

/*
 * 精灵图逐帧动画：外层 96×104 视口裁剪，内层整张精灵图（8 帧宽）做 transform 位移。
 * 位移由脚本逐帧推进（见上「逐帧步进」）：走合成器不重绘——透明小窗上一旦逐帧
 * 重绘，WebView2 的重绘间隙就会露出桌面（闪烁）；帧与帧之间不出帧，空闲开销归零。
 */
.pet-sprite {
  width: 96px;
  height: 104px;
  overflow: hidden;
  user-select: none;
}

.pet-frames {
  background-repeat: no-repeat;
  will-change: transform;
}
</style>
