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
import type { McpProbeResult } from '@/api/omp/types'
import { listCapabilities, probeMcpServer, saveMcpServer } from '@/api/omp/commands'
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
const mockProbe = vi.mocked(probeMcpServer)

const WORKSPACE = 'F:/work/proj'

async function mountPanel(workspace: string | null = WORKSPACE) {
  // MyDialog 默认 teleport 到 body，挂载前清掉上一条用例残留的弹层。
  document.body.innerHTML = ''
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useOmpSettingsStore()
  store.activeWorkspace = workspace ?? ''
  const wrapper = mount(McpPanel, { global: { plugins: [ElementPlus, i18n, pinia] } })
  // 面板在 onMounted 里拉清单：等这个 promise 落定，不靠真实延时
  await flushPromises()
  return wrapper
}

/** 当前打开的新建服务器 MyDialog（关闭后内容仍挂载，只取打开态）。 */
function dialogRoot(): HTMLElement {
  const dialogs = [...document.body.querySelectorAll<HTMLElement>('.my-dialog[role="dialog"]')].filter(
    (node) => node.getAttribute('data-state') === 'open',
  )
  const dialog = dialogs.at(-1)
  expect(dialog).toBeTruthy()
  return dialog!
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

    // MyDialog 的正文传送到 body，只取打开态弹层。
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

describe('MCP 面板：编辑与工具清单', () => {
  beforeEach(() => {
    mockList.mockReset()
    mockSave.mockReset()
    mockSave.mockResolvedValue(undefined)
    mockProbe.mockReset()
    mockProbe.mockResolvedValue({
      ok: true,
      detail: 'myshell-mcp',
      serverName: 'myshell-mcp',
      serverVersion: '2.23.1',
      protocolVersion: '2024-11-05',
      tools: [
        {
          name: 'mock_read',
          description: '预览用只读工具',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
          outputSchema: { type: 'object' },
        },
      ],
      warnings: [],
    })
    mockList.mockResolvedValue({
      mcpServers: [
        {
          name: 'myshell',
          transport: 'stdio',
          command: 'E:/Program Files/MyShell/myshell-mcp.exe',
          args: [],
          envKeys: ['SECRET'],
          enabled: true,
          source: 'user',
          filePath: 'C:/Users/x/.omp/agent/mcp.json',
        },
      ],
    } as never)
  })

  it('编辑已有服务器时锁定名称与作用域，并不回显或清空环境变量', async () => {
    const wrapper = await mountPanel()
    const editButton = wrapper.findAll('button').find((node) => node.text().trim() === '编辑')
    expect(editButton).toBeDefined()
    await editButton!.trigger('click')
    await flushPromises()

    const dialog = dialogRoot()
    const nameInput = dialog.querySelector('input[placeholder="例如：obsidian"]') as HTMLInputElement
    expect(nameInput.value).toBe('myshell')
    expect(nameInput.disabled).toBe(true)
    expect(dialog.textContent).toContain('留空保留现有环境变量')

    const confirmButton = Array.from(dialog.querySelectorAll('button')).find(
      (node) => node.textContent?.trim() === '确认',
    )
    expect(confirmButton).toBeDefined()
    await (confirmButton as HTMLButtonElement).click()
    await flushPromises()

    expect(mockSave).toHaveBeenCalledTimes(1)
    const [draft, cwd] = mockSave.mock.calls[0]
    expect(draft).toMatchObject({
      name: 'myshell',
      transport: 'stdio',
      command: 'E:/Program Files/MyShell/myshell-mcp.exe',
      args: [],
      scope: 'user',
    })
    expect(draft.env).toBeUndefined()
    expect(cwd).toBe(WORKSPACE)
    wrapper.unmount()
  })

  it('编辑已有服务器时保留含空格与逗号的原始参数', async () => {
    mockList.mockResolvedValue({
      mcpServers: [
        {
          name: 'complex',
          transport: 'stdio',
          command: 'mcp-server',
          args: ['--config', 'C:\\My Files\\a,b.json', 'say "hi"'],
          envKeys: [],
          enabled: true,
          source: 'user',
          filePath: 'C:/Users/x/.omp/agent/mcp.json',
        },
      ],
    } as never)
    const wrapper = await mountPanel()
    const editButton = wrapper.findAll('button').find((node) => node.text().trim() === '编辑')
    await editButton!.trigger('click')
    await flushPromises()

    const dialog = dialogRoot()
    const confirmButton = Array.from(dialog.querySelectorAll('button')).find(
      (node) => node.textContent?.trim() === '确认',
    )
    await (confirmButton as HTMLButtonElement).click()
    await flushPromises()

    expect(mockSave.mock.calls[0]![0].args).toEqual([
      '--config',
      'C:\\My Files\\a,b.json',
      'say "hi"',
    ])
    wrapper.unmount()
  })

  it('工具按钮展示服务器元数据、工具契约与安全注解', async () => {
    const wrapper = await mountPanel()
    const toolsButton = wrapper.findAll('button').find((node) => node.text().trim() === '工具')
    expect(toolsButton).toBeDefined()
    await toolsButton!.trigger('click')
    await flushPromises()

    const dialog = dialogRoot()
    expect(dialog.textContent).toContain('myshell-mcp')
    expect(dialog.textContent).toContain('2.23.1')
    expect(dialog.textContent).toContain('mock_read')
    expect(dialog.textContent).toContain('只读')
    expect(dialog.textContent).toContain('输入 Schema')
    wrapper.unmount()
  })

  it('切换工具清单时，先前服务器的迟到响应不能覆盖当前服务器', async () => {
    const pending = new Map<string, (value: McpProbeResult) => void>()
    mockProbe.mockImplementation((name: string) => {
      const { promise, resolve } = Promise.withResolvers<McpProbeResult>()
      pending.set(name, resolve)
      return promise
    })
    mockList.mockResolvedValue({
      mcpServers: ['alpha', 'beta'].map((name) => ({
        name,
        transport: 'stdio',
        command: name,
        args: [],
        envKeys: [],
        enabled: true,
        source: 'user',
        filePath: 'C:/Users/x/.omp/agent/mcp.json',
      })),
    } as never)
    const wrapper = await mountPanel()
    pending.clear()

    const row = (name: string) => wrapper.findAll('.cap-row').find((item) => item.text().includes(name))!
    const toolsButton = (name: string) =>
      row(name).findAll('button').find((item) => item.text().trim() === '工具')!
    await toolsButton('alpha').trigger('click')
    await toolsButton('beta').trigger('click')

    pending.get('beta')!({
      ok: true,
      detail: 'beta',
      serverName: 'beta',
      tools: [{ name: 'beta_tool', inputSchema: { type: 'object' } }],
      warnings: [],
    })
    await flushPromises()
    expect(dialogRoot().textContent).toContain('beta_tool')

    pending.get('alpha')!({
      ok: true,
      detail: 'alpha',
      serverName: 'alpha',
      tools: [{ name: 'alpha_tool', inputSchema: { type: 'object' } }],
      warnings: [],
    })
    await flushPromises()
    expect(dialogRoot().textContent).toContain('beta_tool')
    expect(dialogRoot().textContent).not.toContain('alpha_tool')
    wrapper.unmount()
  })

  it('tools/list 警告在列表行内可见，不把握手成功伪报成完全失败', async () => {
    mockProbe.mockResolvedValue({
      ok: true,
      detail: 'myshell-mcp',
      serverName: 'myshell-mcp',
      tools: [],
      warnings: ['tools/list 失败：tools unavailable'],
    })
    const wrapper = await mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('tools/list 失败：tools unavailable')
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
