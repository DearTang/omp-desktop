import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  checkOmpInstall: vi.fn(),
  getOmpInfo: vi.fn(),
  openExternalUrl: vi.fn(),
  updateOmp: vi.fn(),
  fetchLatestOmpVersion: vi.fn(),
}))

vi.mock('@/components/MyUI', () => ({
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/languages', () => ({
  i18n: {
    global: {
      t: (key: string) => key,
    },
  },
}))

vi.mock('@/api/omp/commands', () => ({
  checkOmpInstall: mocks.checkOmpInstall,
  getOmpInfo: mocks.getOmpInfo,
  openExternalUrl: mocks.openExternalUrl,
  updateOmp: mocks.updateOmp,
}))

vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
}))

vi.mock('@/services/omp/omp-version', () => ({
  fetchLatestOmpVersion: mocks.fetchLatestOmpVersion,
  isVersionOutdated: (current: string, latest: string) => current !== latest,
  latestSourceForChannel: (channel: string) => (channel === 'npm' || channel === 'bun' ? 'npm' : 'github'),
}))

function installedStatus() {
  return {
    installed: true,
    version: '18.2.0',
    rawVersion: 'omp 18.2.0',
    path: 'C:\\bin\\omp.exe',
    channel: 'script',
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

describe('omp 健康检测错误态', () => {
  it('IPC 检测异常显示 error 而不是 missing，并标记可重试', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockRejectedValueOnce(new Error('IPC permission denied'))

    await health.check(true)

    expect(health.status.value).toBe('error')
    expect(health.error.value).toBe('IPC permission denied')
    expect(health.retryable.value).toBe(true)
    expect(health.checkedAt.value).toBeGreaterThan(0)
  })

  it('已找到可执行文件但版本检测被拒绝时显示 error', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      installed: false,
      version: '',
      rawVersion: '',
      path: 'C:\\bin\\omp.exe',
      channel: 'script',
      platform: 'windows',
      error: 'Access is denied',
    })

    await health.check(true)

    expect(health.status.value).toBe('error')
    expect(health.error.value).toBe('Access is denied')
    expect(health.retryable.value).toBe(true)
  })

  it('确认可执行文件不存在时才显示 missing，且不标记为可重试错误', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      installed: false,
      version: '',
      rawVersion: '',
      path: '',
      channel: 'unknown',
      platform: 'windows',
      error: 'program not found',
    })

    await health.check(true)

    expect(health.status.value).toBe('missing')
    expect(health.error.value).toBe('')
    expect(health.retryable.value).toBe(false)
  })

  it('已确认安装但远端版本检查失败时保留安装事实并提供可重试错误', async () => {
    const health = await createHealth()
    mocks.fetchLatestOmpVersion.mockRejectedValueOnce(new Error('network unavailable'))

    await health.check(true)

    expect(health.status.value).toBe('error')
    expect(health.installed.value).toBe(true)
    expect(health.error.value).toBe('network unavailable')
    expect(health.retryable.value).toBe(true)
  })

  it('重试成功后清除 error 与 retryable', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockRejectedValueOnce(new Error('bridge unavailable'))
    await health.check(true)
    expect(health.status.value).toBe('error')
    expect(health.retryable.value).toBe(true)

    await health.check(true)

    expect(health.status.value).toBe('latest')
    expect(health.error.value).toBe('')
    expect(health.retryable.value).toBe(false)
  })
})
