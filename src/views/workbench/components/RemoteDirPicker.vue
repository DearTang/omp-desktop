<script setup lang="ts">
/** 远端目录选择：与 ZCode 一样浏览目标设备，而不是手填本机路径。 */
import { computed, ref, watch } from 'vue'
import { MyAlert, MyButton, MyDialog, MyIcon, MyInput, MyToggle } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { listRemoteDirs, type RemoteDirEntry } from '@/services/omp/remote-dev'

const props = defineProps<{ modelValue: boolean; hostId: string; initialPath?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; select: [path: string] }>()

const { t } = useLocale()
const path = ref('~')
const entries = ref<RemoteDirEntry[]>([])
const loading = ref(false)
const error = ref('')
const showHidden = ref(false)
let requestSeq = 0

const parentPath = computed(() => {
  const value = path.value.replace(/\/+$/, '')
  if (!value || value === '~' || value === '/') return ''
  const index = value.lastIndexOf('/')
  if (index < 0) return ''
  return index === 0 ? '/' : value.slice(0, index)
})

async function load(): Promise<void> {
  if (!props.hostId) return
  const seq = ++requestSeq
  loading.value = true
  error.value = ''
  try {
    const result = await listRemoteDirs(props.hostId, path.value)
    if (seq !== requestSeq) return
    entries.value = showHidden.value ? result : result.filter((entry) => !entry.name.startsWith('.'))
  } catch (cause) {
    if (seq !== requestSeq) return
    entries.value = []
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function go(next: string): void {
  const value = next.trim()
  if (!value) return
  path.value = value === '/' ? '/' : value.replace(/\/+$/, '')
  void load()
}

function choose(): void {
  emit('select', path.value)
  emit('update:modelValue', false)
}

watch(
  () => [props.modelValue, props.hostId] as const,
  ([open]) => {
    if (!open) return
    path.value = props.initialPath || '~'
    void load()
  },
)
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.remoteDev.chooseDirTitle')"
    width="560px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="remote-dir-picker">
      <div class="dir-toolbar">
        <MyButton size="small" :disabled="!parentPath || loading" @click="go(parentPath)">
          <MyIcon name="Back" />
        </MyButton>
        <MyInput v-model="path" aria-label="Path" @keyup.enter="go(path)" />
        <MyButton size="small" :loading="loading" @click="go(path)">{{ t('omp.remoteDev.go') }}</MyButton>
      </div>
      <label class="dir-hidden">
        <MyToggle v-model="showHidden" @update:model-value="load" />
        <span>{{ t('omp.remoteDev.showHidden') }}</span>
      </label>
      <MyAlert v-if="error" tone="warning" compact>{{ error }}</MyAlert>
      <div class="dir-list" :aria-busy="loading">
        <button
          v-for="entry in entries.filter((item) => item.isDir)"
          :key="entry.path"
          type="button"
          class="dir-row"
          @dblclick="go(entry.path)"
          @click="path = entry.path"
        >
          <MyIcon name="FolderOpened" />
          <span>{{ entry.name }}</span>
        </button>
        <p v-if="!loading && !error && !entries.some((item) => item.isDir)" class="dir-empty">
          {{ t('omp.remoteDev.noDirs') }}
        </p>
      </div>
    </div>
    <template #footer>
      <MyButton @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :disabled="loading || !!error" @click="choose">
        {{ t('omp.remoteDev.chooseHere') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.remote-dir-picker { display: flex; flex-direction: column; gap: $space-3; }
.dir-toolbar { display: flex; align-items: center; gap: $space-2; }
.dir-hidden { display: flex; align-items: center; gap: $space-2; font-size: $fs-sm; }
.dir-list { min-height: 240px; max-height: 360px; overflow: auto; border: 1px solid var(--border-color); border-radius: $radius-md; }
.dir-row { display: flex; align-items: center; gap: $space-2; width: 100%; padding: $space-2 $space-3; border: 0; background: transparent; color: var(--text-primary); cursor: pointer; &:hover { background: var(--fill-hover); } }
.dir-empty { padding: $space-5; text-align: center; color: var(--text-secondary); }
</style>
