import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * omp CLI 更新的结论必须如实反映「版本有没有真的换掉」。
 *
 * 背景：更新命令退出码 0 但版本纹丝不动时，旧实现一律弹「OMP 已是最新版本，无需更新」。
 * 真实故障（本机 G:\npmRepo 的 npm 全局安装）恰恰是这条路径：渠道识别成 unknown →
 * 跑 `omp update` → exit 0 → 版本不变 → 用户明明落后却收到「无需更新」。
 * 退出码 0 只能说明命令跑完了，说明不了安装被换掉，两件事必须分开报。
 */
const mocks = vi.hoisted(() => ({
  checkOmpInstall: vi.fn(),
  getOmpInfo: vi.fn(),
  openExternalUrl: vi.fn(),
  updateOmp: vi.fn(),
  fetchLatestOmpVersion: vi.fn(),
  toast: vi.fn(),
  confirmDialog: vi.fn(),
}))

vi.mock('@/components/MyUI', () => ({
  confirmDialog: mocks.confirmDialog,
  toast: mocks.toast,
}))

vi.mock('@/languages', () => ({
  i18n: { global: { t: (key: string) => key } },
}))

vi.mock('@/api/omp/commands', () => ({
  checkOmpInstall: mocks.checkOmpInstall,
  getOmpInfo: mocks.getOmpInfo,
  openExternalUrl: mocks.openExternalUrl,
  updateOmp: mocks.updateOmp,
}))

vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => true, canInvokeCommands: () => true }))

vi.mock('@/services/omp/omp-version', () => ({
  fetchLatestOmpVersion: mocks.fetchLatestOmpVersion,
  isVersionOutdated: (current: string, latest: string) => current !== latest,
  latestSourceForChannel: (channel: string) => (channel === 'npm' || channel === 'bun' ? 'npm' : 'github'),
}))

/** 传 0 = 本次 check 仍报旧版本（模拟更新没换掉安装） */
function installedStatus(afterUpdateVersion = '18.2.0', channel = 'script') {
  return {
    installed: true,
    version: afterUpdateVersion,
    rawVersion: `omp ${afterUpdateVersion}`,
    path: 'C:\\bin\\omp.exe',
    channel,
    platform: 'windows',
    arch: 'x86_64',
    npmRegistry: 'https://registry.npmjs.org',
    error: '',
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.checkOmpInstall.mockResolvedValue(installedStatus())
  mocks.getOmpInfo.mockResolvedValue({ configDir: 'C:\\omp-config' })
  mocks.fetchLatestOmpVersion.mockResolvedValue({ latest: '18.2.0', source: 'npm', upstream: '' })
})

async function createHealth() {
  const { useOmpHealth } = await import('@/composables/useOmpHealth')
  return useOmpHealth()
}

/** 最近一次 toast 的类型与词条 */
function lastToast(): { type: string; key: string } {
  const call = mocks.toast.mock.calls.at(-1)
  return { type: call?.[1]?.type ?? '', key: call?.[0] ?? '' }
}

describe('omp CLI 更新结论', () => {
  it('版本真的换掉时按新版本报成功', async () => {
    const health = await createHealth()
    mocks.updateOmp.mockResolvedValue({
      ok: true,
      channel: 'npm',
      command: 'npm install -g @oh-my-pi/pi-coding-agent@latest',
      output: 'added 1 package',
      exitCode: 0,
      versionBefore: '18.2.0',
      versionAfter: '18.3.3',
      error: '',
    })
    mocks.checkOmpInstall.mockResolvedValue(installedStatus('18.3.3'))

    await health.update()

    expect(lastToast()).toEqual({ type: 'success', key: 'omp.updateSuccess' })
    expect(health.current.value).toBe('18.3.3')
  })

  it('命令退出 0 但版本没变时不得报「已是最新版本」', async () => {
    const health = await createHealth()
    mocks.updateOmp.mockResolvedValue({
      ok: true,
      channel: 'unknown',
      command: 'omp update',
      output: 'already up to date',
      exitCode: 0,
      versionBefore: '18.2.0',
      versionAfter: '18.2.0',
      error: '',
    })

    await health.update()

    const toast = lastToast()
    expect(toast.key).toBe('omp.updateNoVersionChange')
    expect(toast.type).toBe('warning')
  })

  it('更新后读不到版本时按检测失败报，不得当成「已是最新版本」', async () => {
    const health = await createHealth()
    mocks.updateOmp.mockResolvedValue({
      ok: true,
      channel: 'script',
      command: 'omp update',
      output: '',
      exitCode: 0,
      versionBefore: '18.2.0',
      versionAfter: '',
      error: '',
    })

    await health.update()

    const toast = lastToast()
    expect(toast.key).toBe('omp.updateVersionUnknown')
    expect(toast.type).toBe('warning')
  })

  it('版本天花板按检测到的渠道取，不固定先 npm 后 GitHub', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValue(installedStatus('18.3.2', 'npm'))

    await health.check(true)

    // 渠道之外还要把 registry / 平台 / 架构带给版本服务：检查与安装必须同源，
    // 天花板要与原生二进制包对齐
    expect(mocks.fetchLatestOmpVersion).toHaveBeenCalledWith('npm', {
      registry: 'https://registry.npmjs.org',
      platform: 'windows',
      arch: 'x86_64',
    })
  })

  it('更新时钉住检查验证过的版本安装，不再用 @latest 漂移', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValue(installedStatus('18.3.2', 'npm'))
    mocks.fetchLatestOmpVersion.mockResolvedValue({ latest: '18.4.6', source: 'npm', upstream: '' })
    mocks.updateOmp.mockResolvedValue({
      ok: true,
      channel: 'npm',
      command: 'npm install -g @oh-my-pi/pi-coding-agent@18.4.6',
      output: 'added 1 package',
      exitCode: 0,
      versionBefore: '18.3.2',
      versionAfter: '18.4.6',
      error: '',
    })
    mocks.checkOmpInstall.mockResolvedValue(installedStatus('18.4.6', 'npm'))

    // channel / latest 由 check() 填充，update() 钉的版本来自这份检查结论
    await health.check(true)
    await health.update()

    expect(mocks.updateOmp).toHaveBeenCalledWith('npm', '18.4.6')
    expect(lastToast()).toEqual({ type: 'success', key: 'omp.updateSuccess' })
  })

  it('上游领先、渠道未发布时说明原因，不让用户反复空点同一按钮', async () => {
    const health = await createHealth()
    // 本机 2026-09-27 实测：GitHub 已发 18.3.4，npm 仍停在 18.3.2。
    mocks.checkOmpInstall.mockResolvedValue(installedStatus('18.3.2', 'npm'))
    mocks.fetchLatestOmpVersion.mockResolvedValue({ latest: '18.3.2', source: 'npm', upstream: '18.3.4' })
    mocks.updateOmp.mockResolvedValue({
      ok: true,
      channel: 'npm',
      command: 'npm install -g @oh-my-pi/pi-coding-agent@latest',
      output: 'up to date',
      exitCode: 0,
      versionBefore: '18.3.2',
      versionAfter: '18.3.2',
      error: '',
    })

    await health.update()

    expect(lastToast()).toEqual({ type: 'warning', key: 'omp.updateChannelBehind' })
    expect(health.upstream.value).toBe('18.3.4')
  })

  it('更新命令失败时报失败并带出原因', async () => {
    const health = await createHealth()
    mocks.updateOmp.mockResolvedValue({
      ok: false,
      channel: 'npm',
      command: 'npm install -g @oh-my-pi/pi-coding-agent@latest',
      output: 'EACCES: permission denied',
      exitCode: 1,
      versionBefore: '18.2.0',
      versionAfter: '18.2.0',
      error: 'EACCES: permission denied（退出码 1）',
    })

    await health.update()

    expect(lastToast()).toEqual({ type: 'error', key: 'omp.updateFailed' })
    expect(health.updateError.value).toBe('EACCES: permission denied（退出码 1）')
  })

  it('更新进行中不重复触发', async () => {
    const health = await createHealth()
    let resolveUpdate: (value: unknown) => void = () => {}
    mocks.updateOmp.mockImplementation(
      () => new Promise((resolve) => { resolveUpdate = resolve }),
    )

    const first = health.update()
    await health.update() // 并发第二次：应被 updating 守卫直接跳过
    expect(mocks.updateOmp).toHaveBeenCalledTimes(1)

    resolveUpdate({
      ok: true, channel: 'script', command: 'omp update', output: '',
      exitCode: 0, versionBefore: '18.2.0', versionAfter: '18.2.0', error: '',
    })
    await first
  })
})
