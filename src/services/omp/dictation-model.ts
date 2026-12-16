/**
 * 本地听写模型：语言映射、配置同步、模型准备与 worker 重启。
 *
 * 为什么桌面端要做这些：
 * - omp 默认的语音模型 `fluid-speech-pro` 只覆盖欧洲语言，说中文得到的是英文乱码；
 * - omp 下载语音模型硬编码 huggingface.co，国内网络/代理下首次启用必然失败；
 * - omp 只在首次启用时按界面语言写一次 `stt.language`，之后切语言不再同步；
 * - 同一常驻 worker 里先加载 sherpa 模型再加载 transformers 引擎会因同名
 *   `onnxruntime.dll` 冲突报 `LoadLibrary failed`，切换模型后必须重启 worker。
 */
import { listenChannel } from '@/api/omp/bridge'
import { logWarn } from '@/services/logger'
import {
  prepareDictationModel,
  readOmpConfig,
  restartDictationWorker,
  saveOmpConfigEntries,
} from '@/api/omp/commands'

/** 桌面端固定的听写模型：q8 量化，中英双语，约 250 MB，CPU 上可常驻 */
export const DICTATION_MODEL_ROLE = 'local/whisper-small'

/** omp 的 `stt.language` 取值：中文用 `zh`，其余统一 `en`（当前只支持这两种界面语言） */
export type DictationLanguage = 'zh' | 'en'

export function dictationLanguageOf(locale: string): DictationLanguage {
  return locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** 模型准备进度（Rust `dictation-model-progress` 事件） */
export interface DictationModelProgress {
  /** download / runtime / verify / ready */
  phase: string
  file: string
  loaded: number
  total: number
  percent: number
}

/**
 * 确保模型与运行时就绪。
 *
 * `onProgress` 只在真的需要下载时被调用；缓存命中时几乎立即返回。
 */
export async function ensureDictationModel(onProgress?: (progress: DictationModelProgress) => void): Promise<void> {
  let off: (() => void) | undefined
  if (onProgress) {
    off = await listenChannel('dictation-model-progress', (payload) => {
      onProgress({
        phase: String(payload.phase ?? ''),
        file: String(payload.file ?? ''),
        loaded: Number(payload.loaded ?? 0),
        total: Number(payload.total ?? 0),
        percent: Number(payload.percent ?? 0),
      })
    }).catch(() => undefined)
  }
  try {
    await prepareDictationModel()
  } finally {
    off?.()
  }
}

/** 结束 omp 常驻语音 worker（模型切换 / 运行时冲突后重启） */
export async function restartDictationSession(): Promise<number> {
  try {
    return await restartDictationWorker()
  } catch (error) {
    logWarn('dictation', '重启语音 worker 失败', {
      message: error instanceof Error ? error.message : String(error),
    })
    return 0
  }
}

/**
 * 把听写配置对齐到桌面端的选择：模型固定 whisper-small，识别语言跟随界面语言。
 *
 * 返回「模型角色是否发生变化」——变了就必须重启 worker，否则它仍握着旧模型的运行时；
 * 以及 `enabled`（stt.enabled 当前是否开启）——未开启时调用方先走确认弹窗再下载模型。
 */
export async function syncDictationConfig(
  language: DictationLanguage,
): Promise<{ modelChanged: boolean; enabled: boolean }> {
  const snapshot = await readOmpConfig()
  const currentRole = snapshot.modelRoles?.dictation ?? ''
  const currentLanguage = snapshot.sttLanguage ?? ''
  const modelChanged = currentRole !== DICTATION_MODEL_ROLE
  const languageChanged = currentLanguage !== language
  if (modelChanged || languageChanged) {
    await saveOmpConfigEntries([
      { key: 'modelRoles.dictation', kind: 'string', value: DICTATION_MODEL_ROLE },
      { key: 'stt.language', kind: 'string', value: language },
    ])
  }
  return { modelChanged, enabled: snapshot.sttEnabled === true }
}

/** 只同步识别语言（设置页切语言时用）：模型不变，无需重启 worker */
export async function syncDictationLanguage(language: DictationLanguage): Promise<void> {
  const snapshot = await readOmpConfig()
  if ((snapshot.sttLanguage ?? '') === language) return
  await saveOmpConfigEntries([{ key: 'stt.language', kind: 'string', value: language }])
}
