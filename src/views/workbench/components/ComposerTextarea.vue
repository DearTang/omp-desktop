<script setup lang="ts">
import { useTemplateRef } from 'vue'
import { MyTextArea } from '@/components/MyUI'

defineOptions({ name: 'ComposerTextarea', inheritAttrs: false })

interface Props {
  autosize?: { minRows: number; maxRows: number }
  placeholder?: string
  disabled?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  autosize: () => ({ minRows: 2, maxRows: 14 }),
  placeholder: '',
  disabled: false,
})
const model = defineModel<string>({ required: true })
const inputRef = useTemplateRef<InstanceType<typeof MyTextArea>>('input')

/**
 * 写回光标位置。补全回填 `draft` 是**异步**的（v-model → 父组件 → 再下发），
 * 必须在 nextTick 之后调用，否则会被 autosize/重渲染重置到末尾。
 * $el 是 MyFieldShell 的根，真正的 textarea 在它内部（ElInput 不暴露 DOM 引用）。
 */
function setCaret(position: number): void {
  const root = (inputRef.value as unknown as { $el?: HTMLElement } | null)?.$el
  const textarea = root?.querySelector('textarea')
  if (!textarea) return
  textarea.focus()
  textarea.setSelectionRange(position, position)
}

defineExpose({
  focus: () => (inputRef.value as unknown as { focus?: () => void } | null)?.focus?.(),
  setCaret,
})
</script>

<template>
  <MyTextArea
    ref="input"
    v-model="model"
    class="composer-textarea"
    bare
    :autosize="props.autosize"
    :placeholder="props.placeholder"
    :disabled="props.disabled"
    v-bind="$attrs"
  />
</template>

<!--
  v1.47.7 起 MyTextArea 把消费方 class 落在**最外层字段容器**（MyFieldShell 的 .my-field），
  内层原生控件是 .my-textarea。EP 时代的 div.el-textarea / .el-textarea__inner 已不存在，
  那些规则从未生效过（自绘改写后一直失效）。
  非 scoped：class 经 ComposerTextarea → MyTextArea 两层透传，元素上没有父组件的 data-v。
-->
<style lang="scss">
/* 输入框底高：会话态与新建任务欢迎态共用 --composer-min-height，
   超出后仍按 autosize 继续长高（minRows 只决定初始下限，行内 min-height 才是真底）。
   必须 !important：autosize 会把按行数算出的高度写进行内 min-height，
   行内样式压过样式表，不用 !important 兜不住。 */
.composer-textarea textarea.my-textarea {
  min-height: var(--composer-min-height) !important;
  padding: 0;
  border: 0;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: $fs-sm;
  line-height: 1.6;
  resize: none;
  /* 清掉 myui 自带的 1px 内描边（静态灰框 / 聚焦 accent 框）：
     输入区只保留外层卡片那一条边框，否则聚焦时灰+青+外框三层线并存。
     hover/focus 必须各写一条——库内规则带 [data-v] + 伪类，特异性高于本行。 */
  box-shadow: none;
}

.composer-textarea textarea.my-textarea:hover,
.composer-textarea textarea.my-textarea:focus {
  box-shadow: none;
}

.composer-textarea textarea.my-textarea::placeholder {
  color: var(--text-tertiary);
}
</style>

<style scoped lang="scss">
/* class 落 .my-field 根，宽度规则用 :deep 穿透到组件内部 */
.composer-textarea {
  width: 100%;
}
</style>
