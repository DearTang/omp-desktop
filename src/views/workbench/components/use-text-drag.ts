/**
 * 自绘拖拽：把「文件树节点」或「预览正文的划选」拖进输入框。
 *
 * ## 为什么不用 HTML5 drag-and-drop
 *
 * 主窗在 Rust 侧注册了原生拖放（`getCurrentWebview().onDragDropEvent`），
 * WebView2 在原生拖放模式下**不会**给页面派发 HTML5 的 dragstart / drop 事件
 * —— wry 的 `DragDropController` 直接接管了 OLE 拖放。所以 HTML5 DnD
 * 在这类窗口里只能拖到 window 级 drop，元素级 drop 目标永远收不到。
 * 剩下的可靠通道只有 pointer 事件，本模块据此自绘。
 *
 * ## 语义
 *
 * - `selectionchange` 持续缓存「最后一次有效选区」（文本 + 锚点/焦点行号）：
 *   鼠标按下时浏览器已清掉 Selection，拖拽一开始更读不到，必须提前备好；
 * - `pointerdown` 在可拖元素上记起点与 payload（文件节点给 path，预览正文的
 *   行容器给 path + 行区间 + 选中文本，属性见 FileViewPane 的 rowAttrs）；
 * - 位移超过阈值才进入拖拽态：单击仍然是单击（点文件要打开预览）；
 * - `pointermove` 用 `elementFromPoint` 找落点，命中带 `data-text-drop`
 *   的元素就挂高亮 class（唯一合法落点是会话输入框）；
 * - `pointerup` 派发 `omp:insert-draft` CustomEvent，宿主（ComposerBar）插入文本；
 * - 手势期间拦掉 `dragstart`：有选区的元素上按下拖动，浏览器会自行发起
 *   原生 HTML5 拖拽并随即取消 pointer 事件流，不拦就永远拖不动；
 * - `buttons === 0`（中途松键）/ 非主键 / 触摸滚动 → 直接取消，
 *   不与「拖文件进窗口」的原生语义打架。
 *
 * 拖拽预览是模块级单个 DOM 节点：不建组件、不进 Vue 响应式，
 * 拖拽过程零渲染（这是它唯一的性能要求）。
 */
import { onScopeDispose, ref } from 'vue'
import { buildFileMention, buildSelectionMention, normalizeLineRange } from '@/services/omp/file-reference'
import { highlightLanguageOf } from '@/services/omp/file-highlight'

/** 落点高亮 class（全局类，见 styles/utilities.scss） */
const DROP_TARGET_CLASS = 'is-text-drop-target'
/** 位移阈值：小于它算单击，不进入拖拽 */
const DRAG_THRESHOLD_PX = 6
/** 拖拽预览的 class 与阴影（全局，见 utilities.scss） */
const GHOST_CLASS = 'text-drop-ghost'

/** 插入输入框的事件名。宿主（ComposerBar）监听它，按光标处插入。 */
export const INSERT_DRAFT_EVENT = 'omp:insert-draft'

/** 拖拽载荷：文件节点给 path；划选给 path + 行区间 + 选中文本 */
export interface DraftDropPayload {
  /** 相对工作区的路径（`@` 引用的目标） */
  path: string
  /** 划选起始行（1 起算）；纯文件拖拽为 undefined */
  startLine?: number
  /** 划选结束行（1 起算，含） */
  endLine?: number
  /** 划选原文；为空即整份引用 */
  text?: string
  /** 已是完整提示词（diff 评论），不要再补 @ 路径 */
  rawText?: boolean
}

/**
 * 拖拽载荷 → 插入输入框的文本（会话输入栏与欢迎态新建会话输入区共用）。
 * - rawText：完整提示词原样插入（diff 评论）；
 * - 带行区间与选中原文：`@路径#L起-L止` + fenced 引用块；
 * - 仅路径：`@路径 `（整份引用，omp 自己去读；文件与目录同一语法）。
 */
export function buildDropText(payload: DraftDropPayload): string {
  if (payload.rawText) return payload.path
  if (payload.startLine && payload.endLine) {
    return buildSelectionMention(
      payload.path,
      payload.startLine,
      payload.endLine,
      payload.text ?? '',
      highlightLanguageOf(payload.path),
    )
  }
  return buildFileMention(payload.path)
}

/** 按光标位置把文本插入草稿，返回新草稿与插入后的光标位置（钳制越界光标） */
export function insertDraftText(draft: string, text: string, cursor: number | null): { draft: string; caret: number } {
  const at = Math.min(Math.max(0, cursor ?? draft.length), draft.length)
  return { draft: `${draft.slice(0, at)}${text}${draft.slice(at)}`, caret: at + text.length }
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  payload: DraftDropPayload
  active: boolean
  target: HTMLElement | null
}

const state = ref<DragState | null>(null)

let ghostEl: HTMLElement | null = null

function ensureGhost(): HTMLElement {
  if (ghostEl) return ghostEl
  ghostEl = document.createElement('div')
  ghostEl.className = GHOST_CLASS
  ghostEl.setAttribute('aria-hidden', 'true')
  ghostEl.style.display = 'none'
  document.body.appendChild(ghostEl)
  return ghostEl
}

function ghostText(payload: DraftDropPayload): string {
  if (payload.startLine && payload.endLine) {
    return payload.startLine === payload.endLine
      ? `${payload.path} · L${payload.startLine}`
      : `${payload.path} · L${payload.startLine}-${payload.endLine}`
  }
  return payload.path
}

function showGhost(payload: DraftDropPayload, x: number, y: number): void {
  const ghost = ensureGhost()
  ghost.textContent = ghostText(payload)
  ghost.style.display = 'block'
  ghost.style.left = `${x + 12}px`
  ghost.style.top = `${y + 12}px`
}

function moveGhost(x: number, y: number): void {
  if (!ghostEl) return
  ghostEl.style.left = `${x + 12}px`
  ghostEl.style.top = `${y + 12}px`
}

function hideGhost(): void {
  if (ghostEl) ghostEl.style.display = 'none'
}

function setTarget(next: HTMLElement | null): void {
  if (state.value?.target === next) return
  state.value?.target?.classList.remove(DROP_TARGET_CLASS)
  next?.classList.add(DROP_TARGET_CLASS)
  if (state.value) state.value.target = next
}

function dropTargetAt(x: number, y: number): HTMLElement | null {
  const hit = document.elementFromPoint(x, y)
  if (!hit) return null
  return hit.closest<HTMLElement>('[data-text-drop]')
}

function finishDrag(deliver: boolean): void {
  const current = state.value
  state.value = null
  current?.target?.classList.remove(DROP_TARGET_CLASS)
  hideGhost()
  if (!current?.active) return
  if (deliver && current.target) {
    window.dispatchEvent(
      new CustomEvent<DraftDropPayload>(INSERT_DRAFT_EVENT, { detail: current.payload }),
    )
  }
}

/** 取某个元素上登记的行号区间属性（划选起点用） */
function lineAttr(element: HTMLElement): number | undefined {
  const raw = element.dataset.textDragStart
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * 划选快照：`selectionchange` 时记下「最后一次有效选区」。
 *
 * 为什么不能只在 pointerdown 时读 `window.getSelection()`：鼠标按下后浏览器
 * 会**立刻**清掉选区并准备开始新的选择（实测 Chromium：pointerdown 到达时
 * `selection.toString()` 已为空）。等到 pointermove 再读就永远拿不到原文，
 * 用户「选中若干行 → 按住拖进输入框」会静默退化成只引用按下那一行。
 *
 * 所以选区必须在**按下之前**就被缓存。监听是模块级单例（引用计数），
 * 与拖拽手势的 window 监听同生共死。
 */
let selectionSnapshot: { text: string; anchorLine: number | undefined; focusLine: number | undefined } | null = null

/** 选区端点所在行的行号：向上找登记了 `data-text-drag-start` 的行容器 */
function lineOfNode(node: Node | null): number | undefined {
  if (!node) return undefined
  let el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
  while (el && !el.dataset?.textDragStart) el = el.parentElement
  return el ? lineAttr(el) : undefined
}

function onSelectionChange(): void {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    // 收起态清掉快照：否则「先划选、再点一下正文取消、然后按住某一行」
    // 会把上一次的选区当成本次拖拽的原文。
    selectionSnapshot = null
    return
  }
  const text = selection.toString()
  if (!text) {
    selectionSnapshot = null
    return
  }
  selectionSnapshot = {
    text,
    anchorLine: lineOfNode(selection.anchorNode),
    focusLine: lineOfNode(selection.focusNode),
  }
}


/** 取元素上的划选文本（拖拽时选中态还在，用 dataset 快照更稳） */
function textOf(element: HTMLElement): string {
  return element.dataset.textDragText ?? ''
}

/**
 * 在可拖拽元素上挂 pointerdown。`payload` 由调用方给出（文件路径 /
 * 划选区），本模块只负责手势与落点判定。
 *
 * window 级监听只挂一次（模块级、引用计数）：多个组件（树、预览）同时持拖拽
 * 能力时各挂一份的话，同一个 pointermove 会被处理 N 遍，且卸载顺序不定时
 * 容易漏摘。state 本就是模块级单例，监听跟着单例走才对。
 */
let listeners = 0

function onMove(event: PointerEvent): void {
  const current = state.value
  if (!current || event.pointerId !== current.pointerId) return
  // 松键后浏览器还会补一两个 move（按钮已抬起）：此时必须当取消
  if (event.buttons === 0) {
    finishDrag(false)
    return
  }
  const dx = event.clientX - current.startX
  const dy = event.clientY - current.startY
  if (!current.active) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    current.active = true
    showGhost(current.payload, event.clientX, event.clientY)
  }
  moveGhost(event.clientX, event.clientY)
  setTarget(dropTargetAt(event.clientX, event.clientY))
}

function onUp(event: PointerEvent): void {
  const current = state.value
  if (!current || event.pointerId !== current.pointerId) return
  finishDrag(Boolean(current.target))
}

function onCancel(): void {
  finishDrag(false)
}

/**
 * 拦掉原生 HTML5 拖拽启动。
 *
 * 在**有选区**的元素上按下并拖动，浏览器会自己发起 `dragstart`（把选中
 * 文本/图片当拖拽源），紧接着派发 `pointercancel` —— 自绘拖拽的
 * pointermove / pointerup 就此断流，用户看到的就是「划选了却拖不动」。
 *
 * 这里只在本模块自己发起的手势（state 非空）期间拦：别处的原生拖拽
 * （如 MyDraggableList 排序、桌宠移动）不受影响。
 *
 * 为什么必须在 capture 阶段：dragstart 的目标元素可能 stopPropagation，
 * 而拖拽源（预览正文行）与拖拽发起者是同一棵树，冒泡阶段未必到得了 window。
 */
function onDragStart(event: DragEvent): void {
  if (!state.value) return
  event.preventDefault()
}

export function useTreeDrag() {
  function start(event: PointerEvent, payload: DraftDropPayload): void {
    // 只认主键左键：中键/右键拖拽会与原生菜单和新标签打开打架
    if (event.button !== 0) return
    state.value = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      payload,
      active: false,
      target: null,
    }
  }

  // 指针离开可拖元素后仍要收到 move/up（拖拽是全局手势）
  // selectionchange 跟着同一把计数：快照必须在按下前就备好，而持有拖拽能力
  // 的组件（预览正文）正是唯一需要它的那个，与手势同生共死最省心。
  // dragstart 同理：浏览器一见选区就抢着发起原生拖拽，必须抢在它前面拦掉。
  if (listeners === 0) {
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    window.addEventListener('dragstart', onDragStart, true)
    document.addEventListener('selectionchange', onSelectionChange)
  }
  listeners += 1
  onScopeDispose(() => {
    listeners -= 1
    if (listeners === 0) {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('dragstart', onDragStart, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      selectionSnapshot = null
      onCancel()
    }
  })

  return { start }
}

/**
 * 行容器 → 拖拽载荷的纯规则（抽出是为了可单测：手势本身要 elementFromPoint，
 * 在 node 下不可驱动，但「行号与文本必须一一对应」这条必须守住）。
 *
 * 有划选：选区原文 + **锚点行到焦点行**（顺序不定就交换）。两端都必须取
 * 选区的两端而不是「按下那一行」：pointerdown 落在哪一行只由指针位置决定
 * （常落在选区中间），拿按下行当区间端点会把多行划选压成单行，或反过来
 * 声称一个比原文更长的区间。focusLine 缺失（选区跨出正文、节点未登记行号）
 * 时退化为「锚点行到按下行」，与旧行为一致。
 * 无划选（直接按住某一行）：**只声称按下那一行**——拿起点行的单行原文
 * 配一个跨多行的区间，会产出「L3-L50 却只有一行内容」的引用块，模型照行号
 * 去读会对不上。
 *
 * 给了 lineCount 就过 normalizeLineRange 夹紧到 [1, lineCount]（截断预览里
 * 登记行号可靠、锚点行号不可控）；没给（旧调用/测试）只做交换排序。
 */
export function selectionPayload(
  element: HTMLElement,
  path: string,
  endLine: number,
  selected: string,
  anchorLine?: number,
  lineCount = 0,
  focusLine?: number,
): DraftDropPayload {
  if (selected) {
    const start = anchorLine ?? lineAttr(element) ?? endLine
    const end = focusLine ?? endLine
    const range = lineCount > 0
      ? normalizeLineRange(start, end, lineCount)
      : { start: Math.min(start, end), end: Math.max(start, end) }
    return { path, startLine: range.start, endLine: range.end, text: selected }
  }
  const range = lineCount > 0 ? normalizeLineRange(endLine, endLine, lineCount) : { start: endLine, end: endLine }
  return { path, startLine: range.start, endLine: range.end, text: textOf(element) }
}

/**
 * 划选拖动的辅助：给预览正文的行容器登记起点行，pointerdown 时
 * 取走「最后一次有效选区」。
 *
 * 为什么用 selectionchange 缓存而不是在 pointerdown 时读：鼠标按下后浏览器
 * 会立刻清掉选区（实测 Chromium，见 onSelectionChange 的注释），此刻
 * `window.getSelection().toString()` 已为空。拖拽一旦开始更读不到，
 * 所以「选中若干行 → 按住拖进输入框」必须依赖按下前就备好的快照。
 */
export function useSelectionDrag() {
  const { start } = useTreeDrag()

  /**
   * 行容器的 pointerdown 处理器。
   *
   * @param element 行容器（带 data-text-drag-* 属性）
   * @param path 文件相对路径
   * @param endLine 按下所在行（1 起算）；无划选时即引用行，有划选时仅作兜底端点
   * @param lineCount 文件总行数（夹紧行号区间用）
   */
  function begin(
    element: HTMLElement,
    path: string,
    endLine: number,
    lineCount = 0,
  ): (event: PointerEvent) => void {
    return (event: PointerEvent) => {
      const snapshot = selectionSnapshot
      start(
        event,
        selectionPayload(
          element,
          path,
          endLine,
          snapshot?.text ?? '',
          snapshot?.anchorLine,
          lineCount,
          snapshot?.focusLine,
        ),
      )
    }
  }

  return { begin }
}
