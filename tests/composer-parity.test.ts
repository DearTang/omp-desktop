import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const composer = read('src/views/workbench/components/ComposerBar.vue')
const workbench = read('src/views/workbench/index.vue')

describe('Composer 同构与斜杠命令语义', () => {
  it('欢迎态和会话态复用同一个输入控件', () => {
    const shared = read('src/views/workbench/components/ComposerTextarea.vue')

    expect(shared).toContain("import { MyTextArea } from '@/components/MyUI'")
    expect(shared).toContain('defineModel<string>')
    expect(shared).toContain('useTemplateRef')
    expect(shared).toContain('v-bind="$attrs"')
    expect(composer).toContain("import ComposerTextarea from './ComposerTextarea.vue'")
    expect(workbench).toContain("import ComposerTextarea from './components/ComposerTextarea.vue'")
    expect(composer).toContain('<ComposerTextarea')
    expect(workbench).toContain('<ComposerTextarea')
    expect(workbench).not.toContain('<textarea')
  })

  it('会话输入框公开 combobox/listbox 关系和当前活动项', () => {
    expect(composer).toContain('role="combobox"')
    expect(composer).toContain('aria-autocomplete="list"')
    // 任一补全菜单（/ 命令、@ 文件引用）打开都算展开；活动 listbox 随活动菜单切换
    expect(composer).toContain(':aria-expanded="slashVisible || fileMentionActive"')
    expect(composer).toContain(':aria-controls="fileMentionActive ? fileMentionListbox : slashListboxId"')
    expect(composer).toContain(':aria-activedescendant="fileMentionActiveOptionId ?? slashActiveOptionId"')
    expect(composer).toContain(':id="slashListboxId"')
    expect(composer).toContain(':aria-label="t(\'omp.inputPlaceholder\')"')
    expect(workbench).toContain('role="combobox"')
    expect(workbench).toContain(':aria-controls="welcomeSlashListboxId"')
    expect(workbench).toContain(':aria-activedescendant="welcomeSlashActiveOptionId"')
    expect(workbench).toContain(':id="welcomeSlashListboxId"')
  })

  it('输入框底高只有一个来源：共享控件里的 --composer-min-height', () => {
    const shared = read('src/views/workbench/components/ComposerTextarea.vue')
    const tokens = read('src/styles/tokens.scss')

    expect(tokens).toContain('--composer-min-height: 110px')
    // autosize 把算出的高度写进行内 min-height，样式表压不住，必须 !important
    expect(shared).toContain('min-height: var(--composer-min-height) !important')

    // 规则必须落在非 scoped 块里：composer-textarea 经两层 inheritAttrs:false 透传到
    // myui 的 div.el-textarea 上，该元素只有 class、没有 data-v-*，scoped 块里
    // 以它作祖先的 :deep 选择器匹配不上（实测整个 scoped 块从未生效）
    expect(shared).toMatch(
      /<style lang="scss">[\s\S]*?\.composer-textarea \.el-textarea__inner \{[\s\S]*?min-height: var\(--composer-min-height\) !important/,
    )
    expect(shared).not.toMatch(/:deep\(\.el-textarea__inner\)\s*\{[^}]*min-height: var\(--composer-min-height\)/)

    // 两处宿主都不许再私自定义底高：同特异度的两条规则只能靠打包顺序决胜负
    expect(composer).not.toMatch(/\.el-textarea__inner\)\s*\{[^}]*min-height/)
    expect(workbench).not.toMatch(/\.el-textarea__inner\)\s*\{[^}]*min-height/)
  })
})
