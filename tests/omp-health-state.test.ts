import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OmpInstallStatus } from '@/api/omp/types'

const mocks = vi.hoisted(() => ({
  checkOmpInstall: vi.fn(),
  getOmpInfo: vi.fn(),
  openExternalUrl: vi.fn(),
  updateOmp: vi.fn(),
  installOmp: vi.fn(),
  fetchLatestOmpVersion: vi.fn(),
}))

vi.mock('@/components/MyUI', () => ({
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/languages', () => ({
  i18n: {
    global: {
      // 带参词条渲染成 key{参数}：既能断言走了哪个词条，也能断言参数有没有传对
      t: (key: string, named?: Record<string, unknown>) => {
        const entries = Object.entries(named ?? {})
        if (entries.length === 0) return key
        const args = entries.map(([name, value]) => `${name}:${String(value)}`).join(',')
        return `${key}{${args}}`
      },
    },
  },
}))

vi.mock('@/api/omp/commands', () => ({
  checkOmpInstall: mocks.checkOmpInstall,
  getOmpInfo: mocks.getOmpInfo,
  openExternalUrl: mocks.openExternalUrl,
  updateOmp: mocks.updateOmp,
  installOmp: mocks.installOmp,
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => true,
}))

vi.mock('@/services/omp/omp-version', () => ({
  fetchLatestOmpVersion: mocks.fetchLatestOmpVersion,
  isVersionOutdated: (current: string, latest: string) => current !== latest,
  latestSourceForChannel: (channel: string) => (channel === 'npm' || channel === 'bun' ? 'npm' : 'github'),
}))

function installedStatus(): OmpInstallStatus {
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
    runtimeError: '',
    bunSource: 'npm_global',
    managedBy: '',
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

  it('定位到 omp 但起不来（bun 过旧）显示 broken：可修复，不算检测失败也不算未安装', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      installed: false,
      version: '',
      rawVersion: '',
      path: 'C:\\npm\\omp.cmd',
      channel: 'npm',
      platform: 'windows',
      error: 'Bun runtime must be >= 1.3.14 (found v1.3.13)',
      runtimeError: 'Bun runtime must be >= 1.3.14 (found v1.3.13)',
      bunSource: 'npm_global',
    })

    await health.check(true)

    expect(health.status.value).toBe('broken')
    expect(health.error.value).toBe('')
    expect(health.runtimeError.value).toContain('Bun runtime must be >= 1.3.14')
    // broken 的解法是修复引导：不标记可重试，也不诱导重新安装
    expect(health.retryable.value).toBe(false)
  })

  it('ensureNotified 对 missing 与 broken 都打开安装引导对话框', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      installed: false,
      version: '',
      rawVersion: '',
      path: 'C:\\npm\\omp.cmd',
      channel: 'npm',
      platform: 'windows',
      error: 'Bun runtime must be >= 1.3.14 (found v1.3.13)',
      runtimeError: 'Bun runtime must be >= 1.3.14 (found v1.3.13)',
      bunSource: 'npm_global',
    })
    await health.ensureNotified()
    expect(health.guideVisible.value).toBe(true)
  })

  it('Bun 版本过低时报错被翻成可读诊断（原始英文只留给日志排障）', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      installed: false,
      version: '',
      rawVersion: '',
      path: 'C:\\npm\\omp.cmd',
      channel: 'npm',
      platform: 'windows',
      error: 'Bun runtime must be >= 1.3.14 (found v1.3.13). Please upgrade: bun upgrade',
      runtimeError: 'Bun runtime must be >= 1.3.14 (found v1.3.13). Please upgrade: bun upgrade',
      bunSource: 'npm_global',
    })

    await health.check(true)

    // 诊断走 i18n 词条，且 required/found 两个参数都传对了
    expect(health.diagnosis.value).toBe('omp.installGuideBunLow{required:1.3.14,found:1.3.13}')
    // 原始报错仍保留，供日志与排障使用
    expect(health.runtimeError.value).toContain('Bun runtime must be >= 1.3.14')
  })

  it('无法识别的启动报错原样透出（不编造原因）', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      installed: false,
      version: '',
      rawVersion: '',
      path: 'C:\\bin\\omp.exe',
      channel: 'script',
      platform: 'windows',
      error: 'Access is denied',
      runtimeError: 'Access is denied',
      bunSource: 'unknown',
    })

    await health.check(true)

    expect(health.diagnosis.value).toBe('Access is denied')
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

  it('首次检测在飞时并发的 ensureNotified 共享同一次结果（不停在 checking）', async () => {
    const health = await createHealth()
    // 挂起首次检测，复现启动时序：onMounted 的 ensureNotified 先发起，
    // 自更新链（autoInstallOmpUpdate）随后 await 同一个入口。旧版第二次
    // 调用的 check() 在 checking 期间立即返回，status 停在 'checking'，
    // shouldAutoInstallOmp 永不成立——真有新版本的那次启动静默跳过自更新。
    const gate = Promise.withResolvers<OmpInstallStatus>()
    mocks.checkOmpInstall.mockImplementationOnce(() => gate.promise)

    const first = health.ensureNotified()
    const second = health.ensureNotified()
    gate.resolve(installedStatus())
    await second

    expect(health.status.value).toBe('latest')
    await first
  })
})

describe('omp 一键安装 / 修复', () => {
  it('安装失败时给出原因，不静默返回', async () => {
    const health = await createHealth()
    mocks.installOmp.mockResolvedValueOnce({
      ok: false,
      mode: 'repair',
      command: 'npm install -g bun@latest',
      output: 'npm ERR! network timeout',
      exitCode: 1,
      versionBefore: '',
      versionAfter: '',
      error: 'npm ERR! network timeout（退出码 1）',
    })

    const result = await health.install('repair')

    expect(result?.ok).toBe(false)
    expect(health.installError.value).toContain('network timeout')
    expect(health.installing.value).toBe(false)
  })

  it('并发调用明确拒绝并说明原因（静默返回 null 会让用户以为按钮没反应）', async () => {
    const health = await createHealth()
    // 让第一次安装挂住，第二次必然撞上并发
    const gate = Promise.withResolvers<unknown>()
    mocks.installOmp.mockImplementationOnce(() => gate.promise)

    const first = health.install('install')
    expect(health.installing.value).toBe(true)

    const second = await health.install('install')

    expect(second).toBeNull()
    expect(health.installError.value).toBe('omp.installBusy')
    // 第一次仍在进行，不能被第二次的拒绝提前收尾
    expect(health.installing.value).toBe(true)

    gate.resolve({ ok: true, mode: 'install', command: '', output: '', exitCode: 0, versionBefore: '', versionAfter: '18.2.0', error: '' })
    await first
    expect(health.installing.value).toBe(false)
  })

  it('IPC 抛异常时也给出错误文案（结果为 null 但界面要有话可说）', async () => {
    const health = await createHealth()
    mocks.installOmp.mockRejectedValueOnce(new Error('IPC permission denied'))

    const result = await health.install('install')

    expect(result).toBeNull()
    expect(health.installError.value).toBe('IPC permission denied')
  })

  it('预检判定网络不通：给本地化的配代理指引，不甩退出码', async () => {
    // 用户实测：内网阻断外网时安装连挂两次、每次数分钟。预检拦下后
    // 界面必须给「去设置里配代理」的明确动作，而不是「退出码 1」。
    const health = await createHealth()
    mocks.installOmp.mockResolvedValueOnce({
      ok: false,
      mode: 'install',
      command: '',
      output: '',
      exitCode: null,
      versionBefore: '',
      versionAfter: '',
      error: '网络连接异常：无法连接到安装服务器，请在设置中配置网络代理后重试',
      errorKind: 'network',
    })

    const result = await health.install('install')

    expect(result?.ok).toBe(false)
    expect(health.installError.value).toBe('omp.installNetworkFailed')
    expect(health.installing.value).toBe(false)
  })

  it('没有 errorKind 的普通失败仍走原文/首行兜底（不被网络分支抢走）', async () => {
    const health = await createHealth()
    mocks.installOmp.mockResolvedValueOnce({
      ok: false,
      mode: 'install',
      command: 'irm https://omp.sh/install.ps1 | iex',
      output: 'Bun runtime must be >= 1.4.4 (found v1.3.14)',
      exitCode: 1,
      versionBefore: '',
      versionAfter: '',
      error: '',
    })

    const result = await health.install('install')

    expect(result?.ok).toBe(false)
    expect(health.installError.value).toContain('Bun runtime must be >= 1.4.4')
  })
})

describe('omp 由第三方管理器托管更新', () => {
  it('托管态优先于 outdated：有更新也升不了，不能显示成「有更新」诱导用户点无效按钮', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({
      ...installedStatus(),
      // 本机实测：Tern 把自己装的 omp.exe 放进 PATH 首位，`omp update` 对它
      // 只回一句「由 Tern 更新」就退出 0 —— 桌面端渠道命令必然空转
      version: '19.0.1',
      path: 'C:\\Users\\example\\AppData\\Local\\Tern\\omp\\bin\\omp.exe',
      managedBy: 'Tern',
    })
    mocks.fetchLatestOmpVersion.mockResolvedValueOnce({ latest: '19.1.0', source: 'npm', upstream: '' })

    await health.check(true)

    expect(health.managedBy.value).toBe('Tern')
    expect(health.status.value).toBe('managed')
  })

  it('托管态点更新不跑渠道命令，直接提示去管理器里升', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({ ...installedStatus(), managedBy: 'Tern' })

    await health.check(true)
    mocks.updateOmp.mockClear()

    await health.update()

    // 空跑一次必然失败的命令只会让用户白等几十秒，且仍得不到可行动作
    expect(mocks.updateOmp).not.toHaveBeenCalled()
  })

  it('非托管安装不进入托管态（字段为空串）', async () => {
    const health = await createHealth()
    mocks.checkOmpInstall.mockResolvedValueOnce({ ...installedStatus(), version: '19.0.1' })
    mocks.fetchLatestOmpVersion.mockResolvedValueOnce({ latest: '19.1.0', source: 'npm', upstream: '' })

    await health.check(true)

    expect(health.managedBy.value).toBe('')
    expect(health.status.value).toBe('outdated')
  })
})
