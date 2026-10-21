/**
 * 会话树的单行节点（**单行**，不含子节点）。
 *
 * 独立成 .ts 文件的原因：组件用 defineComponent + h 函数式写法表达「每行动作不同」的
 * 结构最直接，而 SFC 的同文件第二个 <script> 会与第一个的 import 处于同一作用域、
 * 标识符必然冲突。
 *
 * 关键约束：**不要在这里递归渲染 children**。omp 会话树近似线性链（深度≈条目数），
 * 递归组件实测 600 层即 RangeError: Maximum call stack size exceeded（Vue 挂载是同步
 * 递归）。层级由 SessionTreeView 用显式栈算成扁平的可见行列表，这里只按缩进量渲染单行。
 *
 * **缩进语义是「分叉层级」而非「树层级」**：只有父节点有多个子节点时子节点才多缩进
 * 一级，线性段不缩进。omp 的会话树是 user→assistant→user→… 的链，按树深度缩进会让
 * 700 条消息缩进到 1 万像素、正文被挤出可视区（实测用户截图即此现象）；按分叉层级
 * 缩进则最长会话也只缩「分叉次数」级（通常个位数）。
 */
import { defineComponent, h, type PropType, type VNode } from 'vue'
import { MyIcon, MyTag, MyTooltip } from '@/components/MyUI'
import { relativeTimeKey } from '@/stores/modules/omp-tasks'
import { i18n } from '@/languages'
import type { SessionTreeNodeView } from '@/services/omp/transcript'

/** 行内文本预览长度：DOM 文本用它截断（见下方注释） */
const TEXT_PREVIEW_CHARS = 60
/** 悬浮提示放宽到更长，但仍要有界——不能把整条消息正文塞进 title 属性 */
const TEXT_TITLE_CHARS = 200

export default defineComponent({
  name: 'SessionTreeRow',
  props: {
    node: { type: Object as PropType<SessionTreeNodeView>, required: true },
    /** 分叉层级（0 = 顶层；只在分叉点累加，线性段不增） */
    indent: { type: Number, required: true },
    /** 本节点是否为分叉点的备选之一（父节点有多个子节点）——决定是否显示路径标签 */
    atFork: { type: Boolean, required: true },
    collapsed: { type: Boolean, required: true },
    actingId: { type: String, required: true },
    busy: { type: Boolean, required: true },
    /** 该节点可跳回消息流（配对成功时由父级标出） */
    jumpable: { type: Boolean, required: true },
  },
  emits: ['toggle', 'branch', 'fork', 'jump'],
  setup(props, { emit }) {
    return (): VNode => {
      const node = props.node
      const hasChildren = node.children.length > 0
      const { key, n } = node.timestamp ? relativeTimeKey(node.timestamp / 1000) : { key: '', n: 0 }
      const time = key ? i18n.global.t(key, { n }) : ''
      // 预览必须截断：node.text 是整条消息正文（assistant 可达数十 KB～MB），
      // 直接把全文同时塞进文本节点与 title 属性，等于每条树行在 DOM 里存一份全文——
      // 视觉上却被 text-overflow: ellipsis 遮住，纯属白付内存与布局开销。
      const preview = node.text.slice(0, TEXT_PREVIEW_CHARS)
      const titleText = node.text.length > TEXT_TITLE_CHARS ? `${node.text.slice(0, TEXT_TITLE_CHARS)}…` : node.text

      return h(
        'div',
        {
          class: ['st-row', { 'is-active': node.active }],
          // 上限 8 级：即使异常数据造出极深的分叉，也不会把正文顶出面板
          style: { paddingLeft: `${Math.min(props.indent, 8) * 16 + 6}px` },
        },
        [
          // 折叠箭头：叶子占位对齐，保证各层文本左缘一致
          hasChildren
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'st-caret',
                  'aria-label': props.collapsed
                    ? i18n.global.t('omp.sessionTreeExpand')
                    : i18n.global.t('omp.sessionTreeCollapse'),
                  onClick: (event: MouseEvent) => {
                    event.stopPropagation()
                    emit('toggle', node)
                  },
                },
                [h(MyIcon, { name: props.collapsed ? 'Right' : 'ArrowDown' })],
              )
            : h('span', { class: 'st-caret st-caret--leaf' }),
          h(MyIcon, {
            name: node.role === 'user' ? 'User' : 'MagicStick',
            class: ['st-role-icon', node.role === 'user' ? 'is-user' : 'is-assistant'],
          }),
          h('span', { class: 'st-text', title: titleText }, preview || i18n.global.t('omp.sessionTreeEmptyNode')),
          time ? h('span', { class: 'st-time' }, time) : null,
          node.label ? h(MyTag, { size: 'small' }, () => node.label) : null,
          // 路径标签只在分叉点显示：线性段（父子各一个）整条都在活动路径上，
          // 每行都挂「当前路径」等于零信息量的噪声（实测用户截图满屏都是它）。
          props.atFork && node.active
            ? h(MyTag, { size: 'small', type: 'success' }, () => i18n.global.t('omp.sessionTreeCurrent'))
            : null,
          props.atFork && !node.active
            ? h(MyTag, { size: 'small', type: 'info' }, () => i18n.global.t('omp.sessionTreeOther'))
            : null,
          node.branchCount > 1
            ? h(
                MyTag,
                { size: 'small', type: 'warning' },
                () => i18n.global.t('omp.sessionTreeBranches', { n: node.branchCount }),
              )
            : null,
          // 占位撑开：本组件是 .ts 渲染函数、没有 scoped 属性，样式必须写在面板的
          // 全局段（scoped 段的 .st-flex 命中不到这里的元素）。直接内联最稳。
          h('span', { style: { flex: 1 } }),
          // 跳转：只有配对成功的节点才有（复用历史问题面板的配对结果）
          props.jumpable
            ? h(MyTooltip, { content: i18n.global.t('omp.jumpToQuestion'), placement: 'left' }, () =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'st-act',
                    'aria-label': `${i18n.global.t('omp.jumpToQuestion')}: ${preview}`,
                    onClick: () => emit('jump', node),
                  },
                  [h(MyIcon, { name: 'ArrowUp' })],
                ),
              )
            : null,
          h(MyTooltip, { content: i18n.global.t('omp.sessionTreeBranchAction'), placement: 'left' }, () =>
            h(
              'button',
              {
                type: 'button',
                class: 'st-act',
                disabled: props.busy || props.actingId === node.id,
                'aria-label': `${i18n.global.t('omp.sessionTreeBranchAction')}: ${preview}`,
                onClick: () => emit('branch', node),
              },
              [h(MyIcon, { name: props.actingId === node.id ? 'Loading' : 'Share', spin: props.actingId === node.id })],
            ),
          ),
          h(MyTooltip, { content: i18n.global.t('omp.sessionTreeForkAction'), placement: 'left' }, () =>
            h(
              'button',
              {
                type: 'button',
                class: 'st-act',
                disabled: props.busy || props.actingId === node.id,
                'aria-label': `${i18n.global.t('omp.sessionTreeForkAction')}: ${preview}`,
                onClick: () => emit('fork', node),
              },
              [
                h(MyIcon, {
                  name: props.actingId === node.id ? 'Loading' : 'CopyDocument',
                  spin: props.actingId === node.id,
                }),
              ],
            ),
          ),
        ],
      )
    }
  },
})
