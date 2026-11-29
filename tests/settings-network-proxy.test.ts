import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'

/**
 * 设置 → 网络代理 的交互契约。
 *
 * 这一块改过交互模型（从「改一个字段立刻写回」改成「本地草稿 + 显式保存」），
 * 而「关闭代理要保留已填信息」是这次改动的核心诉求——两者都容易在后续重构里
 * 被无意改回去（前者要求有保存按钮，后者要求关开关时不清字段）。这里把源码形态
 * 钉住，让回归在跑测试时就暴露。
 *
 * 采用源码契约而非挂载组件：设置页 index.vue 是巨型 SFC，桩齐全部依赖的成本很高，
 * 而本组要守的正是「模板结构 + 处理器是否落盘」这类形态约束。
 */
const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const source = read('src/views/settings/index.vue')

function templateOf(text: string): string {
  const start = text.indexOf('<template>')
  const styleAt = text.indexOf('<style', start)
  const end = text.lastIndexOf('</template>', styleAt)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return text.slice(start, end)
}

function styleOf(text: string): string {
  const start = text.indexOf('<style')
  expect(start).toBeGreaterThanOrEqual(0)
  return text.slice(start)
}

const template = templateOf(source)
const style = styleOf(source)

/** 取网络代理那一段 <section>，避免断言被页面其它同构块误命中 */
function proxySection(): string {
  const start = template.indexOf("<h2 class=\"block-title\">{{ t('omp.proxyTitle') }}</h2>")
  expect(start, '未找到网络代理区块').toBeGreaterThanOrEqual(0)
  const end = template.indexOf('</section>', start)
  expect(end).toBeGreaterThan(start)
  return template.slice(start, end)
}

describe('设置 · 网络代理', () => {
  it('关闭时收起全部填写项，只留开关', () => {
    const section = proxySection()

    // 折叠门控：v-if 挂在包裹五个字段 + 提示的 <template> 上
    expect(section).toContain('<template v-if="proxyDraft.enabled">')
    // 开关永远可见（折叠块之外）
    const toggleAt = section.indexOf('omp.proxyToggle')
    const gateAt = section.indexOf('<template v-if="proxyDraft.enabled">')
    expect(toggleAt).toBeGreaterThanOrEqual(0)
    expect(toggleAt).toBeLessThan(gateAt)

    // 折叠块里的字段确实都带 :disabled 会被移除的前提——它们不该再各自判开关，
    // 收起与否由外层 v-if 统一决定
    expect(section).not.toContain(':disabled="!proxyDraft.enabled"')
    expect(section).not.toContain(':disabled="!settings.proxyEnabled"')
  })

  it('开关只改草稿、不清空已填信息；关闭时立即落盘（否则没有入口保存 enabled:false）', () => {
    const handler = source.match(/function onProxyToggle\([^)]*\): void \{[\s\S]*?\n\}/)?.[0]
    expect(handler, '未找到 onProxyToggle').toBeTruthy()
    expect(handler).toContain('proxyDraft.value.enabled = Boolean(value)')
    // 只动 enabled：关开关时不清 host / port / username / password，下次打开还在
    expect(handler).not.toContain('proxyDraft.value.host')
    expect(handler).not.toContain('proxyDraft.value.port')
    expect(handler).not.toContain('proxyDraft.value.username')
    expect(handler).not.toContain('proxyDraft.value.password')
    // 关闭后整块字段（含保存按钮）收起，所以开关必须自己落盘——否则重启后仍是启用态
    expect(handler).toContain('persistProxyToggle')

    // 全文件范围内，关闭开关不得有把字段清空的赋值
    for (const field of ['host', 'port', 'username', 'password']) {
      expect(
        source,
        `不该出现把 proxyDraft.${field} 清空的赋值`,
      ).not.toMatch(new RegExp(`proxyDraft\\.value\\.${field} = ''`))
    }
  })

  it('开关落盘：回填完成前不动磁盘，启用但地址为空时等用户填完', () => {
    const handler = source.match(/async function persistProxyToggle\(\): Promise<void> \{[\s\S]*?\n\}/)?.[0]
    expect(handler, '未找到 persistProxyToggle').toBeTruthy()
    expect(handler).toContain('proxyLoaded.value')
    expect(handler).toContain('proxyDirty.value')
    // 启用且地址为空 → 不落盘（否则必然撞上「请填写代理地址」）
    expect(handler).toMatch(/proxyDraft\.value\.enabled\s*&&\s*!proxyDraft\.value\.host\.trim\(\)/)
    expect(handler).toContain('saveProxySettings()')
    // 落盘失败要把开关扳回已保存值：否则又是「界面关了、磁盘还开着」
    expect(handler).toMatch(/if \(!persisted && proxySaved\.value\) proxyDraft\.value\.enabled = proxySaved\.value\.enabled/)
  })

  it('回填完成前开关不可点：否则空草稿会把磁盘上的真实配置整份覆盖', () => {
    const section = proxySection()
    expect(section).toContain(':disabled="!proxyLoaded || proxySaving || proxyPrompting"')
    expect(source).toMatch(/proxyLoaded\.value = true/)
    // 确认框开着时也要挡住：连点开关会叠出第二个对话框、并发写两次盘
    expect(source).toMatch(/if \(proxyPrompting\.value\) return/)
    // 回填失败不放开开关（空草稿写回会覆盖真实配置），并显式提示原因
    const getter = source.match(/void proxySettingsGet\(\)[\s\S]*?proxyLoadFailed\.value = true[\s\S]*?\n  \}\)/)?.[0]
    expect(getter, '未找到 proxySettingsGet 回填').toBeTruthy()
    expect(getter).toContain('proxyLoadFailed.value = true')
    expect(getter).not.toMatch(/catch\(\(\) => \{\s*proxyLoaded\.value = true/)
    expect(section).toContain("t('omp.proxyLoadFailed')")
  })

  it('字段处理器只写草稿，落盘只由保存按钮触发', () => {
    for (const handler of ['onProxyHost', 'onProxyPort', 'onProxyUsername', 'onProxyPassword', 'onProxyScheme']) {
      const body = source.match(new RegExp(`function ${handler}\\([^)]*\\)(?:: void)? \\{[\\s\\S]*?\\n\\}`))?.[0]
      expect(body, `未找到 ${handler}`).toBeTruthy()
      expect(body, `${handler} 不该直接写回 Rust`).not.toContain('saveProxySettings')
    }

    // 序列化 + 序号串行化那套即时写回机制已经整体撤掉
    expect(source).not.toContain('proxySaveSeq')
    expect(source).not.toContain('proxySavePending')
  })

  it('提供测试与保存两个按钮，保存仅在草稿变脏时可点', () => {
    const section = proxySection()
    expect(section).toContain('@click="testProxySettings"')
    expect(section).toContain('@click="saveProxySettings"')
    expect(section).toContain(":loading=\"proxyTesting\"")
    expect(section).toContain(":loading=\"proxySaving\"")
    expect(section).toContain(':disabled="!proxyDirty"')

    // 保存成功后以 Rust 回填值为准（它会按协议补默认端口）
    expect(source).toContain('applyProxySettings(await proxySettingsSet(snapshot))')
  })

  it('测试拿草稿去测（先验证再保存），不是拿已保存的真身', () => {
    const handler = source.match(/async function testProxySettings\(\): Promise<void> \{[\s\S]*?\n\}/)?.[0]
    expect(handler, '未找到 testProxySettings').toBeTruthy()
    expect(handler).toContain('proxyTestConnection({ ...proxyDraft.value })')
    // 测完不落盘
    expect(handler).not.toContain('proxySettingsSet')
  })

  it('代理控件不另设宽度（用 MyUI 默认尺寸对齐其他区块），密码框钉默认输入宽', () => {
    const section = proxySection()
    // 五个字段全部挂同一个宽度类
    expect(section).not.toContain('narrow-control')
    expect(section.match(/class="proxy-control"/g)?.length).toBe(4)
    expect(section).toContain('class="proxy-control proxy-password"')

    // 页面 scoped 宽度类打不到 MyUI 组件根（data-v 归属 myui 作用域），固定宽只会
    // 造出「代理块独一款」的尺寸；宽度交回 MyUI 默认（与本页其他区块同款）。
    expect(style).not.toMatch(/\.proxy-control\s*\{/)
    // 密码框无占位文本时 intrinsic 偏窄（~199px），外层包裹钉在与默认输入框同宽
    expect(style).toMatch(/\.proxy-password\s*\{[\s\S]*?width:\s*221px;[\s\S]*?:deep\(\.el-input\)\s*\{[\s\S]*?width:\s*100%;/)
  })

  it('五个代理输入框用默认高度（与其他区块的输入框同高），按钮保持 small', () => {
    const section = proxySection()
    // 控件不声明 size（Element Plus 默认 32px），与「保留时长」等区块的输入框同高；
    // 同行按钮仍是 size="small"（对齐其他区块的次要按钮，独立成行不受影响）
    const inputs = section.match(/<(?:MyInput|MySelect|el-input)\b[\s\S]*?\/>/g) ?? []
    expect(inputs.length).toBe(5)
    for (const tag of inputs) {
      expect(tag, `控件不应声明 size：${tag.slice(0, 60)}`).not.toMatch(/\bsize=/)
    }
    expect(section.match(/<MyButton[^>]*size="small"/g)?.length).toBe(2)
  })

  it('保存后弹「需要重启」确认框；确认即走 Rust 的 app_restart', () => {
    // 启用与禁用都要重启才生效：提示挂在保存成功路径上，两条路径共用
    const handler = source.match(/async function saveProxySettings\(\): Promise<boolean> \{[\s\S]*?\n\}/)?.[0]
    expect(handler, '未找到 saveProxySettings').toBeTruthy()
    expect(handler).toContain('await promptProxyRestart()')
    // 提示必须在 saving 复位之后，否则确认框停留期间保存按钮一直转圈
    expect(handler!.indexOf('proxySaving.value = false')).toBeLessThan(handler!.indexOf('promptProxyRestart()'))
    // 落盘失败不弹重启提示（配置根本没写进去）
    expect(handler).toContain('if (!persisted) return')

    const prompt = source.match(/async function promptProxyRestart\(\): Promise<void> \{[\s\S]*?\n\}/)?.[0]
    expect(prompt, '未找到 promptProxyRestart').toBeTruthy()
    expect(prompt).toContain("t('omp.proxyRestartTitle')")
    expect(prompt).toContain("t('omp.proxyRestartMessage')")
    expect(prompt).toContain('await appRestart()')
    // 走 confirmDialog（居中对话框），符合「需要用户决策」的提示分层
    expect(prompt).toContain('confirmDialog')
    // 选「稍后」后要留常驻提示：关闭态下整块字段收起，否则用户看不到「还没生效」
    expect(prompt).toContain('proxyRestartPending.value = !restarted')
    const section = proxySection()
    const pendingAt = section.indexOf("t('omp.proxyRestartPending')")
    const gateAt = section.indexOf('<template v-if="proxyDraft.enabled">')
    expect(pendingAt).toBeGreaterThanOrEqual(0)
    expect(pendingAt).toBeLessThan(gateAt)
  })

  it('新增词条中英双语齐备', () => {
    const keys = [
      'omp.proxyToggleHint',
      'omp.proxyTest',
      'omp.proxyTestOk',
      'omp.proxyTestFail',
      'omp.proxyHostRequired',
      'omp.proxySaved',
      'omp.proxyLoadFailed',
      'omp.proxyRestartTitle',
      'omp.proxyRestartMessage',
      'omp.proxyRestartNow',
      'omp.proxyRestartLater',
      'omp.proxyRestartPending',
    ]
    for (const key of keys) {
      expect(i18n.global.te(key), `${key} 未翻译`).toBeTruthy()
      expect(i18n.global.te(key), `${key} 仍是 key 本身`).not.toBe(key)
    }
  })
})