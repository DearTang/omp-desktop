/**
 * 输入栏共用能力：附件与图片管理、提示词优化（转圈 + 恢复原文）、消息拼装。
 * 欢迎态首条消息与会话态 ComposerBar 共用，保证两端行为一致。
 *
 * 图片：走 RPC 的原生多模态字段（prompt/steer/follow_up 的 `images`），
 * 粘贴或选择后先压到长边 1600px 再转 base64，避免 IPC 与 token 双重浪费。
 */
import { ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { toast } from '@/components/MyUI'
import { clipboardFilePaths, pickFiles, readImageFile } from '@/api/omp/commands'
import type { OmpImageContent } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { QueuedImage } from '@/stores/modules/omp-queue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { optimizePrompt } from '@/services/omp/prompt-optimizer'
import {
  CHAT_MODE_META,
  modeDirectiveKeysFor,
  normalizeChatMode,
  pendingModeDirectiveKeys,
  type ModeDirectiveState,
  type OmpChatMode,
} from '@/config/ompPrompts'

export interface ComposerAttachment {
  name: string
  path: string
}

export interface ComposerImage {
  id: string
  name: string
  mimeType: string
  /** 纯 base64（不含 data: 前缀），发送时直接进 RPC images[].data */
  data: string
  /** 预览用 data URL */
  preview: string
  /**
   * 来源路径（仅拖入/选文件这条路径有；粘贴进来的图为 undefined）。
   * 用于按路径去重：同一张图拖两次、或一次拖入里重复列出时只留一份。
   */
  sourcePath?: string
}

/** 图片长边上限：超过则等比缩放，控制 base64 体积 */
const MAX_IMAGE_EDGE = 1600
/** GIF 之外一律转 JPEG/Png 输出质量 */
const JPEG_QUALITY = 0.9

/**
 * 图片扩展名白名单 —— 与 Rust `image_files::mime_of` 保持同一份清单。
 *
 * 拖入的文件只有路径、没有 MIME（HTML5 `File.type` 那条路才有），只能按扩展名判。
 * 两端必须一致：前端说是图片、Rust 拒了，用户会看到「附件挂上了但图没进去」的错配现象。
 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])

/** 路径看起来是不是图片（只看扩展名） */
export function isImagePath(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return false
  return IMAGE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase())
}

let imageSeq = 0

function baseName(path: string): string {
  const normalized = path.replace(/[\\/]+/g, '/')
  const parts = normalized.split('/')
  return parts[parts.length - 1] || path
}

/** 图片 id 生成（输入栏与队列编辑对话框共用一套，保证同一会话内不撞 id） */
export function nextImageId(): string {
  imageSeq += 1
  return `img-${Date.now()}-${imageSeq}`
}

/** data URL → 纯 base64 */
function stripDataUrl(dataUrl: string): string {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
}

/** 压缩并转 base64；环境不支持 canvas/createImageBitmap 时回退为原图 */
async function fileToImage(file: File): Promise<ComposerImage> {
  const fallbackName = file.name || `pasted-${Date.now()}.png`
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })

  const mimeType = file.type || 'image/png'
  // GIF 动图不重编码（会丢帧），直接原样传
  if (mimeType === 'image/gif' || typeof document === 'undefined') {
    return { id: nextImageId(), name: fallbackName, mimeType, data: stripDataUrl(rawDataUrl), preview: rawDataUrl }
  }

  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height))
    // 已经足够小：不重编码，保留原始质量
    if (scale >= 1 && rawDataUrl.length < 1_500_000) {
      bitmap.close?.()
      return { id: nextImageId(), name: fallbackName, mimeType, data: stripDataUrl(rawDataUrl), preview: rawDataUrl }
    }

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('canvas 不可用')
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close?.()

    // 有透明通道时保留 PNG，其余转 JPEG 换取更小体积
    const outputMime = mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
    const dataUrl = canvas.toDataURL(outputMime, JPEG_QUALITY)
    return { id: nextImageId(), name: fallbackName, mimeType: outputMime, data: stripDataUrl(dataUrl), preview: dataUrl }
  } catch {
    // 压缩链路不可用（老 WebView / 测试环境）：直接用原图
    return { id: nextImageId(), name: fallbackName, mimeType, data: stripDataUrl(rawDataUrl), preview: rawDataUrl }
  }
}

/**
 * 会话输入状态快照：切走会话时存、切回来时取，未发送的草稿/附件/图片互不串会话。
 * 组件切到欢迎态会整体卸载，所以快照放模块级（跨挂载存活）。
 * Map 里只放「不在前台」的会话状态：取走（take）即删除，前台状态始终活在组件里。
 */
export interface ComposerStateSnapshot {
  draft: string
  attachments: ComposerAttachment[]
  /** 只留最小字段：preview 可由 mimeType+data 重建（与 fileToImage 同构），
   * 原样存的话同一份 base64 在驻留内存里翻倍（上限 20 个会话） */
  images: Array<Pick<ComposerImage, 'id' | 'name' | 'mimeType' | 'data' | 'sourcePath'>>
  originalPrompt: string
}

/** 上限兜底：图片 base64 不小，超限淘汰最久离开的会话（正常开几个会话远远用不满） */
const MAX_COMPOSER_SNAPSHOTS = 20

const composerSnapshots = new Map<string, ComposerStateSnapshot>()

/**
 * 快照键只用 tabId：tabId 是会话进程的唯一标识，生成后不变；
 * taskId 会中途迁移（新建会话的 new-<ts> 在 omp 文件 id 就位后改键，adoptSessionFileId），
 * key 里带上 taskId 会在迁移瞬间触发换键恢复，把启动期间输入的草稿清掉。
 */
export function composerStateKey(tabId?: string): string {
  return tabId ?? ''
}

/** 保存一个会话的输入状态（切走时调用）；同键覆盖，超限按离开顺序淘汰 */
export function saveComposerState(key: string, snapshot: ComposerStateSnapshot): void {
  if (!key) return
  composerSnapshots.delete(key)
  composerSnapshots.set(key, snapshot)
  if (composerSnapshots.size > MAX_COMPOSER_SNAPSHOTS) {
    const oldest = composerSnapshots.keys().next().value
    if (oldest !== undefined) composerSnapshots.delete(oldest)
  }
}

/** 取走一个会话的输入状态（切进来时调用；没有快照返回 null，由调用方清空到空白输入） */
export function takeComposerState(key: string): ComposerStateSnapshot | null {
  const snapshot = composerSnapshots.get(key) ?? null
  composerSnapshots.delete(key)
  return snapshot
}

/** 丢弃一个会话的输入状态（会话关闭时清理，防已关会话的草稿残留） */
export function discardComposerState(key: string): void {
  composerSnapshots.delete(key)
}

/**
 * 发送成功后，把「本次已提交」的草稿/附件从该会话快照里摘掉。
 *
 * 成功清理发生在 await 之后：这段窗口里用户切走，输入栏已经绑到别的会话（或已卸载），
 * 改当前 draft/extras 擦不到旧会话留在快照里的那一份，切回来就被原样铺回输入框
 * （看起来没发出去，再按一次回车就是重发）。draft 与提交文本不一致说明用户在等待
 * 期间又写了新内容——保留新稿，只摘已提交的附件/图片。
 */
export function clearSubmittedComposerState(
  key: string,
  submitted: { draft: string; attachmentPaths: string[]; imageIds: string[] },
): void {
  const snapshot = composerSnapshots.get(key)
  if (!snapshot) return
  if (snapshot.draft === submitted.draft) {
    snapshot.draft = ''
    snapshot.originalPrompt = ''
  }
  snapshot.attachments = snapshot.attachments.filter((item) => !submitted.attachmentPaths.includes(item.path))
  snapshot.images = snapshot.images.filter((image) => !submitted.imageIds.includes(image.id))
}

export function useComposerExtras() {
  const { t } = useLocale()
  const settings = useOmpSettingsStore()
  const projects = useOmpProjectsStore()

  const attachments = ref<ComposerAttachment[]>([])
  const images = ref<ComposerImage[]>([])
  /** 优化进行中：发送必须被禁用，避免把未改写完成的内容发进对话 */
  const optimizing = ref(false)
  /** 非空 = 当前草稿是优化后的版本，可一键回退 */
  const originalPrompt = ref('')

  async function attach(): Promise<void> {
    const picked = await pickFiles(t('omp.attachFiles'))
    // 与拖入同一套分流：从对话框选的图片同样应该走多模态，而不是变成一行路径文本
    const { images: addedImages, files: addedFiles } = await addDroppedPathsSplit(picked)
    if (addedImages > 0) toast(t('omp.imageAttached', { n: addedImages }), { type: 'success' })
    if (addedFiles > 0) toast(t('omp.attachmentsAdded', { n: addedFiles }), { type: 'success' })
  }

  function removeAttachment(index: number): void {
    attachments.value.splice(index, 1)
  }

  /** 批量加入拖拽进来的文件路径（按路径去重），返回实际新增数量 */
  function addAttachmentPaths(paths: string[]): number {
    let added = 0
    for (const path of paths) {
      const trimmed = path.trim()
      if (!trimmed || attachments.value.some((item) => item.path === trimmed)) continue
      attachments.value.push({ name: baseName(trimmed), path: trimmed })
      added += 1
    }
    return added
  }

  /** 加入一张图片（粘贴 / 选择共用），返回是否成功 */
  async function addImage(file: File): Promise<boolean> {
    if (!file.type.startsWith('image/')) return false
    try {
      images.value.push(await fileToImage(file))
      return true
    } catch (error) {
      toast(error instanceof Error ? error.message : t('omp.imagePasteFailed'), { type: 'error' })
      return false
    }
  }

  function removeImage(index: number): void {
    images.value.splice(index, 1)
  }

  /** 把多选文件里的图片都收进来（非图片文件忽略） */
  async function addImageFiles(files: FileList | File[] | null | undefined): Promise<number> {
    if (!files) return 0
    let added = 0
    for (const file of Array.from(files)) {
      if (await addImage(file)) added += 1
    }
    return added
  }

  /**
   * 按**路径**加入图片（Tauri 拖入专用），返回是否成功。
   *
   * Tauri 的文件拖入被 `onDragDropEvent` 接管，HTML5 drop 不触发，前端拿不到 `File`，
   * 只有路径 —— 只能让 Rust 读成 base64。此处不重复做压缩（Rust 侧读的就是原图），
   * 与粘贴那条路的差别仅此一处，但两者落进的是同一个 `images` 数组。
   */
  async function addImagePath(path: string): Promise<boolean> {
    if (!isImagePath(path)) return false
    // 按路径去重：与附件通道同一口径（addAttachmentPaths 也按 path 去重），
    // 否则同一张图拖两次会在输入栏里挂两个缩略图、并给模型发两份同样的 base64
    if (images.value.some((image) => image.sourcePath === path)) return false
    try {
      const { data, mimeType } = await readImageFile(path)
      images.value.push({
        id: nextImageId(),
        name: baseName(path),
        mimeType,
        data,
        preview: `data:${mimeType};base64,${data}`,
        sourcePath: path,
      })
      return true
    } catch (error) {
      toast(error instanceof Error ? error.message : t('omp.imagePasteFailed'), { type: 'error' })
      return false
    }
  }

  /**
   * 把拖入路径分流：图片进图片通道，其余进附件通道。
   *
   * 此前拖入的图片一律进附件 —— 模型收到的是一行文件路径文本，必须自己再去读文件，
   * 于是「模型配了图像识别」却始终没有图像进对话。
   *
   * 返回 `{ images, files }` 两个实际新增的数量，由调用方决定怎么提示
   * （提示只在一处出，避免图片与附件各弹一次）。
   */
  async function addDroppedPathsSplit(paths: string[]): Promise<{ images: number; files: number }> {
    const imagePaths: string[] = []
    const filePaths: string[] = []
    for (const raw of paths) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      if (isImagePath(trimmed)) imagePaths.push(trimmed)
      else filePaths.push(trimmed)
    }
    let images = 0
    for (const path of imagePaths) {
      if (await addImagePath(path)) images += 1
    }
    return { images, files: addAttachmentPaths(filePaths) }
  }

  /**
   * 处理粘贴事件：剪贴板里有文件时收进附件/图片列表并吞掉事件（避免插入文件路径文本）。
   * 返回 true 表示至少收进了内容。
   *
   * 带文本一律不接管（Word/Excel/浏览器复制会图文并存，劫持成附件就不是用户要的粘贴）。
   * 图片走 HTML5 `File`（压缩链路不变）；非图片文件拿不到路径 —— WebView2 的
   * `File.path` 恒为 null，真路径只在系统剪贴板的 `CF_HDROP` 里，问 Rust 要。
   */
  async function handlePaste(event: ClipboardEvent): Promise<boolean> {
    const data = event.clipboardData
    if (!data) return false
    const items = Array.from(data.items ?? [])
    // 带文本一律不接管（Word/Excel/浏览器复制会图文并存，劫持成附件就不是用户要的粘贴）
    if (data.getData('text/plain')) return false
    if (!items.some((item) => item.kind === 'file')) return false

    // 必须在第一个 await 之前：paste 的默认行为在处理器同步返回后就执行了
    event.preventDefault()

    // 图片仍走 HTML5 File（压缩链路不变）；只有非图片文件需要系统路径 ——
    // WebView2 的 File.path 恒为 null，真路径只在剪贴板的 CF_HDROP 里
    const files = items
      .filter((item) => item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    const imageCount = await addImageFiles(files)
    const fileCount = addAttachmentPaths((await clipboardFilePaths()).filter((path) => !isImagePath(path)))

    if (imageCount > 0) toast(t('omp.imageAttached', { n: imageCount }), { type: 'success' })
    if (fileCount > 0) toast(t('omp.attachmentsAdded', { n: fileCount }), { type: 'success' })
    return imageCount > 0 || fileCount > 0
  }

  /**
   * 下发给 omp 的图片（无图片时返回空数组，调用方据此省略字段）。
   * 只取线格式的三个字段：id/name/preview 是界面用的，带过去会污染 RPC 载荷。
   */
  function buildImages(): OmpImageContent[] {
    return images.value.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))
  }

  /** 入队用：保留 id/name/preview，队列项与编辑对话框要靠它们认人与展示 */
  function buildQueuedImages(): QueuedImage[] {
    return images.value.map((image) => ({ id: image.id, name: image.name, mimeType: image.mimeType, data: image.data, preview: image.preview }))
  }

  /** 队列项副标题：附件与图片的数量摘要 */
  function attachmentSummary(): string {
    const parts: string[] = []
    if (attachments.value.length) parts.push(t('omp.queueFiles', { n: attachments.value.length }))
    if (images.value.length) parts.push(t('omp.queueImages', { n: images.value.length }))
    return parts.join(' · ')
  }

  /**
   * 当前附件路径清单。
   * 队列项要自己存一份：入队后 resetAfterSend 会清空这里的附件，
   * 行内编辑若再从「此刻的输入框」重建正文，附件清单就会被悄悄抹掉。
   */
  function attachmentPaths(): string[] {
    return attachments.value.map((item) => item.path)
  }

  /**
   * 优化当前草稿；成功返回优化后的文本（原文已存入 originalPrompt），失败返回 null。
   * options.isStale：写入原文前的时效校验（调用方传「会话已切换」谓词）——
   * 优化在途切走时，originalPrompt 必须留在旧会话，绝不能写进已换人的输入状态
   * （那个位置可能刚从快照恢复出新会话自己的回退原文，覆盖即丢数据）。
   */
  async function optimizeDraft(
    current: string,
    options: { isStale?: () => boolean } = {},
  ): Promise<string | null> {
    const text = current.trim()
    if (!text || optimizing.value) return null
    // 斜杠命令靠首个 token 识别，改写成散文后语义全失（omp 不再当命令执行）：
    // 拦在这里而不是只禁用按钮——会话态的按钮状态跟着草稿走，漏一条路径就会写出废命令
    if (text.startsWith('/')) {
      toast(t('omp.optimizeSlashUnsupported'), { type: 'info' })
      return null
    }
    optimizing.value = true
    try {
      const optimized = await optimizePrompt(text, {
        cwd: settings.activeWorkspace,
        model: settings.resolvedModel,
        // 优化场景跟随项目类型（项目右键设置），未设置时默认开发
        projectType: projects.projectTypeOf(settings.activeWorkspace),
      })
      if (options.isStale?.()) return null
      originalPrompt.value = text
      return optimized
    } catch (error) {
      toast(error instanceof Error ? error.message : t('omp.optimizeFailed'), { type: 'error' })
      return null
    } finally {
      optimizing.value = false
    }
  }

  /** 回退到优化前的原文 */
  function restoreOriginal(): string {
    const original = originalPrompt.value
    originalPrompt.value = ''
    return original
  }

  /**
   * 待提交的模式指令记账：buildMessage 生成，发送成功后由调用方执行（takeModeDirectiveCommit 取走）。
   * 延后提交的原因：拼装阶段直接写会话，prompt 失败后指令没进 omp 上下文但签名已更新，
   * 后续消息走「签名一致」分支不再补发——会话模式静默失效。失败被丢弃即可，下次发送重拼指令。
   */
  let pendingModeCommit: (() => void) | null = null

  /**
   * 拼装实际发送的消息：模式指令 + 正文 + 附件清单（图片走 images 字段，不拼进正文）。
   *
   * 指令由「档位指令 + 智能计划附录」组成，只随「签名（档位+智能开关）变化后的
   * 首条消息」整组下发一次（会话侧记账 modeSignature）：每条都拼的话，omp 回显后
   * 用户气泡整段是指令，模型每轮也先答一段模式确认。智能附录会把当前档位名写进
   * 指令（“确认后按「自动编辑」执行”），所以档位切换时附录一并重发。
   *
   * 记账不在这里写会话：见 takeModeDirectiveCommit，发送成功后才提交。
   *
   * `forceModeDirective` / `planApproval` 都绕开签名判定，把当前档位的指令整组
   * 重发一次。前者用于「刚切过档位、需要让新指令当场生效」（计划批准后恢复原
   * 档位）；后者额外约束**不能**拼 plan 档指令（那条写着「在此之前不要创建、
   * 修改或删除任何文件」，与执行意图直接矛盾），调用方需先把 session.chatMode
   * 改回恢复档位。
   */
  function buildMessage(
    text: string,
    session?: { backend?: 'omp' | 'hermes'; remoteHostId?: string; chatMode: OmpChatMode | null; modeSignature: string | null; modeDirectiveSent: boolean },
    options: { attachments?: string[]; forceModeDirective?: boolean; planApproval?: boolean } = {},
  ): string {
    pendingModeCommit = null
    if (session?.remoteHostId) return text
    // 斜杠命令由 omp 解析首个 token，必须原样下发：加了模式前缀就不再是命令。
    // 也不生成模式记账——命令不是正文，模式尚未告知 omp，下一条真实消息仍需带指令
    if (text.trimStart().startsWith('/')) return text
    const parts: string[] = []
    // 会话有自己的模式（会话内下拉可切，不回写全局默认）；null 时回落全局默认
    const mode = normalizeChatMode(session?.chatMode ?? settings.chatMode)
    // 计划模式本来就强制先出计划，不叠加智能附录
    const smart = settings.smartPlanEnabled && mode !== 'plan'
    const state: ModeDirectiveState | null = session
      ? { signature: session.modeSignature, sent: session.modeDirectiveSent }
      : null
    // planApproval 额外把 plan 档指令剔掉：那是批准执行的回合，带上「不要创建、
    // 修改或删除任何文件」等于让模型拒绝执行用户刚批准的事。
    // 远端 omp 的审批与 Hermes 的模式均由服务器管理，不接收本机四档指令。
    const keys = session?.backend === 'hermes' ? [] : modeDirectiveKeysFor(mode, smart).filter((key) =>
      options.planApproval ? key !== 'omp.modePlanDirective' : true,
    )
    const pending =
      options.planApproval || options.forceModeDirective
        ? { keys, signature: `${mode}|${smart}`, sent: true }
        : pendingModeDirectiveKeys(mode, smart, state)
    for (const key of pending.keys) {
      parts.push(key === 'omp.smartPlanDirective' ? t(key, { mode: t(CHAT_MODE_META[mode].labelKey) }) : t(key))
    }
    if (session) {
      const signature = pending.signature
      const sent = pending.sent
      pendingModeCommit = () => {
        session.modeSignature = signature
        session.modeDirectiveSent = sent
      }
    }
    parts.push(text)
    // 附件清单默认取输入框此刻的状态；重建已入队消息的正文时由调用方传入它自己那份，
    // 否则入队后 resetAfterSend 清空的附件会被悄悄抹掉
    const files = options.attachments ?? attachmentPaths()
    if (files.length) {
      parts.push(`${t('omp.attachLabel')}\n${files.map((path) => `- ${path}`).join('\n')}`)
    }
    return parts.join('\n\n')
  }

  /** 发送成功后的复位 */
  function resetAfterSend(): void {
    attachments.value = []
    images.value = []
    originalPrompt.value = ''
  }

  /**
   * 取走 buildMessage 生成的待提交记账（没有则返回 null）。
   * 调用方在 prompt 成功后执行返回的闭包提交记账；失败路径直接丢弃（不执行），
   * 消息重发时会按未提交的旧签名重新拼出指令。
   */
  function takeModeDirectiveCommit(): (() => void) | null {
    const commit = pendingModeCommit
    pendingModeCommit = null
    return commit
  }

  return {
    attachments,
    images,
    optimizing,
    originalPrompt,
    attach,
    removeAttachment,
    addAttachmentPaths,
    addImage,
    addImageFiles,
    addImagePath,
    addDroppedPathsSplit,
    removeImage,
    handlePaste,
    buildImages,
    buildQueuedImages,
    attachmentSummary,
    attachmentPaths,
    optimizeDraft,
    restoreOriginal,
    buildMessage,
    takeModeDirectiveCommit,
    resetAfterSend,
  }
}
