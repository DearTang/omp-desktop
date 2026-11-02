import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import ContextFilesPanel from '@/views/settings/components/ContextFilesPanel.vue'
import { i18n } from '@/languages'
import { listContextFiles, saveContextFile } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpContextFile } from '@/api/omp/types'

vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
  canInvokeCommands: () => true,
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    listContextFiles: vi.fn(),
    saveContextFile: vi.fn(),
  }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function contextEntry(content: string, cwd = 'F:\\work\\demo'): OmpContextFile {
  return {
    kind: 'agents',
    scope: 'project',
    exists: true,
    readable: true,
    path: `${cwd}\\.omp\\AGENTS.md`,
    // 磁盘指纹：保存时会回传做乐观并发校验，测试里固定一个假值即可
    revision: 'rev000000000000',
    content,
  }
}

async function mountPanel() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: ContextFilesPanel }],
  })
  await router.push('/')
  await router.isReady()
  const host = defineComponent({ template: '<RouterView />' })
  return mount(host, {
    global: { plugins: [router, i18n, ElementPlus] },
  })
}

function editor(wrapper: ReturnType<typeof mount>) {
  return wrapper.get('textarea').element as HTMLTextAreaElement
}

function saveButton(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll('button').find((button) => button.text().trim() === '保存')
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  vi.mocked(listContextFiles).mockReset()
  vi.mocked(saveContextFile).mockReset()
})

describe('上下文文件面板异步状态', () => {
  it('工作区切换采用 latest-wins：迟到的旧工作区响应不能覆盖当前内容', async () => {
    const workspaceA = deferred<OmpContextFile[]>()
    const workspaceB = deferred<OmpContextFile[]>()
    vi.mocked(listContextFiles).mockImplementation((cwd) =>
      cwd === 'F:\\work\\a' ? workspaceA.promise : workspaceB.promise,
    )

    const settings = useOmpSettingsStore()
    settings.setActiveWorkspace('F:\\work\\a')
    const wrapper = await mountPanel()
    await flushPromises()
    expect(listContextFiles).toHaveBeenCalledWith('F:\\work\\a')

    settings.setActiveWorkspace('F:\\work\\b')
    await flushPromises()
    workspaceB.resolve([contextEntry('B newest', 'F:\\work\\b')])
    await flushPromises()
    expect(editor(wrapper).value).toBe('B newest')

    workspaceA.resolve([contextEntry('A stale', 'F:\\work\\a')])
    await flushPromises()
    expect(editor(wrapper).value).toBe('B newest')
  })

  it('草稿按工作区隔离，切回旧工作区仍保留各自未保存内容', async () => {
    vi.mocked(listContextFiles).mockImplementation(async (cwd) => [
      contextEntry(cwd === 'F:\\work\\a' ? 'A disk' : 'B disk', cwd ?? ''),
    ])
    const settings = useOmpSettingsStore()
    settings.setActiveWorkspace('F:\\work\\a')
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.get('textarea').setValue('A draft')
    settings.setActiveWorkspace('F:\\work\\b')
    await flushPromises()
    expect(editor(wrapper).value).toBe('B disk')

    settings.setActiveWorkspace('F:\\work\\a')
    await flushPromises()
    expect(editor(wrapper).value).toBe('A draft')
  })

  it('保存响应只推进磁盘基线，不覆盖保存期间继续输入的新草稿', async () => {
    const saving = deferred<OmpContextFile>()
    vi.mocked(listContextFiles).mockResolvedValue([contextEntry('base')])
    vi.mocked(saveContextFile).mockReturnValue(saving.promise)
    const settings = useOmpSettingsStore()
    settings.setActiveWorkspace('F:\\work\\demo')
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.get('textarea').setValue('first input')
    await saveButton(wrapper)!.trigger('click')
    await flushPromises()
    expect(saveContextFile).toHaveBeenCalledWith(
      'agents',
      'project',
      'first input',
      'F:\\work\\demo',
      // 第 5 位是打开编辑器时的磁盘指纹（乐观并发基线）
      'rev000000000000',
    )

    await wrapper.get('textarea').setValue('newer input')
    saving.resolve(contextEntry('first input'))
    await flushPromises()
    expect(editor(wrapper).value).toBe('newer input')
  })

  it('冲突后重新加载会刷新指纹基线，下一次保存不再永久冲突', async () => {
    vi.mocked(listContextFiles)
      .mockResolvedValueOnce([contextEntry('base')])
      // 冲突后自动重拉：磁盘上已是别人写的内容，指纹也换了
      .mockResolvedValue([{ ...contextEntry('someone else'), revision: 'rev-from-disk' }])
    vi.mocked(saveContextFile).mockRejectedValueOnce(new Error('conflict:磁盘内容已变化'))
    const settings = useOmpSettingsStore()
    settings.setActiveWorkspace('F:\\work\\demo')
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.get('textarea').setValue('my draft')
    await saveButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(listContextFiles).toHaveBeenCalledTimes(2)
    // 用户草稿不能丢
    expect(editor(wrapper).value).toBe('my draft')

    vi.mocked(saveContextFile).mockResolvedValue({
      ...contextEntry('my draft'),
      revision: 'rev-after-save',
    })
    await saveButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(saveContextFile).toHaveBeenLastCalledWith(
      'agents',
      'project',
      'my draft',
      'F:\\work\\demo',
      // 关键断言：第二次保存带的是重新加载后的指纹，不是那份已过期的
      'rev-from-disk',
    )
  })

  it('未保存草稿触发 beforeunload 时同时设置 preventDefault 与 legacy returnValue', async () => {
    vi.mocked(listContextFiles).mockResolvedValue([contextEntry('base')])
    const settings = useOmpSettingsStore()
    settings.setActiveWorkspace('F:\\work\\demo')
    const wrapper = await mountPanel()
    await flushPromises()
    await wrapper.get('textarea').setValue('dirty')

    const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(event.returnValue).toBeTruthy()
  })
})
