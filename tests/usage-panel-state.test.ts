import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const panel = readFileSync(resolve(process.cwd(), 'src/views/settings/components/UsagePanel.vue'), 'utf8')

describe('UsagePanel 结果状态', () => {
  it('读取失败保留在页面内并提供刷新操作', () => {
    expect(panel).toContain("const errorText = ref('')")
    expect(panel).toContain('errorText.value =')
    expect(panel).toContain('role="alert"')
    expect(panel).toContain('class="usage-error"')
    expect(panel).toContain('@click="load"')
  })

  it('错误态与真实空态互斥', () => {
    expect(panel).toContain('v-if="errorText && !loading"')
    expect(panel).toContain('v-else-if="!hasData && !loading"')
    expect(panel).not.toContain("import { MyButton, MyDateRangeField, MyEmpty, MySegmented, toast }")
  })
})
