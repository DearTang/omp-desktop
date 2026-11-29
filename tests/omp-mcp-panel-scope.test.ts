/**
 * MCP 面板（McpPanel）的组件级契约。
 *
 * 测两条与「内存占用」直接相关的行为：
 * - 新建服务器能选**生效范围**：项目级写 `<cwd>/.omp/mcp.json`，只有该项目起
 *   它的进程；用户级则是每个项目、每个会话各起一份（MCP 是每会话重复的主要来源）。
 * - 与引擎内建 browser 能力重叠的服务器（chrome-devtools）要在列表里给提示：
 *   引擎的过滤名单没收录它，两套浏览器会并存，各自拉一个 Chrome。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import McpPanel from '@/views/settings/components/McpPanel.vue'
import { listCapabilities, saveMcpServer } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

// 删除确认框不是被测对象：库自绘确认框的 DOM 行为由 myui 自己的测试覆盖，这里直接放行
const confirmDialogMock = vi.hoisted(() => vi.fn<() => Promise<boolean>>().mockResolvedValue(true))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: confirmDialogMock }
})

setupMyUII18n(i18n)

vi.mock('@/api/omp/commands', () => ({
  listCapabilities: vi.fn(),
  saveMcpServer: vi.fn().mockResolvedValue(undefined),
  deleteMcpServer: vi.fn().mockResolvedValue(undefined),
  setMcpEnabled: vi.fn().mockResolvedValue(undefined),
  probeMcpServer: vi.fn().mockResolvedValue({ ok: true, detail: 'ok' }),
}))

const mockList = vi.mocked(listCapabilities)
const mockSave = vi.mocked(saveMcpServer)

const WORKSPACE = 'F:/work/proj'

async function mountPanel(workspace: string | null = WORKSPACE) {
  // el-dialog 用 append-to-body：上一条用例残留的对话框会留在 body 里，
  // querySelector 命中的是旧的那一个。挂载前先清干净。
  for (const stale of Array.from(document.body.querySelectorAll('.el-dialog'))) stale.remove()
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useOmpSettingsStore()
  store.activeWorkspace = workspace ?? ''
  const wrapper = mount(McpPanel, { global: { plugins: [ElementPlus, i18n, pinia] } })
  // 面板在 onMounted 里拉清单：等这个 promise 落定，不靠真实延时
  await flushPromises()
  return wrapper
}

/** 当前挂载的对话框内容（el-dialog 传送到 body） */
function dialogRoot(): HTMLElement {
  const dialogs = document.body.querySelectorAll('.el-dialog')
  const last = dialogs[dialogs.length - 1]
  expect(last).toBeTruthy()
  return last as HTMLElement
}

describe('MCP 面板：生效范围', () => {
  beforeEach(() => {
    mockList.mockReset()
    mockSave.mockReset()
    mockSave.mockResolvedValue(undefined)
    mockList.mockResolvedValue({
      mcpServers: [
        {
          name: 'chrome-devtools',
          transport: 'stdio',
          command: 'chrome-devtools-mcp',
          args: [],
          envKeys: [],
          enabled: true,
          source: 'user',
          filePath: 'C:/Users/x/.omp/agent/mcp.json',
        },
      ],
    } as never)
  })

  it('与内建 browser 能力重叠的服务器给出提示', async () => {
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('引擎自带共享浏览器能力')
    wrapper.unmount()
  })

  it('与浏览器无关的服务器不显示该提示', async () => {
    mockList.mockResolvedValue({
      mcpServers: [
        {
          name: 'codegraph',
          transport: 'stdio',
          command: 'codegraph',
          args: ['serve', '--mcp'],
          envKeys: [],
          enabled: true,
          source: 'user',
          filePath: 'C:/Users/x/.omp/agent/mcp.json',
        },
      ],
    } as never)
    const wrapper = await mountPanel()
    expect(wrapper.text()).not.toContain('引擎自带共享浏览器能力')
    wrapper.unmount()
  })

  it('新建对话框提供项目级作用域，且保存时带上作用域与工作区', async () => {
    const wrapper = await mountPanel()
    const createButton = wrapper.findAll('button').find((node) => node.text().trim() === '新建服务器')
    expect(createButton).toBeDefined()
    await createButton!.trigger('click')
    await flushPromises()

    // el-dialog 用 append-to-body，内容挂在 document.body 上
    const dialog = dialogRoot()
    expect(dialog.textContent).toContain('生效范围')
    expect(dialog.textContent).toContain('项目')

    const nameInput = dialog.querySelector('input[placeholder="例如：obsidian"]') as HTMLInputElement
    expect(nameInput).toBeTruthy()
    nameInput.value = 'codegraph'
    nameInput.dispatchEvent(new Event('input'))

    // stdio 必须有命令，否则 confirmSave 只会弹一条必填提示（不会调后端）
    const commandInput = dialog.querySelector('input[placeholder="例如：npx"]') as HTMLInputElement
    expect(commandInput).toBeTruthy()
    commandInput.value = 'codegraph'
    commandInput.dispatchEvent(new Event('input'))

    const confirmButton = Array.from(dialog.querySelectorAll('button')).find(
      (node) => node.textContent?.trim() === '确认',
    )
    expect(confirmButton).toBeDefined()
    await (confirmButton as HTMLButtonElement).click()
    await flushPromises()

    expect(mockSave).toHaveBeenCalledTimes(1)
    const [draft, cwd] = mockSave.mock.calls[0]
    expect(draft.scope).toBe('project')
    expect(cwd).toBe(WORKSPACE)
    wrapper.unmount()
  })

  it('没有工作区时项目级作用域不可选', async () => {
    const wrapper = await mountPanel(null)
    const createButton = wrapper.findAll('button').find((node) => node.text().trim() === '新建服务器')
    await createButton!.trigger('click')
    await flushPromises()

    const dialog = dialogRoot()
    expect(dialog).toBeTruthy()
    // 项目级 radio 被禁用
    const projectRadio = Array.from(dialog.querySelectorAll('.el-radio')).find((node) =>
      node.textContent?.includes('项目'),
    )
    expect(projectRadio).toBeTruthy()
    expect(projectRadio!.querySelector('input')?.disabled).toBe(true)
    wrapper.unmount()
  })
})

describe('MCP 面板：删除服务器', () => {
  beforeEach(() => {
    // 删除成功后会 refresh() 重新拉清单：不补默认值，这一轮拿到的是 undefined，
    // 渲染时读 .length 直接抛，还会以 unhandled rejection 的形式冒出来。
    mockList.mockReset()
    mockList.mockResolvedValue({ mcpServers: [] } as never)
  })

  it('删除后同时清掉默认加载排除名单里的同名条目', async () => {
    mockList.mockReset()
    mockList.mockResolvedValue({
      mcpServers: [
        {
          name: 'obsidian',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'obsidian-mcp'],
          envKeys: [],
          enabled: true,
          source: 'user',
          filePath: 'C:/Users/x/.omp/agent/mcp.json',
        },
        {
          name: 'keepme',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'keepme'],
          envKeys: [],
          enabled: true,
          source: 'user',
          filePath: 'C:/Users/x/.omp/agent/mcp.json',
        },
      ],
    } as never)
    confirmDialogMock.mockClear()
    const wrapper = await mountPanel()
    const store = useOmpSettingsStore()
    store.mcpExcludedFromDefault = ['obsidian', 'keepme']

    // 行容器是 .cap-row，删除按钮文案是 omp.remove（「移除」）
    const removeButton = wrapper
      .findAll('button')
      .find(
        (node) =>
          node.text().trim() === '移除' && node.element.closest('.cap-row')?.textContent?.includes('obsidian'),
      )
    expect(removeButton).toBeDefined()
    await removeButton!.trigger('click')
    await flushPromises()
    // 确实问过一次；确认框本身走上面的 mock
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    await flushPromises()

    expect(store.mcpExcludedFromDefault).toEqual(['keepme'])
    wrapper.unmount()
  })
})
