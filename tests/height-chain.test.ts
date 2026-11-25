import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 高度链契约：项目文件树与消息流底部让位（用户 2026-11-21 两次反馈）。
 *
 * 背景：副窗「项目文件」tab 与双栏态消息流都依赖一条
 * 「外层 flex 容器 → 内层 flex 项 → 滚动容器」的高度链。这条链上任何一环
 * 少了声明，症状都不是报错而是**静默失效**：树停在 420px 或内容溢出被裁、
 * 消息滚不到底。早前实测过三条书写路径（`:deep(...)` / 裸类名 / 裸 `:global()`）
 * 都因 scoped-CSS 的作用域合并规则静默失效，所以这里逐条钉住写法本身。
 *
 * 守护四件事：
 *  1. myui 的树体（.my-tree__body）max-height:420px 必须被覆盖，
 *     且必须用 `html` 前缀的 `:global()` 双类名写法（唯一压得过的权重路径）；
 *  2. 树体与外壳都要 min-height:0 —— flex 项默认 min-height:auto 等于
 *     「不许矮于内容高度」，少了它目录一多树就拒绝收缩；
 *  3. 副窗文件树外层必须是 flex column + overflow:hidden：
 *     block 容器里子元素按内容自然长高，父级裁掉的部分只是看不见，
 *     高度链在中间断掉（实测 file-tree clientHeight 停在 1651px）；
 *  4. 双栏态 .session-stream 的 padding-bottom 必须是 0：
 *     输入卡是 position:absolute 不占布局高度，让位只由 .message-list 的
 *     padding-bottom 一处负责。两层各让一次会把可视区从底部多挤掉一份，
 *     滚到底时最后一条消息被 overflow-y:auto 裁掉（实测超出 28px）。
 */
const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const FILE_TREE = 'src/views/workbench/components/FileTreePanel.vue'
const SIDE_PANEL = 'src/views/workbench/components/TaskSidePanel.vue'
const WORKBENCH = 'src/views/workbench/index.vue'

/** 取 <style> 段：断言只针对样式声明，不针对注释（注释里会提到失效路径的写法） */
const styleOf = (src: string) => src.slice(src.lastIndexOf('<style'))

describe('高度链 · 项目文件树（副窗「项目文件」tab）', () => {
  it('myui 的 max-height:420px 用 html 前缀 :global 双类名覆盖（唯一压得过的写法）', () => {
    const src = styleOf(read(FILE_TREE))
    // 不写「不许用 :deep()」的否定断言：解释失效路径的那段注释本身就在
    // 样式段内（SCSS 注释贴在规则上方），文本匹配无法区分「声明」与「提及」。
    // 真正要守的是下面三条正向契约——权重路径一旦写错，它们立刻挂。
    // 用库自己的外壳类 .my-tree 作祖先、叠上树体类 .my-tree__body 把权重抬到 (0,2,0)，
    // 再靠 html 前缀的 type 计数稳压成 (0,2,1)，否则压不过 myui 的 (0,2,0)。
    // v1.47.x 起 MyTree 换 Reka 内核，DOM 分两层（.my-tree 外壳 > .my-tree__body 树体），
    // EP 时代的 .el-tree 已不存在——原 `html .el-tree.my-tree__body` 写法整条落空。
    expect(src).toMatch(/:global\(html \.my-tree \.my-tree__body\)\s*\{[^}]*max-height:\s*none;/)
    expect(src).toMatch(/:global\(html \.my-tree \.my-tree__body\)\s*\{[^}]*flex:\s*1 1 auto;/)
    expect(src).toMatch(/:global\(html \.my-tree \.my-tree__body\)\s*\{[^}]*min-height:\s*0;/)
    // 外壳 .my-tree 同样要 flex + min-height:0，否则中间的壳不拉伸
    expect(src).toMatch(/:global\(html \.my-tree\)\s*\{[^}]*flex:\s*1 1 auto;/)
  })

  it('树体与外壳都带 min-height:0（flex 项默认 auto 会让树拒绝收缩）', () => {
    const src = styleOf(read(FILE_TREE))
    expect(src).toMatch(/:global\(html \.my-tree \.my-tree__body\)\s*\{[^}]*min-height:\s*0;/)
    expect(src).toMatch(/:global\(html \.my-tree\)\s*\{[^}]*min-height:\s*0;/)
  })

  it('副窗文件树外层是 flex column + overflow:hidden（高度链的收口点）', () => {
    const src = read(SIDE_PANEL)
    const block = src.slice(src.indexOf('.side-files-tree {'), src.indexOf('.side-files-view {'))
    expect(block).toMatch(/display:\s*flex;/)
    expect(block).toMatch(/flex-direction:\s*column;/)
    expect(block).toMatch(/overflow:\s*hidden;/)
    // min-height:0 与 flex:1 1 auto 是收缩的前提，一并钉住
    expect(block).toMatch(/min-height:\s*0;/)
    expect(block).toMatch(/flex:\s*1 1 auto;/)
    // 不得退回 height:100%：block 容器下子元素按内容自然长高，高度链断在中间
    expect(block).not.toMatch(/height:\s*100%;/)
  })

  it('预览面板（同 tab 轮换）不受影响，仍是自持滚动的 flex 项', () => {
    const src = read(SIDE_PANEL)
    const block = src.slice(src.indexOf('.side-files-view {'), src.indexOf('.side-pane {'))
    expect(block).toMatch(/flex:\s*1 1 auto;/)
    expect(block).toMatch(/min-height:\s*0;/)
  })
})

describe('高度链 · 双栏态消息流底部让位', () => {
  it('side-open 的 .session-stream 底部不让位（只由 .message-list 负责）', () => {
    const src = read(WORKBENCH)
    const block = src.slice(
      src.indexOf('.workbench-content-frame.side-open .session-stream {'),
      src.indexOf('}', src.indexOf('padding: $space-2', src.indexOf('.side-open .session-stream {'))),
    )
    // 输入卡是 absolute 不占布局高度：两层各让一次会让最后一条消息被裁掉
    expect(block).not.toMatch(/padding-bottom:\s*var\(--composer-h/)
    expect(block).not.toMatch(/padding:\s*\$space-2 \$space-2 var\(--composer-h/)
    expect(block).toMatch(/padding:\s*\$space-2 \$space-2 0 \$space-2;/)
  })

  it('--composer-h 仍定义在 .session-stream 上（三个消费方都读它）', () => {
    const src = read(WORKBENCH)
    // 变量由模板内联 style 挂载，这里只确认 side-open 档没把它删掉
    expect(src).toMatch(/\.workbench-content-frame\.side-open \.session-stream \{[\s\S]{0,400}?--stream-pad-right:/)
    // .message-list 的 padding-bottom 仍引用该变量做唯一一处让位。
    // 跨度放到 900：该块前半是滚动条槽位的长注释，到 calc( 有 786 字符。
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).toMatch(/\.message-list \{[\s\S]{0,900}?calc\(var\(--composer-h/)
  })
})
