<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyInput, MyButton } from '@/components/MyUI'
import { canInvokeCommands, isTauriRuntime } from '@/api/omp/bridge'
import { openProjectPreview, readImageFile } from '@/api/omp/commands'
import { isPrivatePreviewUrl } from '@/utils/preview-url'
import AppImageViewer from '@/components/AppImageViewer.vue'

const props = defineProps<{
  url: string
  screenshotPath: string
}>()
const emit = defineEmits<{ 'update:url': [url: string] }>()
const { t } = useLocale()
const desktop = isTauriRuntime() && canInvokeCommands()
const draftUrl = ref(props.url)
const screenshot = ref('')
const loading = ref(false)
const opening = ref(false)
const error = ref('')
const viewerOpen = ref(false)
const previewTrigger = ref<HTMLElement | null>(null)
let generation = 0

function enlarge(event: MouseEvent): void {
  previewTrigger.value = event.currentTarget as HTMLElement
  viewerOpen.value = true
}

const canOpen = computed(() => desktop && isPrivatePreviewUrl(draftUrl.value))

async function loadScreenshot(): Promise<void> {
  const current = ++generation
  error.value = ''
  if (!props.screenshotPath || !desktop) {
    screenshot.value = ''
    loading.value = false
    return
  }
  loading.value = true
  try {
    const image = await readImageFile(props.screenshotPath)
    if (current === generation) screenshot.value = `data:${image.mimeType};base64,${image.data}`
  } catch (reason) {
    if (current === generation) {
      screenshot.value = ''
      error.value = reason instanceof Error ? reason.message : String(reason)
    }
  } finally {
    if (current === generation) loading.value = false
  }
}

async function open(): Promise<void> {
  if (!canOpen.value || opening.value) return
  const url = draftUrl.value.trim()
  opening.value = true
  error.value = ''
  try {
    await openProjectPreview(url)
    emit('update:url', url)
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    opening.value = false
  }
}

watch(() => props.url, (url) => { draftUrl.value = url })
watch(() => props.screenshotPath, () => { void loadScreenshot() }, { immediate: true })
onBeforeUnmount(() => { generation += 1 })
</script>

<template>
  <section class="browser-preview" :aria-label="t('omp.browserPreviewTitle')">
    <header class="preview-head">
      <div>
        <h3>{{ t('omp.browserPreviewTitle') }}</h3>
        <p>{{ t('omp.browserPreviewDesc') }}</p>
      </div>
      <MyIcon name="Globe" />
    </header>
    <form class="preview-url-row" @submit.prevent="open">
      <MyInput
        v-model="draftUrl"
        :placeholder="t('omp.browserPreviewPlaceholder')"
        :aria-label="t('omp.browserPreviewUrl')"
        :disabled="!desktop"
      />
      <MyButton variant="primary" native-type="submit" :loading="opening" :disabled="!canOpen">
        {{ t('omp.browserPreviewOpen') }}
      </MyButton>
    </form>
    <p v-if="!desktop" class="preview-note">{{ t('omp.browserPreviewDesktopOnly') }}</p>
    <p v-else class="preview-note">{{ t('omp.browserPreviewPrivateOnly') }}</p>
    <p v-if="error" class="preview-error" role="alert">{{ error }}</p>

    <div class="preview-shot-head">
      <h4>{{ t('omp.browserPreviewScreenshot') }}</h4>
      <MyButton v-if="screenshotPath && desktop" size="small" :loading="loading" @click="loadScreenshot">
        {{ t('common.refresh') }}
      </MyButton>
    </div>
    <div v-if="loading" class="preview-shot-state" role="status">
      <MyIcon name="Loading" class="is-spin" /> {{ t('omp.browserPreviewLoading') }}
    </div>
    <button
      v-else-if="screenshot"
      type="button"
      class="preview-shot-button"
      :title="t('omp.browserPreviewEnlarge')"
      :aria-label="t('omp.browserPreviewEnlarge')"
      @click="enlarge"
    >
      <img class="preview-shot" :src="screenshot" :alt="t('omp.browserPreviewScreenshotAlt')" />
    </button>
    <div v-else class="preview-shot-state">
      <MyIcon name="Image" />
      <p>{{ t('omp.browserPreviewNoScreenshot') }}</p>
    </div>
    <AppImageViewer
      v-if="viewerOpen && screenshot"
      :urls="[screenshot]"
      :opener="previewTrigger"
      @close="viewerOpen = false"
    />
  </section>
</template>

<style scoped lang="scss">
.browser-preview {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  height: 100%;
  min-height: 0;
  padding: $space-4;
  overflow-y: auto;
}
.preview-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $space-3;
  color: var(--text-tertiary);
  h3, h4, p { margin: 0; }
  h3 { color: var(--text-primary); font-size: $fs-md; }
  p { margin-top: $space-1; font-size: $fs-xs; line-height: 1.5; }
}
.preview-url-row {
  display: flex;
  gap: $space-2;
  align-items: center;
}
.preview-note, .preview-error {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
}
.preview-note { color: var(--text-tertiary); }
.preview-error { color: var(--el-color-danger); }
.preview-shot-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: $space-3;
  border-top: 1px solid var(--border-light);
  h4 { margin: 0; font-size: $fs-sm; }
}
.preview-shot-state {
  display: flex;
  flex: 1;
  min-height: 160px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  p { margin: 0; }
}
.preview-shot-button {
  display: block;
  padding: 0;
  border: 0;
  border-radius: $radius-md;
  background: transparent;
  cursor: zoom-in;
  &:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
}
.preview-shot {
  display: block;
  width: 100%;
  height: auto;
  border: 1px solid var(--border-light);
  border-radius: $radius-md;
  background: var(--bg-secondary);
}
</style>
