/**
 * 手机端图片附件：压缩 + 转纯 base64。
 *
 * 与桌面端 `composer-extras.ts` 的 `fileToImage` 同一口径（长边 1600px、
 * 非 GIF 转 JPEG 0.85），但**不引任何 Tauri / MyUI 依赖**——手机页跑在普通
 * 浏览器里，拿到的就是 `<input type="file">` 的 File。
 *
 * 为什么必须压：中转的 ws 帧上限 8 MiB，手机原图动辄 3–8 MB，base64 再乘
 * 1.37；不压的话一半的照片会整帧被拒，用户那边只看到「发了没反应」。
 */

export interface MobileImage {
  id: string
  name: string
  mimeType: string
  /** 纯 base64（不含 data: 前缀），发送时直接进 RPC images[].data */
  data: string
  /** 预览用 data URL */
  preview: string
}

/** 图片长边上限（与桌面端一致） */
const MAX_IMAGE_EDGE = 1600
const JPEG_QUALITY = 0.85
/**
 * 单张图压完仍超过这个体积就拒绝。
 * 8 MiB 是整帧上限，一帧里可能还有正文与多条图，留出足够余量。
 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024

let imageSeq = 0

function nextImageId(): string {
  imageSeq += 1
  return `mi-${Date.now()}-${imageSeq}`
}

/** data URL → 纯 base64 */
function stripDataUrl(dataUrl: string): string {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
}

/**
 * File → 可发送图片。
 *
 * 压缩链路不可用（老 WebView、canvas 缺失）时回退原图：宁可发大一点，
 * 也不要让用户在手机上完全用不了附件。
 */
export async function fileToMobileImage(file: File): Promise<MobileImage> {
  const name = file.name || `image-${Date.now()}.png`
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })

  const mimeType = file.type || 'image/png'
  // GIF 不重编码（会丢帧），直接原样传
  if (mimeType === 'image/gif' || typeof document === 'undefined') {
    return { id: nextImageId(), name, mimeType, data: stripDataUrl(rawDataUrl), preview: rawDataUrl }
  }

  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height))
    // 已经足够小：不重编码，保留原始质量
    if (scale >= 1 && rawDataUrl.length < 1_500_000) {
      bitmap.close?.()
      return { id: nextImageId(), name, mimeType, data: stripDataUrl(rawDataUrl), preview: rawDataUrl }
    }

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('canvas 不可用')
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close?.()

    // 有透明通道时保留 PNG，其余转 JPEG 换体积
    const outputMime = mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
    const dataUrl = canvas.toDataURL(outputMime, JPEG_QUALITY)
    const data = stripDataUrl(dataUrl)
    if (data.length > MAX_IMAGE_BYTES) throw new Error('图片过大，请换一张或先裁剪')
    return { id: nextImageId(), name, mimeType: outputMime, data, preview: dataUrl }
  } catch (error) {
    // 「过大」是有意拒绝，不能再回退原图（原图只会更大）
    if (error instanceof Error && error.message.startsWith('图片过大')) throw error
    const data = stripDataUrl(rawDataUrl)
    if (data.length > MAX_IMAGE_BYTES) throw new Error('图片过大，请换一张或先裁剪')
    return { id: nextImageId(), name, mimeType, data, preview: rawDataUrl }
  }
}
