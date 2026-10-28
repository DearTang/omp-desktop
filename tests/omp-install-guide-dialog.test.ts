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
  OMP_BUN_UPGRADE_NPM_COMMAND,
  OMP_BUN_UPGRADE_SCRIPT_COMMAND,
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
  it('升 bun 的命令按 bun 来源分流（必须与 Rust 侧 install_chain 逐字一致）', () => {
    // npm 全局安装的 bun 只能靠 npm 升；独立/来源不明的走官方脚本
    expect(bunUpgradeCommandOf('npm_global')).toBe(OMP_BUN_UPGRADE_NPM_COMMAND)
    expect(bunUpgradeCommandOf('standalone')).toBe(OMP_BUN_UPGRADE_SCRIPT_COMMAND)
    expect(bunUpgradeCommandOf('unknown')).toBe(OMP_BUN_UPGRADE_SCRIPT_COMMAND)
  })

  it('官方安装命令与 Rust 侧一致（改一处必须改两处）', () => {
    // Rust: omp_env::install_chain 的 run_script("https://omp.sh/install.ps1")
    expect(OMP_OFFICIAL_INSTALL_COMMAND).toBe('irm https://omp.sh/install.ps1 | iex')
    expect(OMP_BUN_UPGRADE_SCRIPT_COMMAND).toBe('irm https://bun.sh/install.ps1 | iex')
    expect(OMP_BUN_UPGRADE_NPM_COMMAND).toBe('npm install -g bun@latest')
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

  it('broken：修复模式给 Bun 过旧的中文诊断与两条手动命令', async () => {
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
    // repair 给两条命令：先升 bun 再装 omp。npm 全局渠道的 bun 只能靠 npm 升——
    // bun.sh 官方脚本装到 ~/.bun/bin，PATH 上旧 bun 仍在前面，omp 读到的还是旧版。
    expect(text).toContain('npm install -g bun@latest')
    expect(text).toContain('irm https://omp.sh/install.ps1 | iex')
    expect(text).toContain('一键修复')
    wrapper.unmount()
  })

  it('broken：bun 是独立安装时手动命令用 bun 官方脚本', async () => {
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
    expect(text).toContain('irm https://bun.sh/install.ps1 | iex')
    expect(text).not.toContain('npm install -g bun@latest')
    wrapper.unmount()
  })

  it('broken：bun 来源不明时也用官方脚本，npm 升会打不中它', async () => {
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
    expect(text).toContain('irm https://bun.sh/install.ps1 | iex')
    expect(text).not.toContain('npm install -g bun@latest')
    wrapper.unmount()
  })
})
