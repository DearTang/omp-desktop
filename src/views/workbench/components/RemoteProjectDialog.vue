<script setup lang="ts">
/**
 * 新建远程项目：选主机、填服务器目录、选应用类型，登记进项目表后切到该项目。
 *
 * 目录在保存时经后端解析成服务器上的绝对路径（同时验证可达）：远端会话头记录的
 * cwd 就是这个形态，登记项与它的会话才能落进同一个侧栏分组。
 * 校验信息显示在对应字段下方；表单弹窗不响应遮罩与 Esc，关闭只走「取消」。
 */
import { computed, ref, watch } from 'vue'
import { MyAlert, MyButton, MyDialog, MyIcon, MyInput, MyRadioGroup, MySelect, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { listRemoteHosts, resolveRemotePath, type RemoteHost } from '@/services/omp/remote-dev'
import { isRemotePathLike, remoteProjectKey, type RemoteBackend } from '@/services/omp/remote-projects'
import { brandIconOf } from '@/icons/brand'
import RemoteDirPicker from './RemoteDirPicker.vue'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; saved: [key: string]; manageHosts: [] }>()

const { t } = useLocale()
const projectsStore = useOmpProjectsStore()

const hosts = ref<RemoteHost[]>([])
const hostOptions = computed(() => hosts.value.map((host) => ({ label: host.name, value: host.id })))
const hostId = ref('')
const path = ref('')
const backend = ref<RemoteBackend>('omp')
const name = ref('')
const errors = ref<{ host?: string; path?: string }>({})
const dirPickerOpen = ref(false)
const saving = ref(false)

const backendOptions = [
  { label: 'omp', value: 'omp' },
  { label: 'Hermes', value: 'hermes' },
]

const backendHint = computed(() =>
  backend.value === 'hermes' ? t('omp.remoteDev.backendHermesHint') : t('omp.remoteDev.backendOmpHint'),
)
watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return
    hostId.value = ''
    path.value = ''
    backend.value = 'omp'
    name.value = ''
    errors.value = {}
    hosts.value = await listRemoteHosts().catch(() => [])
    // 只有一台主机时不必再点一次
    if (hosts.value.length === 1) hostId.value = hosts.value[0].id
  },
  // 挂载时就已打开（v-model 初值为 true）也要初始化，不能等下一次变化
  { immediate: true },
)

// 改了输入就撤掉对应字段的错误，不等用户再点一次「添加」才消失
watch([hostId, path], ([nextHost, nextPath], [prevHost, prevPath]) => {
  if (nextHost !== prevHost) errors.value.host = undefined
  if (nextPath !== prevPath) errors.value.path = undefined
})

function close(): void {
  emit('update:modelValue', false)
}

async function save(): Promise<void> {
  if (saving.value) return
  errors.value = {}
  const input = path.value.trim()
  if (!hostId.value) errors.value.host = t('omp.remoteDev.errHostRequired')
  if (!input) errors.value.path = t('omp.remoteDev.errPathRequired')
  else if (!isRemotePathLike(input)) errors.value.path = t('omp.remoteDev.errPathForm')
  if (errors.value.host || errors.value.path) return
  saving.value = true
  try {
    const workspace = await resolveRemotePath(hostId.value, input)
    const existed = projectsStore.remoteProjectOf(remoteProjectKey(hostId.value, workspace)) !== undefined
    const key = projectsStore.addRemoteProject({
      hostId: hostId.value,
      workspace,
      backend: backend.value,
      name: name.value,
    })
    toast(t(existed ? 'omp.remoteDev.exists' : 'omp.remoteDev.added', { name: projectsStore.projectNameOf(key) }), {
      type: 'success',
    })
    emit('saved', key)
    close()
  } catch (cause) {
    errors.value.path = cause instanceof Error ? cause.message : String(cause)
  } finally {
    saving.value = false
  }
}
</script>

<template>
    <MyDialog :model-value="modelValue" :title="t('omp.remoteDev.newProject')" width="520px" dismissable @update:model-value="emit('update:modelValue', $event)">
    <div class="remote-project-form">
      <div v-if="hosts.length === 0" class="field-empty">
        <MyAlert tone="warning" compact>{{ t('omp.remoteDev.noHosts') }}</MyAlert>
        <MyButton size="small" @click="emit('manageHosts')">{{ t('omp.remoteDev.goAddHost') }}</MyButton>
      </div>
      <fieldset class="remote-project-fields" :disabled="saving || hosts.length === 0">
        <div class="field-row">
          <span class="field-label">{{ t('omp.remoteDev.projectHost') }}</span>
          <MySelect
            v-model="hostId"
            :options="hostOptions"
            :aria-label="t('omp.remoteDev.projectHost')"
            :placeholder="t('omp.remoteDev.chooseProjectHost')"
          />
        </div>
        <p v-if="errors.host" class="field-error" role="alert">{{ errors.host }}</p>
        <div class="field-row">
          <span class="field-label">{{ t('omp.remoteDev.projectPath') }}</span>
          <MyInput v-model="path" :aria-label="t('omp.remoteDev.projectPath')" placeholder="~/projects/demo" />
          <MyButton :disabled="!hostId" @click="dirPickerOpen = true">{{ t('omp.remoteDev.browse') }}</MyButton>
        </div>
        <p v-if="errors.path" class="field-error" role="alert">{{ errors.path }}</p>
        <div class="field-row">
          <span class="field-label">{{ t('omp.remoteDev.backendLabel') }}</span>
          <MyRadioGroup
            :model-value="backend"
            :options="backendOptions"
            variant="button"
            :aria-label="t('omp.remoteDev.backendLabel')"
            @update:model-value="(value) => (backend = value === 'hermes' ? 'hermes' : 'omp')"
          />
        </div>
        <p class="field-hint">
          <MyIcon :name="brandIconOf(backend)" class="field-hint-icon" />
          <span>{{ backendHint }}</span>
        </p>
        <div class="field-row">
          <span class="field-label">{{ t('omp.remoteDev.displayName') }}</span>
          <MyInput v-model="name" :aria-label="t('omp.remoteDev.displayName')" :placeholder="t('omp.remoteDev.displayNamePlaceholder')" />
        </div>
      </fieldset>
    </div>
    <template #footer>
      <MyButton :disabled="saving" @click="close">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :loading="saving" :disabled="hosts.length === 0" @click="save">
        {{ t('omp.remoteDev.addAction') }}
      </MyButton>
    </template>
  </MyDialog>
  <RemoteDirPicker v-model="dirPickerOpen" :host-id="hostId" :initial-path="path" @select="path = $event" />
</template>

<style scoped lang="scss">
.remote-project-form {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.remote-project-fields {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.field-row {
  display: flex;
  align-items: center;
  gap: $space-4;
  margin-bottom: $space-3;

  > :nth-child(2) {
    flex: 1;
  }
}

.field-label {
  width: 110px;
  flex: none;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

/* 错误与说明缩进到控件左缘（与 110px 的标签等宽） */
.field-error,
.field-hint {
  margin: calc(-1 * $space-2) 0 $space-3 110px;
  font-size: $fs-sm;
}

.field-error {
  color: var(--danger);
}

.field-hint {
  display: flex;
  align-items: center;
  gap: $space-2;
  color: var(--text-secondary);
}

.field-hint-icon {
  flex-shrink: 0;
  font-size: 1.25em;
}

.field-empty {
  display: flex;
  align-items: center;
  gap: $space-3;

  > :first-child {
    flex: 1;
  }
}
</style>
