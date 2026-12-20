<script setup lang="ts">
/**
 * MySelect 包装：myui 的 MySelect 直接把选项 value 原样传给 reka-ui 的 ComboboxItem，
 * 而 reka-ui 对 value === '' 的选项直接抛错（「A <ComboboxItem /> must have a value
 * prop that is not an empty string」）。项目里「全部 / 自动 / 默认」这类占位选项
 * 普遍用 value: '' 表示，打开下拉即触发 Vue 组件异常。
 *
 * 这里把空串选项映射成内部哨兵值，事件回来时还原成 ''；没有空值选项时不做任何
 * 映射（未选择时的 placeholder 行为不变）。其余 props / attrs / slots / expose 透传。
 */
import { computed, ref } from 'vue'
import { MySelect as MyUiSelect } from 'myui'
import type { MySelectProps, SelectGroup, SelectOption } from 'myui'

// 用对象当哨兵：reka-ui 的 ComboboxInput 对对象 modelValue 走「显示空文本」分支，
// 字符串哨兵会被原样塞进输入框（打开下拉时框内出现 `__myui_select_empty_option__`）。
// 同一引用用于选项与 modelValue，MySelect 内部的 === 比较才能命中选中态与 label。
const EMPTY_SENTINEL: Record<string, unknown> = Object.freeze({ __myuiEmptyOption: true })

type SelectModelValue = MySelectProps['modelValue']

const props = defineProps<{
  modelValue?: SelectModelValue
  options?: SelectOption[]
  groups?: SelectGroup[]
  optionProps?: { label?: string; value?: string; disabled?: string }
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: unknown): void
  (e: 'change', value: unknown): void
}>()

const valueKey = computed(() => props.optionProps?.value || 'value')

function rawValueOf(option: SelectOption): unknown {
  const record = option as unknown as Record<string, unknown>
  return record[valueKey.value]
}

const hasEmptyOption = computed(() => {
  const lists = props.groups
    ? props.groups.map((group) => group.options)
    : props.options
      ? [props.options]
      : []
  return lists.some((list) => list.some((option) => rawValueOf(option) === ''))
})

function mapOptions(list: SelectOption[] | undefined): SelectOption[] | undefined {
  if (!list) return list
  return list.map((option) => {
    if (rawValueOf(option) !== '') return option
    const record = option as unknown as Record<string, unknown>
    return { ...record, [valueKey.value]: EMPTY_SENTINEL } as unknown as SelectOption
  })
}

const mappedOptions = computed(() => (hasEmptyOption.value ? mapOptions(props.options) : props.options))
const mappedGroups = computed(() =>
  hasEmptyOption.value && props.groups
    ? props.groups.map((group) => ({ ...group, options: mapOptions(group.options) ?? [] }))
    : props.groups,
)

function mapOutgoing(value: unknown): unknown {
  if (!hasEmptyOption.value) return value
  if (Array.isArray(value)) return value.map((item) => (item === EMPTY_SENTINEL ? '' : item))
  return value === EMPTY_SENTINEL ? '' : value
}

function mapIncoming(value: SelectModelValue): SelectModelValue {
  if (!hasEmptyOption.value) return value
  if (Array.isArray(value)) return value.map((item) => (item === '' ? EMPTY_SENTINEL : item))
  return value === '' ? EMPTY_SENTINEL : value
}

const mappedModelValue = computed<SelectModelValue>(() => mapIncoming(props.modelValue))

function onUpdate(value: unknown): void {
  emit('update:modelValue', mapOutgoing(value))
}

function onChange(value: unknown): void {
  emit('change', mapOutgoing(value))
}

const inner = ref<{ focus: () => void; blur: () => void } | null>(null)
defineExpose({
  focus: () => inner.value?.focus(),
  blur: () => inner.value?.blur(),
})
</script>

<template>
  <MyUiSelect
    ref="inner"
    :model-value="mappedModelValue"
    :options="mappedOptions"
    :groups="mappedGroups"
    :option-props="optionProps"
    @update:model-value="onUpdate"
    @change="onChange"
  >
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps ?? {}" />
    </template>
  </MyUiSelect>
</template>
