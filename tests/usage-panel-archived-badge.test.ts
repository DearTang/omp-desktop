/**
 * 项目明细的「含已删除会话」角标。
 *
 * 统计是账本口径：会话文件被彻底删除后，它当时的用量仍计入总量（provider 那头
 * 照常计费，本地统计缩水会对不上）。角标告诉用户「这个项目的数字比印象里大，
 * 差额来自已删除的会话」，而不是让人以为统计错了。
 *
 * 角标的数据源是**同一个桶**上的 `archived` 标记：后端把账本那部分并进全局桶
 * 并打标记，不再单独下发一份归档数字。之前是单独下发 `archivedBuckets`，
 * 两份数字各自维护、迟早漂移——这条用例守住新的单一口径。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UsagePanel from '@/views/settings/components/UsagePanel.vue'
import { toDayKey } from '@/utils/usage'
import * as commands from '@/api/omp/commands'
import type { UsageBucket } from '@/api/omp/types'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, getUsageStats: vi.fn() }
})

setupMyUII18n(i18n)

function daysAgo(n: number): string {
  const date = new Date()
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - n)
  return toDayKey(date)
}

function bucket(project: string, total: number, archived?: boolean): UsageBucket {
  return {
    date: daysAgo(0),
    model: 'glm-5',
    provider: 'zhipu',
    project,
    input: total,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total,
    cost: 0,
    messages: 1,
    ...(archived === undefined ? {} : { archived }),
  }
}

async function mountWithBuckets(buckets: UsageBucket[]) {
  vi.mocked(commands.getUsageStats).mockResolvedValue({
    buckets,
    sessions: [],
    firstDate: daysAgo(6),
    lastDate: daysAgo(0),
  } as never)
  const wrapper = mount(UsagePanel, {
    global: {
      plugins: [createPinia(), i18n],
      stubs: { ECharts: { name: 'ECharts', props: ['option'], template: '<div class="chart-stub" />' } },
    },
  })
  await flushPromises()
  return wrapper
}

describe('项目明细的「含已删除会话」角标', () => {
  it('桶带 archived 标记时显示角标', async () => {
    const wrapper = await mountWithBuckets([
      bucket('F:\\with-archived', 100, true),
      bucket('F:\\plain', 50),
    ])
    const text = wrapper.text()
    expect(text, '带 archived 标记的项目应有角标').toContain(i18n.global.t('omp.usageArchivedTag'))
    wrapper.unmount()
  })

  it('没有 archived 标记的项目不显示角标', async () => {
    const wrapper = await mountWithBuckets([bucket('F:\\plain', 50)])
    expect(wrapper.text()).not.toContain(i18n.global.t('omp.usageArchivedTag'))
    wrapper.unmount()
  })

  it('角标口径来自 buckets 上的 archived 标记（协议里不再有第二份归档数字）', () => {
    // 断言口径本身：前端不该再去读一个独立的 archivedBuckets 字段。
    // 那份字段已从协议里移除（后端把账本并进同一个桶并打标记）。
    const source = readFileSync(resolve(process.cwd(), 'src/views/settings/components/UsagePanel.vue'), 'utf8')
    expect(source).not.toContain('archivedBuckets')
    expect(source).toContain('bucket.archived')
  })
})
