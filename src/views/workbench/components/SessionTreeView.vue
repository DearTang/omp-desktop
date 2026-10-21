<script setup lang="ts">
/**
 * 会话树的树形视图（纯展示，无请求、无动作实现）。
 *
 * 由历史问题面板在「树形」视图下渲染，数据与动作全部来自面板：
 * 面板已持有 `get_tree` 结果、三计数器与 branch/fork/busy 守卫，这里只负责
 * 把树拍成可见行并派发事件——避免两处各写一份请求与状态机（v1.16.0 与 v1.32.0
 * 两次出现「同一份能力两个入口」的根因）。
 *
 * 两条硬约束（都是踩过的坑）：
 * 1. **不递归渲染**：omp 会话树深度≈消息条数，递归组件实测 600 层即爆栈
 *    （Vue 挂载是同步递归）。这里用显式栈拍平成带缩进量的可见行列表。
 * 2. **缩进按分叉层级而非树深度**：线性段（父子各一个）不缩进，否则 700 条消息
 *    缩进到 1 万像素、正文被挤出可视区。
 */
import { computed } from 'vue'
import type { SessionTreeNodeView } from '@/services/omp/transcript'
import SessionTreeRow from './SessionTreeRow'

const props = defineProps<{
  nodes: SessionTreeNodeView[]
  collapsed: Set<string>
  actingId: string
  busy: boolean
  /** 可跳回消息流的节点 id 集合（由面板的配对结果给出；assistant 节点通常为空） */
  jumpableIds: Set<string>
}>()
const emit = defineEmits<{
  toggle: [node: SessionTreeNodeView]
  branch: [node: SessionTreeNodeView]
  fork: [node: SessionTreeNodeView]
  jump: [node: SessionTreeNodeView]
}>()

interface VisibleRow {
  node: SessionTreeNodeView
  /** 分叉层级：只有父节点有多个子节点时才 +1 */
  indent: number
  /** 父节点是分叉点（本行是其备选之一）——决定是否显示路径标签 */
  atFork: boolean
}

/**
 * 树 → 扁平可见行（显式栈迭代，**不递归**）。
 * 压栈时逆序保证同层按原顺序弹出（DFS 先序）。
 */
const visibleRows = computed<VisibleRow[]>(() => {
  const rows: VisibleRow[] = []
  const stack: VisibleRow[] = []
  for (let i = props.nodes.length - 1; i >= 0; i--) {
    stack.push({ node: props.nodes[i], indent: 0, atFork: false })
  }
  while (stack.length > 0) {
    const item = stack.pop() as VisibleRow
    rows.push(item)
    if (props.collapsed.has(item.node.id)) continue
    // 子节点是否要缩进：父节点分叉了才缩进一级（线性段不缩）
    const forks = item.node.children.length > 1
    for (let i = item.node.children.length - 1; i >= 0; i--) {
      stack.push({
        node: item.node.children[i],
        indent: forks ? item.indent + 1 : item.indent,
        atFork: forks,
      })
    }
  }
  return rows
})
</script>

<template>
  <div class="st-tree">
    <SessionTreeRow
      v-for="row in visibleRows"
      :key="row.node.id"
      :node="row.node"
      :indent="row.indent"
      :at-fork="row.atFork"
      :collapsed="collapsed.has(row.node.id)"
      :acting-id="actingId"
      :busy="busy"
      :jumpable="jumpableIds.has(row.node.id)"
      @toggle="(node) => emit('toggle', node)"
      @branch="(node) => emit('branch', node)"
      @fork="(node) => emit('fork', node)"
      @jump="(node) => emit('jump', node)"
    />
  </div>
</template>

<style scoped lang="scss">
.st-tree {
  display: flex;
  flex-direction: column;
}
</style>

<style>
/* SessionTreeRow 是 render-function 组件，输出不带父 scoped 属性 —— 行样式放全局段。
   .st-flex 已在 SessionTreeRow 里改成内联，这里只保留行与按钮的观感。 */
.st-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 3px 6px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--text-secondary);
}

.st-row.is-active {
  color: var(--text-primary);
  background: color-mix(in oklab, var(--accent) 8%, transparent);
}

.st-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    background: var(--surface-translucent-hover);
  }
}

.st-caret--leaf {
  cursor: default;
  pointer-events: none;
}

.st-role-icon {
  flex-shrink: 0;
  font-size: 13px;
}

.st-role-icon.is-user {
  color: var(--accent);
}

.st-role-icon.is-assistant {
  color: var(--text-tertiary);
}

/* 文本占满剩余宽度并省略：缩进已由行内 padding-left 承担，这里只需能收缩 */
.st-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.st-time {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-disabled);
}

.st-act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--accent);
    background: var(--surface-translucent-hover);
  }

  &:disabled {
    opacity: 0.45;
    cursor: default;
  }
}
</style>
