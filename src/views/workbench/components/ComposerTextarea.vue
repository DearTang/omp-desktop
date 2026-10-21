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
  非 scoped：composer-textarea 这个 class 经 ComposerTextarea → MyTextArea 两层
  inheritAttrs:false 的 v-bind="$attrs" 透传，最终落在 myui 渲染的
  div.el-textarea 上。实测该元素上只有 class、没有任何 data-v-* scope 属性
  （父组件的 scope id 到不了包内组件的根元素），所以下面那个 scoped 块里凡是
  以 .composer-textarea 作祖先的选择器都匹配不上、从未生效过。新规则一律写在这里。
-->
<style lang="scss">
/* 输入框底高：会话态与新建任务欢迎态共用 --composer-min-height，
   超出后仍按 autosize 继续长高（minRows 只决定初始下限，行内 min-height 才是真底）。
   必须 !important：autosize 会把按行数算出的高度写进行内 min-height，
   行内样式压过样式表，不用 !important 兜不住。
   放在这一处而不是两处宿主各写一份：两条同特异度的规则只能靠打包顺序决胜负，
   改一处忘一处就会两边不一样。 */
.composer-textarea .el-textarea__inner {
  min-height: var(--composer-min-height) !important;
}
</style>

<style scoped lang="scss">
.composer-textarea {
  width: 100%;
}

.composer-textarea :deep(.el-textarea__inner) {
  padding: 0;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: $fs-sm;
  line-height: 1.6;
  resize: none;
}

.composer-textarea :deep(.el-textarea__inner::placeholder) {
  color: var(--text-tertiary);
}

.composer-textarea :deep(.el-textarea__inner:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
</style>
