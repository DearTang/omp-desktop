/**
 * 本地听写模型的配置同步：模型固定 whisper-small、识别语言跟随界面语言。
 *
 * 钉住三件容易坏的事：
 * 1. 语言映射只认 zh / en（omp 的 `stt.language` 只接受这两个短码）；
 * 2. 配置已经对齐时**不写盘**（每次点语音都重写 config.yml 会丢注释、留一堆备份）；
 * 3. 模型角色变了要报告给调用方——它据此重启常驻 worker（否则旧运行时还在手里）。
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const api = vi.hoisted(() => ({
  readOmpConfig: vi.fn(),
  saveOmpConfigEntries: vi.fn(async () => ({})),
  prepareDictationModel: vi.fn(async () => undefined),
  restartDictationWorker: vi.fn(async () => 0),
}))

vi.mock('@/api/omp/commands', () => ({
  readOmpConfig: api.readOmpConfig,
  saveOmpConfigEntries: api.saveOmpConfigEntries,
  prepareDictationModel: api.prepareDictationModel,
  restartDictationWorker: api.restartDictationWorker,
}))

vi.mock('@/api/omp/bridge', () => ({
  listenChannel: vi.fn(async () => () => undefined),
  isTauriRuntime: () => false,
}))

import {
  DICTATION_MODEL_ROLE,
  dictationLanguageOf,
  ensureDictationModel,
  restartDictationSession,
  syncDictationConfig,
  syncDictationLanguage,
} from '@/services/omp/dictation-model'

beforeEach(() => {
  api.readOmpConfig.mockReset()
  api.saveOmpConfigEntries.mockClear()
  api.prepareDictationModel.mockClear()
  api.restartDictationWorker.mockClear()
})

describe('听写语言映射', () => {
  it('中文界面给 zh，其余给 en', () => {
    expect(dictationLanguageOf('zh-CN')).toBe('zh')
    expect(dictationLanguageOf('zh')).toBe('zh')
    expect(dictationLanguageOf('en')).toBe('en')
    expect(dictationLanguageOf('ja-JP')).toBe('en')
  })
})

describe('听写配置同步', () => {
  it('模型与语言都对时一次也不写盘', async () => {
    api.readOmpConfig.mockResolvedValue({
      modelRoles: { dictation: DICTATION_MODEL_ROLE },
      sttLanguage: 'zh',
    })
    const result = await syncDictationConfig('zh')
    expect(result.modelChanged).toBe(false)
    expect(api.saveOmpConfigEntries).not.toHaveBeenCalled()
  })

  it('默认 sherpa 模型（不支持中文）会被换成 whisper-small 并报告模型变化', async () => {
    api.readOmpConfig.mockResolvedValue({ modelRoles: {}, sttLanguage: 'en' })
    const result = await syncDictationConfig('zh')
    expect(result.modelChanged).toBe(true)
    const calls = (api.saveOmpConfigEntries as Mock).mock.calls
    expect(calls).toHaveLength(1)
    const entries = calls[0]![0] as { key: string; value: string }[]
    expect(entries).toEqual([
      { key: 'modelRoles.dictation', kind: 'string', value: DICTATION_MODEL_ROLE },
      { key: 'stt.language', kind: 'string', value: 'zh' },
    ])
  })

  it('只切语言时只改 stt.language，不重启 worker', async () => {
    api.readOmpConfig.mockResolvedValue({
      modelRoles: { dictation: DICTATION_MODEL_ROLE },
      sttLanguage: 'zh',
    })
    await syncDictationLanguage('en')
    const entries = (api.saveOmpConfigEntries as Mock).mock.calls[0]![0] as { key: string; value: string }[]
    expect(entries).toEqual([{ key: 'stt.language', kind: 'string', value: 'en' }])
  })

  it('语言已经一致时不重复写盘', async () => {
    api.readOmpConfig.mockResolvedValue({
      modelRoles: { dictation: DICTATION_MODEL_ROLE },
      sttLanguage: 'en',
    })
    await syncDictationLanguage('en')
    expect(api.saveOmpConfigEntries).not.toHaveBeenCalled()
  })
})

describe('模型准备与 worker 重启', () => {
  it('准备模型失败时把原因抛给调用方（调用方据此提示并回 idle）', async () => {
    api.prepareDictationModel.mockRejectedValueOnce(new Error('下载 whisper-small 失败（已试 2 个镜像）'))
    await expect(ensureDictationModel()).rejects.toThrow('下载 whisper-small 失败')
  })

  it('重启 worker 失败不打断听写启动（返回 0）', async () => {
    api.restartDictationWorker.mockRejectedValueOnce(new Error('无权限'))
    await expect(restartDictationSession()).resolves.toBe(0)
  })
})
