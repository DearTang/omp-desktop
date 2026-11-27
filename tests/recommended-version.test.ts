/**
 * 「建议 omp 版本」后台数据的解析与兜底。
 *
 * 这个值来自仓库根目录的 `omp-recommended.json`（公开文件，桌面端经 Rust 出网拉取）。
 * 它决定「你的 omp 太旧了」这条提示的判据，所以**外部数据不可信**是这里的核心前提：
 * 手误写坏 JSON、版本号写成非数字、文件被删——任何一种都不能让面板拿垃圾值去
 * 比版本，也不能让「关于」整个炸掉，一律回落到内置常量。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { OMP_RECOMMENDED_VERSION } from '@/config/ompInstall'
import {
  fetchLiveMcpReloadMinVersion,
  fetchRecommendedOmpVersion,
  isLiveMcpReloadSupported,
  parseRecommendedPayload,
  parseRecommendedVersion,
  resetRecommendedVersionCacheForTests,
} from '@/services/omp/recommended-version'

/** 出网通道替身：测的是解析与兜底，不真连 Gitee */
const httpGetText = vi.fn()
vi.mock('@/services/http-get', () => ({
  httpGetText: (...args: unknown[]) => httpGetText(...args),
}))

/** 桌面运行时替身：预览态不联网是独立用例，这里默认按桌面跑 */
const tauriRuntime = vi.hoisted(() => ({ value: true }))
vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => tauriRuntime.value,
}))

describe('建议版本解析', () => {
  it('取出合法版本号', () => {
    expect(parseRecommendedVersion('{"recommendedOmpVersion":"18.14.0"}')).toBe('18.14.0')
  })

  it('容忍 v 前缀与首尾空白', () => {
    expect(parseRecommendedVersion('{"recommendedOmpVersion":" v18.14.0 "}')).toBe('18.14.0')
  })

  it('非法内容一律当无效（不返回半个版本号）', () => {
    // 手误写成两段、写成空串、写成非字符串、字段缺失、整个文件不是 JSON、不是对象
    expect(parseRecommendedVersion('{"recommendedOmpVersion":"18.14"}')).toBe('')
    expect(parseRecommendedVersion('{"recommendedOmpVersion":"18.14.0-beta.1"}')).toBe('')
    expect(parseRecommendedVersion('{"recommendedOmpVersion":""}')).toBe('')
    expect(parseRecommendedVersion('{"recommendedOmpVersion":123}')).toBe('')
    expect(parseRecommendedVersion('{}')).toBe('')
    expect(parseRecommendedVersion('not json at all')).toBe('')
    expect(parseRecommendedVersion('[]')).toBe('')
    expect(parseRecommendedVersion('')).toBe('')
  })
})

describe('建议版本获取与兜底', () => {
  beforeEach(() => {
    resetRecommendedVersionCacheForTests()
    httpGetText.mockReset()
  })

  it('拉到合法内容时用远端值', async () => {
    httpGetText.mockResolvedValue('{"recommendedOmpVersion":"18.20.1"}')
    await expect(fetchRecommendedOmpVersion(true)).resolves.toBe('18.20.1')
  })

  it('拉取失败时回落到内置常量（离线不报错）', async () => {
    httpGetText.mockRejectedValue(new Error('network down'))
    await expect(fetchRecommendedOmpVersion(true)).resolves.toBe(OMP_RECOMMENDED_VERSION)
  })

  it('内容非法时回落到内置常量（不拿垃圾值去比版本）', async () => {
    httpGetText.mockResolvedValue('{"recommendedOmpVersion":"oops"}')
    await expect(fetchRecommendedOmpVersion(true)).resolves.toBe(OMP_RECOMMENDED_VERSION)
  })

  it('成功结果进缓存，第二次不再打网络', async () => {
    httpGetText.mockResolvedValue('{"recommendedOmpVersion":"18.20.1"}')
    await expect(fetchRecommendedOmpVersion(true)).resolves.toBe('18.20.1')
    await expect(fetchRecommendedOmpVersion()).resolves.toBe('18.20.1')
    expect(httpGetText).toHaveBeenCalledTimes(1)
  })

  it('退避窗口内不打网络：失败不会把重试窗口无限续期', async () => {
    httpGetText.mockRejectedValue(new Error('network down'))
    await expect(fetchRecommendedOmpVersion()).resolves.toBe(OMP_RECOMMENDED_VERSION)
    expect(httpGetText).toHaveBeenCalledTimes(1)

    // 窗口内的第二次调用直接用兜底值，不再打网络
    await expect(fetchRecommendedOmpVersion()).resolves.toBe(OMP_RECOMMENDED_VERSION)
    expect(httpGetText).toHaveBeenCalledTimes(1)
  })

  it('预览模式（浏览器）不联网，直接用内置常量', async () => {
    tauriRuntime.value = false
    try {
      await expect(fetchRecommendedOmpVersion()).resolves.toBe(OMP_RECOMMENDED_VERSION)
      expect(httpGetText).not.toHaveBeenCalled()
    } finally {
      tauriRuntime.value = true
    }
  })
})

describe('能力门槛（会话级 MCP 热重载）', () => {
  beforeEach(() => {
    resetRecommendedVersionCacheForTests()
    httpGetText.mockReset()
  })

  it('两个字段各自独立校验：写坏一个不连累另一个', () => {
    const payload = parseRecommendedPayload(
      '{"recommendedOmpVersion":"19.2.0","liveMcpReloadMinVersion":" v19.4.0 "}',
    )
    expect(payload).toEqual({ recommended: '19.2.0', liveReloadMin: '19.4.0' })
    // 门槛写坏（两段 / 预发布）只丢门槛，建议版本仍然可用
    expect(parseRecommendedPayload('{"recommendedOmpVersion":"19.2.0","liveMcpReloadMinVersion":"19.4"}')).toEqual(
      { recommended: '19.2.0', liveReloadMin: '' },
    )
    expect(parseRecommendedPayload('{"recommendedOmpVersion":"19.2.0"}')).toEqual({
      recommended: '19.2.0',
      liveReloadMin: '',
    })
    expect(parseRecommendedPayload('nope')).toEqual({ recommended: '', liveReloadMin: '' })
  })

  it('门槛缺席 / 当前版本未知一律不支持（失败方向是多一次重启）', () => {
    expect(isLiveMcpReloadSupported('19.5.0', '')).toBe(false)
    expect(isLiveMcpReloadSupported('', '19.4.0')).toBe(false)
    expect(isLiveMcpReloadSupported('19.3.9', '19.4.0')).toBe(false)
    expect(isLiveMcpReloadSupported('19.4.0', '19.4.0')).toBe(true)
    expect(isLiveMcpReloadSupported('19.5.1', '19.4.0')).toBe(true)
  })

  it('门槛与建议版本共用一次拉取', async () => {
    httpGetText.mockResolvedValue(
      '{"recommendedOmpVersion":"19.2.0","liveMcpReloadMinVersion":"19.4.0"}',
    )
    await expect(fetchLiveMcpReloadMinVersion(true)).resolves.toBe('19.4.0')
    await expect(fetchRecommendedOmpVersion()).resolves.toBe('19.2.0')
    expect(httpGetText).toHaveBeenCalledTimes(1)
  })

  it('远端删掉门槛 = 能力下线，不沿用旧缓存', async () => {
    httpGetText.mockResolvedValue(
      '{"recommendedOmpVersion":"19.2.0","liveMcpReloadMinVersion":"19.4.0"}',
    )
    await expect(fetchLiveMcpReloadMinVersion(true)).resolves.toBe('19.4.0')
    httpGetText.mockResolvedValue('{"recommendedOmpVersion":"19.2.0"}')
    await expect(fetchLiveMcpReloadMinVersion(true)).resolves.toBe('')
  })
})
