/**
 * 文件树与「拖进输入框」的纯逻辑单测。
 *
 * 覆盖三块不碰 UI 的逻辑：
 * 1. `file-reference.ts` 的引用拼装（三种来源 + 边界：空选区、含反引号、
 *    行号越界与颠倒）；
 * 2. `file-highlight.ts` 的语言映射（覆盖项目里常见的、以及刻意不支持的语言）；
 * 3. `use-text-drag.ts` 的载荷形状与事件名契约（拖拽手势本身要 DOM，
 *    在 omp-side-panel 的挂载测试里过，这里只锁数据结构）；
 * 4. `file-tree.ts` 的预览路径解析（主目录 / 附加目录 → 预览根与相对路径）。
 */
import { describe, expect, it } from 'vitest'
import {
  buildFileMention,
  buildSelectionMention,
  normalizeLineRange,
} from '@/services/omp/file-reference'
import { highlightLanguageOf } from '@/services/omp/file-highlight'
import { previewFileTarget } from '@/services/omp/file-tree'
import { buildDropText, INSERT_DRAFT_EVENT, insertDraftText, type DraftDropPayload } from '@/views/workbench/components/use-text-drag'

describe('文件引用拼装', () => {
  it('拖文件节点：与 @ 补全的回填格式一致（尾随空格）', () => {
    expect(buildFileMention('src/main.ts')).toBe('@src/main.ts ')
    // 目录同样可引用（omp 的 @ 支持目录）
    expect(buildFileMention('src/')).toBe('@src/ ')
  })

  it('拖划选：路径带行号锚，原文进代码围栏', () => {
    const text = buildSelectionMention('src/a.ts', 12, 14, 'const a = 1\nconst b = 2', 'typescript')
    expect(text).toBe('@src/a.ts#L12-L14\n```typescript\nconst a = 1\nconst b = 2\n```\n')
  })

  it('不传语言时围栏不带语言标注（omp 不要求语言标注）', () => {
    const text = buildSelectionMention('LICENSE', 1, 2, 'a\nb')
    expect(text).toBe('@LICENSE#L1-L2\n```\na\nb\n```\n')
  })

  it('单行划选不写区间（起止相同）', () => {
    const text = buildSelectionMention('src/a.ts', 7, 7, 'let x = 1', 'typescript')
    expect(text).toContain('#L7-L7')
    expect(text).toContain('```typescript')
  })

  it('选中内容自带三反引号时升级为四反引号围栏', () => {
    // 否则内层 ``` 会提前闭合围栏，行号锚后面的内容全漏进正文
    const text = buildSelectionMention('docs/x.md', 1, 3, 'a\n```js\nb\n```\nc', 'markdown')
    expect(text.startsWith('@docs/x.md#L1-L3\n````markdown\n')).toBe(true)
    expect(text.endsWith('\n````\n')).toBe(true)
  })

  it('空选区退化为整份引用（不产出空围栏）', () => {
    expect(buildSelectionMention('src/a.ts', 3, 5, '   \n  ')).toBe('@src/a.ts ')
  })

  it('行号区间归一：颠倒交换、越界夹紧、非有限值回落', () => {
    expect(normalizeLineRange(14, 12, 100)).toEqual({ start: 12, end: 14 })
    expect(normalizeLineRange(0, -5, 100)).toEqual({ start: 1, end: 1 })
    expect(normalizeLineRange(50, 200, 100)).toEqual({ start: 50, end: 100 })
    // 非有限值一律回落 1（Number.isFinite 对 NaN 与 ±Infinity 都是假）
    expect(normalizeLineRange(Number.NaN, Number.POSITIVE_INFINITY, 100)).toEqual({ start: 1, end: 1 })
  })
})

describe('预览语言映射', () => {
  it('项目内常见扩展名映射到已注册的 hljs 语言', () => {
    expect(highlightLanguageOf('a.ts')).toBe('typescript')
    expect(highlightLanguageOf('a.mjs')).toBe('javascript')
    expect(highlightLanguageOf('a.vue')).toBe('xml')
    expect(highlightLanguageOf('a.py')).toBe('python')
    expect(highlightLanguageOf('package.json')).toBe('json')
    expect(highlightLanguageOf('deploy.sh')).toBe('bash')
    expect(highlightLanguageOf('x.yml')).toBe('yaml')
    expect(highlightLanguageOf('README.md')).toBe('markdown')
    expect(highlightLanguageOf('main.rs')).toBe('rust')
    expect(highlightLanguageOf('Cargo.toml')).toBe('ini')
    expect(highlightLanguageOf('main.go')).toBe('go')
    expect(highlightLanguageOf('Main.java')).toBe('java')
    expect(highlightLanguageOf('a.c')).toBe('c')
    expect(highlightLanguageOf('a.cpp')).toBe('cpp')
    expect(highlightLanguageOf('a.cs')).toBe('csharp')
    expect(highlightLanguageOf('a.css')).toBe('css')
    expect(highlightLanguageOf('a.scss')).toBe('scss')
    expect(highlightLanguageOf('a.less')).toBe('less')
    expect(highlightLanguageOf('query.sql')).toBe('sql')
    expect(highlightLanguageOf('run.ps1')).toBe('powershell')
    expect(highlightLanguageOf('deploy/Dockerfile')).toBe('dockerfile')
    expect(highlightLanguageOf('Makefile')).toBe('makefile')
    expect(highlightLanguageOf('fix.patch')).toBe('diff')
    // Windows 路径同样取文件名
    expect(highlightLanguageOf('F:\\repo\\Dockerfile')).toBe('dockerfile')
  })

  it('未注册语言与无扩展名返回空串（纯文本渲染，不着色）', () => {
    expect(highlightLanguageOf('LICENSE')).toBe('')
    expect(highlightLanguageOf('a.png')).toBe('')
    expect(highlightLanguageOf('a.unknown')).toBe('')
  })
})

describe('预览路径解析（主目录 / 附加目录）', () => {
  const cwd = 'F:/work/demo'
  const extra = ['F:\\tmp']

  it('主目录内的绝对路径以主目录为根', () => {
    expect(previewFileTarget(cwd, extra, 'F:/work/demo/src/a.ts')).toEqual({
      root: cwd,
      path: 'src/a.ts',
    })
  })

  it('附加目录内的绝对路径以附加目录为根（吸收反斜杠与大小写差异）', () => {
    // 用户实际场景：F:/tmp 加为附加目录后双击 F:/tmp/wb-usage2.png
    expect(previewFileTarget(cwd, extra, 'f:\\TMP\\wb-usage2.png')).toEqual({
      root: 'F:\\tmp',
      path: 'wb-usage2.png',
    })
    expect(previewFileTarget(cwd, extra, 'F:/tmp/wb-usage2.png')).toEqual({
      root: 'F:\\tmp',
      path: 'wb-usage2.png',
    })
  })

  it('前缀相同但不是子目录不算命中', () => {
    // F:/tmp 不能把 F:/tmp2 吞掉，否则预览会拿错根读出「文件不存在」
    expect(previewFileTarget(cwd, ['F:/tmp'], 'F:/tmp2/a.png')).toBeNull()
  })

  it('相对路径以会话工作区为根；~ 与真正的越界路径返回 null', () => {
    expect(previewFileTarget(cwd, extra, 'src/a.ts')).toEqual({ root: cwd, path: 'src/a.ts' })
    expect(previewFileTarget(cwd, extra, '~/notes.md')).toBeNull()
    expect(previewFileTarget(cwd, extra, 'D:/elsewhere/a.png')).toBeNull()
  })
})

describe('拖拽载荷契约', () => {
  it('文件节点载荷只有 path', () => {
    const payload: DraftDropPayload = { path: 'src/a.ts' }
    expect(payload.startLine).toBeUndefined()
    expect(buildFileMention(payload.path)).toBe('@src/a.ts ')
  })

  it('划选载荷带行区间与文本，事件名与 use-text-drag 导出一致', () => {
    const payload: DraftDropPayload = {
      path: 'src/a.ts',
      startLine: 2,
      endLine: 4,
      text: 'x\ny\nz',
    }
    expect(INSERT_DRAFT_EVENT).toBe('omp:insert-draft')
    const text = buildSelectionMention(
      payload.path,
      payload.startLine!,
      payload.endLine!,
      payload.text ?? '',
      highlightLanguageOf(payload.path),
    )
    expect(text).toBe('@src/a.ts#L2-L4\n```typescript\nx\ny\nz\n```\n')
  })

  it('buildDropText：路径 / 目录 / 划选 / rawText 统一转成插入文本', () => {
    expect(buildDropText({ path: 'src/main.ts' })).toBe('@src/main.ts ')
    // 文件树拖文件夹：与文件同一语法（omp 的 @ 支持目录）
    expect(buildDropText({ path: 'docs' })).toBe('@docs ')
    expect(buildDropText({ path: 'src/a.ts', startLine: 2, endLine: 3, text: 'a\nb' })).toBe(
      '@src/a.ts#L2-L3\n```typescript\na\nb\n```\n',
    )
    expect(buildDropText({ path: '整段提示词', rawText: true })).toBe('整段提示词')
  })

  it('insertDraftText：按光标插入并回写新光标，越界与 null 光标有定义', () => {
    expect(insertDraftText('abc', '@x ', 1)).toEqual({ draft: 'a@x bc', caret: 4 })
    expect(insertDraftText('abc', '@x ', null)).toEqual({ draft: 'abc@x ', caret: 6 })
    expect(insertDraftText('abc', '@x ', 99)).toEqual({ draft: 'abc@x ', caret: 6 })
    expect(insertDraftText('abc', '@x ', -5)).toEqual({ draft: '@x abc', caret: 3 })
  })
})
