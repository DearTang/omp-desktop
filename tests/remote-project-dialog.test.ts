import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import RemoteProjectDialog from '@/views/workbench/components/RemoteProjectDialog.vue'
import { listRemoteHosts, resolveRemotePath } from '@/services/omp/remote-dev'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

vi.mock('@/services/omp/remote-dev', () => ({
  listRemoteHosts: vi.fn(),
  resolveRemotePath: vi.fn(),
  listRemoteDirs: vi.fn(async () => []),
}))

vi.mock('@/components/MyUI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/MyUI')>()),
  toast: vi.fn(),
}))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const host = { id: 'host-1', name: '服务器', host: 'example.com', port: 22 }

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(listRemoteHosts).mockResolvedValue([host])
  vi.mocked(resolveRemotePath).mockImplementation(async (_hostId, path) =>
    path.replace(/^~(?=\/|$)/, '/home/deploy'),
  )
})

async function mounted() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const wrapper = mount(RemoteProjectDialog, {
    props: { modelValue: true },
    attachTo: document.body,
    global: { plugins: [ElementPlus, i18n, pinia] },
  })
  await flushPromises()
  return { wrapper, pinia }
}

/** 弹窗挂在 body 下（teleport），只能从 document 找控件 */
function input(label: string): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  if (!found) throw new Error(`找不到输入框：${label}`)
  return found
}

function typeInto(label: string, value: string): void {
  const found = input(label)
  found.value = value
  found.dispatchEvent(new Event('input'))
}

function button(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.trim() === text)
  if (!found) throw new Error(`找不到按钮：${text}`)
  return found
}

/** 应用类型是「带文字的标签包一个单选按钮」：点里面的控件才切得动 */
function chooseBackend(label: string): void {
  const option = Array.from(document.querySelectorAll('label.my-radio')).find((item) => item.textContent?.trim() === label)
  const control = option?.querySelector<HTMLElement>('button, input')
  if (!control) throw new Error(`找不到应用类型选项：${label}`)
  control.click()
}

function errorTexts(): string[] {
  return Array.from(document.querySelectorAll('.field-error')).map((item) => item.textContent?.trim() ?? '')
}

describe('新建远程项目', () => {
  it('没有远程主机时给出指引，点「去添加主机」交给外层跳转，不发任何后端请求', async () => {
    vi.mocked(listRemoteHosts).mockResolvedValue([])
    const { wrapper } = await mounted()
    expect(document.body.textContent).toContain('还没有远程主机')
    button('去添加主机').click()
    await flushPromises()
    expect(wrapper.emitted('manageHosts')).toHaveLength(1)
    expect(button('添加').disabled).toBe(true)
    expect(resolveRemotePath).not.toHaveBeenCalled()
  })

  it('只有一台主机时自动选中；缺目录或目录形态不对时不连服务器，错误显示在字段下', async () => {
    const { wrapper } = await mounted()
    expect(document.body.textContent).not.toContain('还没有远程主机')
    button('添加').click()
    await flushPromises()
    expect(errorTexts()).toEqual(['请填写远端目录。'])
    expect(resolveRemotePath).not.toHaveBeenCalled()

    typeInto('远端目录', 'demo')
    await flushPromises()
    button('添加').click()
    await flushPromises()
    expect(errorTexts()).toEqual(['远端目录必须是绝对路径或以 ~/ 开头。'])
    expect(resolveRemotePath).not.toHaveBeenCalled()
    expect(wrapper.emitted('saved')).toBeUndefined()
  })

  it('保存时把目录解析成服务器绝对路径再登记，并以项目键通知外层', async () => {
    const { wrapper, pinia } = await mounted()
    const store = useOmpProjectsStore(pinia)
    typeInto('远端目录', '~/projects/demo/')
    typeInto('显示名', '演示服务')
    await flushPromises()

    button('添加').click()
    await flushPromises()

    expect(resolveRemotePath).toHaveBeenCalledWith('host-1', '~/projects/demo/')
    expect(store.projects['remote:host-1:/home/deploy/projects/demo/']).toMatchObject({
      remote: { hostId: 'host-1', backend: 'omp' },
      name: '演示服务',
    })
    expect(wrapper.emitted('saved')).toEqual([['remote:host-1:/home/deploy/projects/demo/']])
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false])
  })

  it('应用类型选 Hermes 时登记为 Hermes 项目', async () => {
    const { pinia } = await mounted()
    typeInto('远端目录', '/srv/hermes-app')
    chooseBackend('Hermes')
    await flushPromises()

    button('添加').click()
    await flushPromises()

    expect(useOmpProjectsStore(pinia).projects['remote:host-1:/srv/hermes-app']?.remote?.backend).toBe('hermes')
  })

  it('目录在服务器上不可达：错误留在目录字段下，弹窗不关、不登记', async () => {
    vi.mocked(resolveRemotePath).mockRejectedValue(new Error('远端目录不存在或不可访问'))
    const { wrapper, pinia } = await mounted()
    typeInto('远端目录', '/srv/missing')
    await flushPromises()

    button('添加').click()
    await flushPromises()

    expect(errorTexts()).toEqual(['远端目录不存在或不可访问'])
    expect(wrapper.emitted('saved')).toBeUndefined()
    expect(useOmpProjectsStore(pinia).remoteProjectKeysOfHost('host-1')).toEqual([])
  })
})
