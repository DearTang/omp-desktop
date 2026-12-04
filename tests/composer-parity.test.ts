import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const composer = read('src/views/workbench/components/ComposerBar.vue')
const workbench = read('src/views/workbench/index.vue')
const welcomeComposer = read('src/views/workbench/components/use-workbench-composer.ts')
const welcomeActions = read('src/views/workbench/components/use-workbench-welcome.ts')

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
    // 欢迎态与 / 菜单同构：@ 菜单打开时 aria 指向 @ listbox，否则仍是 slash listbox
    expect(workbench).toContain(':aria-expanded="slashVisible || welcomeFileMentionActive"')
    expect(workbench).toContain(':aria-controls="welcomeFileMentionActive ? welcomeFileListboxId : welcomeSlashListboxId"')
    expect(workbench).toContain(':aria-activedescendant="welcomeFileActiveOptionId ?? welcomeSlashActiveOptionId"')
    expect(workbench).toContain(':id="welcomeSlashListboxId"')
    expect(workbench).toContain(':id="welcomeFileListboxId"')
  })

  it('欢迎态接入 @ 文件引用补全，与 / 补全套同一只 composable 与菜单', () => {
    // 会话态与欢迎态必须共用 use-file-mentions / FileMentionMenu，不允许为欢迎页另写一套
    expect(composer).toContain("import { fileMentionListboxId, fileMentionOptionId, useFileMentions } from './use-file-mentions'")
    expect(composer).toContain("import FileMentionMenu from './FileMentionMenu.vue'")
    expect(welcomeComposer).toContain("import { fileMentionListboxId, fileMentionOptionId, useFileMentions } from './use-file-mentions'")
    expect(welcomeComposer).toContain('useFileMentions(welcomeDraft, currentProjectPath, welcomeCursor, welcomeRemoteScope)')
    expect(welcomeComposer).toContain('const welcomeFileMentionActive = computed(() => welcomeFileVisible.value && !slashVisible.value)')
    expect(workbench).toContain("import FileMentionMenu from './components/FileMentionMenu.vue'")
    expect(workbench).toContain('<FileMentionMenu')
    // 键盘优先级：slash 先消费，@ 菜单其次，都未命中才走发送（Enter 不会绕过菜单直接发送）
    expect(composer).toMatch(/if \(handleSlashKeydown\(event\)\) return[\s\S]*if \(handleFileMentionKeydown\(event\)\) return/)
    expect(welcomeActions).toMatch(/if \(handleSlashKeydown\(event\)\) return[\s\S]*if \(handleWelcomeFileKeydown\(event\)\) return/)
  })

  it('输入框底高只有一个来源：共享控件里的 --composer-min-height', () => {
    const shared = read('src/views/workbench/components/ComposerTextarea.vue')
    const tokens = read('src/styles/tokens.scss')

    expect(tokens).toContain('--composer-min-height: 110px')
    // autosize 把算出的高度写进行内 min-height，样式表压不住，必须 !important
    expect(shared).toContain('min-height: var(--composer-min-height) !important')

    // 规则必须落在非 scoped 块里：v1.47.7 起 MyTextArea 把消费方 class 落在最外层
    // 字段容器（.my-field），内层原生控件是 .my-textarea；class 经两层透传后元素上没有
    // 本组件的 data-v-*，scoped 块里以它作祖先的 :deep 选择器匹配不上。
    expect(shared).toMatch(
      /<style lang="scss">[\s\S]*?\.composer-textarea textarea\.my-textarea \{[\s\S]*?min-height: var\(--composer-min-height\) !important/,
    )
    expect(shared).not.toMatch(/:deep\([^)]*my-textarea[^)]*\)\s*\{[^}]*min-height: var\(--composer-min-height\)/)

    // 两处宿主都不许再私自定义底高：同特异度的两条规则只能靠打包顺序决胜负
    expect(composer).not.toMatch(/my-textarea[^)]*\)?\s*\{[^}]*min-height/)
    expect(workbench).not.toMatch(/my-textarea[^)]*\)?\s*\{[^}]*min-height/)
  })
})
