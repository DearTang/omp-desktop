<script setup lang="ts">
/**
 * Coding Plan 通道登录向导的壳：套 `ZaiLoginPanel`（逻辑与样式都在那边）。
 *
 * 与 `ProviderLoginDialog` 的分工一致——壳只管对话框生命周期，面板才能被单独测
 * （MyDialog 把内容 teleport 到 body，挂壳的用例摸不到内部节点）。
 */
import { MyDialog } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import type { ZaiSite } from '@/composables/useZaiOauth'
import ZaiLoginPanel from './ZaiLoginPanel.vue'

defineOptions({ name: 'ZaiLoginDialog' })

const open = defineModel<boolean>({ default: false })
const props = defineProps<{
  /** 当前编辑的供应商 id：登录会话按它的账号档案落库 */
  providerId?: string
}>()
const emit = defineEmits<{
  granted: [apiKey: string, site: ZaiSite]
}>()

const { t } = useLocale()
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.zaiLoginTitle')"
    size="md"
    :dismissable="false"
    @update:model-value="open = $event"
  >
    <ZaiLoginPanel
      v-if="open"
      :open="open"
      :provider-id="props.providerId"
      @granted="(apiKey, site) => emit('granted', apiKey, site)"
    />
  </MyDialog>
</template>