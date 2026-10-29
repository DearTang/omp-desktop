/**
 * omp 安装 / 修复引导对话框的渲染验证。
 *
 * missing 与 broken 两种形态的正文、按钮、手动命令是用户首次安装时唯一能看懂
 * 的内容，只靠单测状态机证不了「真的渲染出来」。MyDialog teleport 到 body，
 * 断言一律读 document.body。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { ref } from 'vue'
import OmpInstallGuideDialog from '@/components/OmpInstallGuideDialog/index.vue'
import {
  OMP_BUN_UPGRADE_BUN_COMMAND,
  OMP_BUN_UPGRADE_COPY_HINT,
  OMP_BUN_UPGRADE_NPM_COMMAND,
  OMP_OFFICIAL_INSTALL_COMMAND,
  bunUpgradeCommandOf,
} from '@/config/ompInstall'

setupMyUII18n(i18n)

const mocks = vi.hoisted(() => ({
  openExternalUrl: vi.fn(),
}))

vi.mock('@/api/omp/commands', () => ({
  openExternalUrl: mocks.openExternalUrl,
}))

/** 受控的 useOmpHealth 单例替身：只给组件实际消费的字段 */
function mockHealth(overrides: Record<string, unknown> = {}) {
  const state = {
    status: ref('missing'),
    path: ref(''),
    runtimeError: ref(''),
    diagnosis: ref(''),
    bunSource: ref('npm_global'),
    installing: ref(false),
    installError: ref(''),
    installCommand: ref('irm https://omp.sh/install.ps1 | iex'),
    guideVisible: ref(true),
    openGuide: vi.fn(),
    closeGuide: vi.fn(),
    install: vi.fn().mockResolvedValue(null),
    ...overrides,
  }
  return state
}

let healthMock = mockHealth()

vi.mock('@/composables/useOmpHealth', () => ({
  useOmpHealth: () => healthMock,
}))

function mountDialog() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(OmpInstallGuideDialog, {
    props: { modelValue: true },
    global: { plugins: [i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  healthMock = mockHealth()
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('omp 一键安装命令的单一来源', () => {
  it('升 bun 一律走 npm 渠道（不再用 GitHub 直连脚本）', () => {
    // bun.sh 官方脚本从 GitHub releases 拉约 187MB，实测 22KB/s（≈2.4 小时），
    // 用户侧表现就是「点了半天没反应」。所有来源统一走 npm 渠道。
    expect(bunUpgradeCommandOf('npm_global')).toBe(OMP_BUN_UPGRADE_NPM_COMMAND)
    expect(bunUpgradeCommandOf('standalone')).toBe(OMP_BUN_UPGRADE_NPM_COMMAND)
    expect(bunUpgradeCommandOf('unknown')).toBe(OMP_BUN_UPGRADE_NPM_COMMAND)
  })

  it('官方安装命令与 Rust 侧一致（改一处必须改两处）', () => {
    // Rust: omp_env::install_chain 的 irm https://omp.sh/install.ps1 | iex
    expect(OMP_OFFICIAL_INSTALL_COMMAND).toBe('irm https://omp.sh/install.ps1 | iex')
    // Rust: omp_env::BUN_NPM_SPEC + BunUpgradePlan::fetch_argv 的 --prefix 暂存目录
    // 必须是 PowerShell 语法：对话框标注「（PowerShell）」，而它不展开 %VAR%
    expect(OMP_BUN_UPGRADE_NPM_COMMAND).toContain('bun@latest')
    expect(OMP_BUN_UPGRADE_NPM_COMMAND).toContain('$env:TEMP')
    expect(OMP_BUN_UPGRADE_NPM_COMMAND).not.toContain('%TEMP%')
    // 必须显式指定镜像：实测镜像 19.7MB/s、官方源 429KB/s，差 46 倍；
    // 没配 .npmrc 的机器很常见，靠用户配置会让一部分人退回慢几十倍的路
    expect(OMP_BUN_UPGRADE_NPM_COMMAND).toContain('registry.npmmirror.com')
    // 覆盖提示必须指向 npm 产出的真实路径：npm 全局装法只放 shim 与
    // node_modules/bun/bin/bun.exe，prefix 根部没有裸 bun.exe
    expect(OMP_BUN_UPGRADE_COPY_HINT).toContain(
      'node_modules\\bun\\bin\\bun.exe',
    )
  })

  it('没装 npm 时也有下载命令（用 bun 自身，仍只连镜像）', () => {
    // Rust 侧 pick_fetcher 在 npm 不在 PATH 时选 `bun add`；手动命令要给出等价那条。
    // 关键是别让用户在这种情况下退回 GitHub 直连脚本。
    expect(OMP_BUN_UPGRADE_BUN_COMMAND).toContain('bun add bun@latest')
    expect(OMP_BUN_UPGRADE_BUN_COMMAND).not.toContain('bun.sh/install')
    // 两条路必须同一个镜像，否则「有没有 npm」会得到差几十倍的速度
    expect(OMP_BUN_UPGRADE_BUN_COMMAND).toContain('registry.npmmirror.com')
    // 装到同一个暂存目录，后面的覆盖提示才对得上
    expect(OMP_BUN_UPGRADE_BUN_COMMAND).toContain('$env:TEMP\\omp-bun-upgrade')
  })
})

describe('omp 安装 / 修复引导对话框', () => {
  it('missing：标题、一键安装、omp 官方脚本手动命令都在', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('安装 omp CLI')
    expect(text).toContain('本机未找到 omp 命令行工具')
    expect(text).toContain('无需预装 Node')
    expect(text).toContain('irm https://omp.sh/install.ps1 | iex')
    expect(text).toContain('一键安装')
    wrapper.unmount()
  })

  it('broken：修复模式给 Bun 过旧的中文诊断与手动命令', async () => {
    healthMock = mockHealth({
      status: ref('broken'),
      path: ref('C:\\npm\\omp.cmd'),
      runtimeError: ref('Bun runtime must be >= 1.3.14 (found v1.3.13). Please upgrade: bun upgrade'),
      diagnosis: ref('Bun 运行时版本过低：需 ≥1.3.14，当前 1.3.13。omp 经 npm 安装时依赖系统 Bun。'),
    })
    const wrapper = mountDialog()
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('修复 omp CLI')
    // Bun 报错翻译成可读中文（原始英文不再直接怼给用户）
    expect(text).toContain('Bun 运行时版本过低：需 ≥1.3.14，当前 1.3.13')
    expect(text).toContain('C:\\npm\\omp.cmd')
    // repair 的手动命令：npm 装到暂存 → 覆盖目标 bun.exe → 再跑 omp 官方脚本
    expect(text).toContain('npm install -g bun@latest --registry')
    expect(text).toContain('node_modules\\bun\\bin\\bun.exe')
    expect(text).toContain('irm https://omp.sh/install.ps1 | iex')
    expect(text).toContain('一键修复')
    wrapper.unmount()
  })

  it('broken：独立安装的 bun 也走 npm 渠道（慢通道已下线）', async () => {
    healthMock = mockHealth({
      status: ref('broken'),
      path: ref('C:\\Users\\you\\.bun\\bin\\omp'),
      runtimeError: ref('Bun runtime must be >= 1.3.14 (found v1.3.13)'),
      bunSource: ref('standalone'),
      diagnosis: ref('Bun 运行时版本过低：需 ≥1.3.14，当前 1.3.13。omp 经 npm 安装时依赖系统 Bun。'),
    })
    const wrapper = mountDialog()
    await flushPromises()
    const text = document.body.innerText ?? ''
    // 来源不再是分流依据：npm 装到暂存 + 覆盖，对独立安装同样成立
    expect(text).toContain('npm install -g bun@latest --registry')
    expect(text).not.toContain('bun.sh/install.ps1')
    wrapper.unmount()
  })

  it('安装一开始对话框自动收起（进度交给左下角常驻卡）', async () => {
    // 用户实测：点一键安装后点别处，对话框消失就不知道后台还在不在。
    // 契约：installing 变 true 时 emit update:modelValue(false)，
    // 让宿主把引导框收起，进度由左下角常驻卡接管。
    healthMock = mockHealth({
      status: ref('missing'),
      path: ref(''),
      installing: ref(false),
    })
    const wrapper = mountDialog()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    healthMock.installing.value = true
    await flushPromises()
    const emitted = wrapper.emitted('update:modelValue') ?? []
    expect(emitted.at(-1)).toEqual([false])
    wrapper.unmount()
  })

  it('broken：任何 bun 来源都给 npm 渠道两步命令（不再依赖 GitHub 直连脚本）', async () => {
    healthMock = mockHealth({
      status: ref('broken'),
      path: ref('C:\\Users\\you\\.nvmd\\bin\\omp.cmd'),
      runtimeError: ref('Bun runtime must be >= 1.3.14 (found v1.3.13)'),
      bunSource: ref('unknown'),
      diagnosis: ref('Bun 运行时版本过低：需 ≥1.3.14，当前 1.3.13。omp 经 npm 安装时依赖系统 Bun。'),
    })
    const wrapper = mountDialog()
    await flushPromises()
    const text = document.body.innerText ?? ''
    // 慢通道彻底下线：界面不能再给出 187MB 的 GitHub 直连脚本
    expect(text).not.toContain('bun.sh/install.ps1')
    // 第一步：npm 走镜像把新 bun 装到暂存目录
    expect(text).toContain('npm install -g bun@latest --registry')
    // 第二步：覆盖实际生效的那份 bun.exe（npm 不覆盖根部的裸 exe）
    expect(text).toContain('node_modules\\bun\\bin\\bun.exe')
    // 最后才是 omp 官方脚本
    expect(text).toContain('irm https://omp.sh/install.ps1 | iex')
    wrapper.unmount()
  })

  it('预检判定网络不通：展示配代理指引，而不是退出码', async () => {
    // Rust 预检拦下必败的安装（内网阻断外网），返回 errorKind=network；
    // useOmpHealth 已把它收口成 installError，对话框必须优先展示这份指引
    const networkMessage = '网络连接异常：无法连接到安装服务器，请在设置中配置网络代理后重试'
    healthMock = mockHealth({
      installError: ref(networkMessage),
      install: vi.fn().mockResolvedValue({
        ok: false,
        mode: 'install',
        command: '',
        output: '',
        exitCode: null,
        versionBefore: '',
        versionAfter: '',
        error: networkMessage,
        errorKind: 'network',
      }),
    })
    const wrapper = mountDialog()
    await flushPromises()
    for (const button of wrapper.findAll('button')) {
      if (button.text().includes('一键安装')) {
        await button.trigger('click')
        break
      }
    }
    await flushPromises()
    const text = document.body.innerText ?? ''
    expect(text).toContain(networkMessage)
    // 不能把机器可读的分类或退出码怼给用户
    expect(text).not.toContain('errorKind')
    expect(text).not.toContain('退出码')
    wrapper.unmount()
  })
})
