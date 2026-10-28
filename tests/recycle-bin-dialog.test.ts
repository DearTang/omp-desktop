/**
 * 回收站弹窗：类型筛选（项目 / 会话，必选、默认项目）+ 名称模糊搜索（大小写不敏感）。
 *
 * 这几条是本次改动的验收点：默认看项目、切到会话才看会话、关键字按名称子串命中
 * 且忽略英文大小写、无命中给「没有匹配的名称」而不是「暂无内容」。
 *
 * MyDialog 默认 teleport 到 body，断言一律读 document.body。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import RecycleBinDialog from '@/views/workbench/components/RecycleBinDialog.vue'

setupMyUII18n(i18n)

const NOW = Date.now()

function seed() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useOmpProjectsStore()
  store.projects = {
    'F:/work/alpha': { path: 'F:/work/alpha', type: 'dev', name: 'Alpha Project', archivedAt: NOW },
    'F:/work/Beta': { path: 'F:/work/Beta', type: 'design', archivedAt: NOW - 1000 },
  }
  store.archivedSessions = [
    { id: 's1', title: 'Deploy Pipeline', cwd: 'F:/work/alpha', file: '', archivedAt: NOW },
    { id: 's2', title: '设计评审', cwd: 'F:/work/Beta', file: '', archivedAt: NOW - 1000 },
  ]
  return pinia
}

function mountDialog() {
  const pinia = seed()
  return mount(RecycleBinDialog, {
    props: { modelValue: true },
    global: { plugins: [i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
}

/** 搜索框是 MyInput → ElInput 的真 input，改值后补齐 input 事件（EP 靠它同步 v-model） */
async function typeKeyword(text: string): Promise<void> {
  const input = document.body.querySelector<HTMLInputElement>('.recycle-search input')
  expect(input, '未找到搜索框').toBeTruthy()
  input!.value = text
  input!.dispatchEvent(new Event('input'))
}

/** 类型下拉：点开 EP select 的 wrapper，再点浮层里的同名选项 */
async function pickKind(label: string): Promise<void> {
  const wrapper = document.body.querySelector<HTMLElement>('.recycle-kind .el-select__wrapper')
  expect(wrapper, '未找到类型下拉').toBeTruthy()
  wrapper!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flushPromises()
  const option = [...document.body.querySelectorAll<HTMLElement>('.el-select-dropdown__item')].find(
    (node) => node.textContent?.trim() === label,
  )
  expect(option, `未找到选项「${label}」`).toBeTruthy()
  option!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flushPromises()
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('回收站弹窗', () => {
  it('默认看项目，会话不出现在这一屏', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    expect(document.body.textContent ?? '').toContain('Alpha Project')
    expect(document.body.textContent ?? '').toContain('Beta')
    expect(document.body.textContent ?? '').not.toContain('Deploy Pipeline')
    wrapper.unmount()
  })

  it('切到会话后只显示会话，包含中文标题', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    await pickKind('会话')
    expect(document.body.textContent ?? '').toContain('Deploy Pipeline')
    expect(document.body.textContent ?? '').toContain('设计评审')
    expect(document.body.textContent ?? '').not.toContain('Alpha Project')
    wrapper.unmount()
  })

  it('关键字按名称子串命中，英文大小写不敏感', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    await typeKeyword('ALPHA')
    await flushPromises()
    expect(document.body.textContent ?? '').toContain('Alpha Project')
    expect(document.body.textContent ?? '').not.toContain('Beta')
    wrapper.unmount()
  })

  it('无命中显示「没有匹配的名称」，而不是「暂无内容」', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    await typeKeyword('zzz')
    await flushPromises()
    expect(document.body.textContent ?? '').toContain('没有匹配的名称')
    expect(document.body.textContent ?? '').not.toContain('暂无内容')
    wrapper.unmount()
  })

  it('会话视图里的搜索同样生效', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    await pickKind('会话')
    await typeKeyword('deploy')
    await flushPromises()
    expect(document.body.textContent ?? '').toContain('Deploy Pipeline')
    expect(document.body.textContent ?? '').not.toContain('设计评审')
    wrapper.unmount()
  })
})
