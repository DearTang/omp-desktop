<script setup lang="ts">
/** 远程设备管理：主机配置只存本机，Hermes 与 omp 共用设备列表。 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  MyAlert, MyButton, MyDialog, MyIcon, MyInput, MySelect, confirmDialog, toast,
} from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import {
  attachHermesGateway, detachHermesGateway, fingerprintRemoteHost, importSshConfig, listRemoteHosts,
  probeRemoteHost, removeRemoteHost, saveRemoteHost, trustRemoteHost,
  type HermesAttachment, type RemoteFingerprint, type RemoteHost, type RemoteProbe,
} from '@/services/omp/remote-dev'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { isTauriRuntime } from '@/api/omp/bridge'

defineOptions({ name: 'RemoteHostsPanel' })
const projectsStore = useOmpProjectsStore()
const { t } = useLocale()
const hosts = ref<RemoteHost[]>([])
const loadError = ref('')
const editing = ref(false)
const form = ref<RemoteHost>({ id: '', name: '', host: '', port: 22 })
const saving = ref(false)
const probing = ref(false)
const probe = ref<RemoteProbe | null>(null)
const sshHosts = ref<Awaited<ReturnType<typeof importSshConfig>>>([])
const attachment = ref<HermesAttachment | null>(null)
const connecting = ref(false)
const fingerprintOpen = ref(false)
const fingerprintData = ref<RemoteFingerprint | null>(null)
const fingerprintLoading = ref(false)
const trusting = ref(false)
const hostOptions = computed(() => hosts.value.map((host) => ({ label: host.name, value: host.id })))
const selectedHermesHostId = ref('')
let connectSeq = 0
let disposed = false

async function refresh(): Promise<void> {
  try {
    hosts.value = await listRemoteHosts()
    loadError.value = ''
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error)
  }
}

function edit(host?: RemoteHost): void {
  form.value = host ? { ...host } : { id: `host-${Date.now().toString(36)}`, name: '', host: '', port: 22 }
  probe.value = null
  editing.value = true
}

async function save(): Promise<void> {
  saving.value = true
  try {
    await saveRemoteHost(form.value)
    editing.value = false
    await refresh()
    toast(t('omp.remoteDev.saved'), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  } finally {
    saving.value = false
  }
}

async function probeHost(): Promise<void> {
  if (!form.value.id) return
  probing.value = true
  const snapshot = { ...form.value }
  try {
    await saveRemoteHost(snapshot)
    await refresh()
    probe.value = await probeRemoteHost(snapshot.id)
  } catch (error) {
    probe.value = { stage: 'save', ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    probing.value = false
  }
}

async function openFingerprint(): Promise<void> {
  if (!form.value.id) return
  fingerprintLoading.value = true
  try {
    // 与探测同一前置条件：后端按 id 读主机配置，所以先把当前表单落盘
    await saveRemoteHost({ ...form.value })
    await refresh()
    fingerprintData.value = await fingerprintRemoteHost(form.value.id)
    fingerprintOpen.value = true
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  } finally {
    fingerprintLoading.value = false
  }
}

async function trustFingerprints(): Promise<void> {
  const data = fingerprintData.value
  if (!data || !form.value.id) return
  trusting.value = true
  try {
    await trustRemoteHost(form.value.id, data.keys.map((key) => key.fingerprint))
    fingerprintOpen.value = false
    toast(t('omp.remoteDev.fingerprintTrusted'), { type: 'success' })
    await probeHost()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  } finally {
    trusting.value = false
  }
}

async function remove(host: RemoteHost): Promise<void> {
  // 先数再问：这个主机下的远程项目随连接配置一起移除，确认框里要写明
  const projectCount = projectsStore.remoteProjectKeysOfHost(host.id).length
  const ok = await confirmDialog({
    title: t('omp.remoteDev.removeTitle'),
    message: projectCount
      ? t('omp.remoteDev.removeMessageWithProjects', { name: host.name, n: projectCount })
      : t('omp.remoteDev.removeMessage', { name: host.name }),
    type: 'warning',
  })
  if (!ok) return
  try {
    await removeRemoteHost(host.id)
    projectsStore.removeRemoteProjectsOfHost(host.id)
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  }
}

async function chooseSsh(alias: string): Promise<void> {
  const item = sshHosts.value.find((host) => host.alias === alias)
  if (!item) return
  form.value = {
    ...form.value,
    host: item.host,
    user: item.user,
    port: item.port || 22,
    identityFile: item.identityFile,
  }
}

async function connectHermes(): Promise<void> {
  if (attachment.value) {
    try {
      await detachHermesGateway(attachment.value.tunnelId)
      attachment.value = null
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
    }
    return
  }
  if (connecting.value) return
  const seq = ++connectSeq
  connecting.value = true
  try {
    const next = await attachHermesGateway(selectedHermesHostId.value || undefined)
    if (disposed || seq !== connectSeq) {
      await detachHermesGateway(next.tunnelId).catch(() => undefined)
      return
    }
    attachment.value = next
    toast(t('omp.remoteDev.hermesConnected'), { type: 'success' })
  } catch (error) {
    if (!disposed && seq === connectSeq) toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
  } finally {
    if (seq === connectSeq) connecting.value = false
  }
}

onMounted(async () => {
  await refresh()
  selectedHermesHostId.value = hosts.value[0]?.id ?? ''
  sshHosts.value = await importSshConfig().catch(() => [])
})

onBeforeUnmount(() => {
  disposed = true
  connectSeq += 1
  if (attachment.value) void detachHermesGateway(attachment.value.tunnelId).catch(() => undefined)
})
</script>

<template>
  <div class="remote-hosts-panel">
    <MyAlert v-if="!isTauriRuntime()" tone="info" compact>{{ t('omp.remoteDev.desktopOnly') }}</MyAlert>
    <MyAlert v-if="loadError" tone="warning" compact>{{ loadError }}</MyAlert>
    <section class="settings-block">
      <div class="block-head">
        <div>
          <h2 class="block-title">{{ t('omp.remoteDev.title') }}</h2>
          <p class="block-hint">{{ t('omp.remoteDev.hint') }}</p>
        </div>
        <MyButton variant="primary" @click="edit()">{{ t('omp.remoteDev.add') }}</MyButton>
      </div>
      <div v-if="!hosts.length" class="hosts-empty">{{ t('omp.remoteDev.empty') }}</div>
      <div v-for="host in hosts" :key="host.id" class="host-row">
        <MyIcon name="Monitor" />
        <div class="host-main">
          <strong>{{ host.name }}</strong>
          <span>{{ host.user ? `${host.user}@` : '' }}{{ host.host }}:{{ host.port }}</span>
        </div>
        <MyButton size="small" @click="edit(host)">{{ t('common.edit') }}</MyButton>
        <MyButton size="small" @click="remove(host)">{{ t('common.delete') }}</MyButton>
      </div>
    </section>

    <section class="settings-block">
      <h2 class="block-title">{{ t('omp.remoteDev.hermesTitle') }}</h2>
      <p class="block-hint">{{ t('omp.remoteDev.hermesHint') }}</p>
      <div class="field-row">
        <span class="field-label">{{ t('omp.remoteDev.host') }}</span>
        <MySelect v-model="selectedHermesHostId" :options="hostOptions" :disabled="connecting" :aria-label="t('omp.remoteDev.host')" :placeholder="t('omp.remoteDev.chooseHost')" />
      </div>
      <div class="field-actions">
        <MyButton :disabled="connecting || !selectedHermesHostId" :loading="connecting" @click="connectHermes">
          {{ attachment ? t('omp.remoteDev.disconnect') : t('omp.remoteDev.connect') }}
        </MyButton>
      </div>
      <MyAlert v-if="attachment" tone="info" compact>{{ t('omp.remoteDev.tunnelReady') }}</MyAlert>
    </section>

    <MyDialog :model-value="editing" :title="t('omp.remoteDev.editTitle')" width="520px" dismissable @update:model-value="editing = $event">
      <div class="host-form">
        <fieldset :disabled="saving || probing" class="host-form-fields">
        <div class="field-row">
          <span class="field-label">{{ t('omp.remoteDev.importSsh') }}</span>
          <MySelect :model-value="''" :options="sshHosts.map((item) => ({ label: item.alias, value: item.alias }))" :disabled="saving || probing" :aria-label="t('omp.remoteDev.importSsh')" @update:model-value="(value: unknown) => chooseSsh(String(value ?? ''))" />
        </div>
        <div class="field-row"><span class="field-label">{{ t('omp.remoteDev.name') }}</span><MyInput v-model="form.name" :aria-label="t('omp.remoteDev.name')" /></div>
        <div class="field-row"><span class="field-label">{{ t('omp.remoteDev.address') }}</span><MyInput v-model="form.host" :aria-label="t('omp.remoteDev.address')" placeholder="example.com" /></div>
        <div class="field-row"><span class="field-label">{{ t('omp.remoteDev.port') }}</span><MyInput v-model.number="form.port" type="number" :min="1" :max="65535" :aria-label="t('omp.remoteDev.port')" /></div>
        <div class="field-row"><span class="field-label">{{ t('omp.remoteDev.user') }}</span><MyInput v-model="form.user" :aria-label="t('omp.remoteDev.user')" /></div>
        <div class="field-row"><span class="field-label">{{ t('omp.remoteDev.key') }}</span><MyInput v-model="form.identityFile" :aria-label="t('omp.remoteDev.key')" placeholder="~/.ssh/id_ed25519" /></div>
        </fieldset>
        <MyAlert tone="info" compact>{{ t('omp.remoteDev.keyOnly') }}</MyAlert>
        <MyAlert tone="info" compact>{{ t('omp.remoteDev.probeSavedWarning') }}</MyAlert>
        <MyAlert v-if="probe" :tone="!probe.ok || probe.python3Valid === false ? 'warning' : 'info'" compact>
          {{ probe.message }}<span v-if="probe.version"> · {{ probe.version }}</span>
        </MyAlert>
        <MyButton v-if="probe?.stage === 'host-key'" size="small" :loading="fingerprintLoading" @click="openFingerprint">
          {{ t('omp.remoteDev.fingerprintAction') }}
        </MyButton>
      </div>
      <template #footer>
        <MyButton :disabled="saving || probing" @click="editing = false">{{ t('common.cancel') }}</MyButton>
        <MyButton :loading="probing" @click="probeHost">{{ t('omp.remoteDev.probe') }}</MyButton>
        <MyButton :loading="saving" variant="primary" :disabled="!form.name.trim() || !form.host.trim()" @click="save">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>

    <MyDialog v-model="fingerprintOpen" :title="t('omp.remoteDev.fingerprintTitle')" width="560px" dismissable>
      <p class="fingerprint-hint">{{ t('omp.remoteDev.fingerprintHint') }}</p>
      <MyAlert v-if="fingerprintData?.trusted" tone="warning" compact>{{ t('omp.remoteDev.fingerprintChanged') }}</MyAlert>
      <ul class="fingerprint-list">
        <li v-for="key in fingerprintData?.keys ?? []" :key="key.fingerprint">
          <strong>{{ key.algorithm }}</strong>
          <code>{{ key.fingerprint }}</code>
        </li>
      </ul>
      <template #footer>
        <MyButton :disabled="trusting" @click="fingerprintOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton
          variant="primary"
          :loading="trusting"
          :disabled="!fingerprintData || fingerprintData.trusted || fingerprintData.keys.length === 0"
          @click="trustFingerprints"
        >{{ t('omp.remoteDev.fingerprintTrust') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.remote-hosts-panel { display: flex; flex-direction: column; gap: $space-5; }
.block-head { display: flex; justify-content: space-between; align-items: flex-start; gap: $space-4; }
.host-row { display: flex; align-items: center; gap: $space-3; padding: $space-3 0; border-bottom: 1px solid var(--border-color); }
.host-main { flex: 1; min-width: 0; display: flex; flex-direction: column; span { color: var(--text-secondary); font-size: $fs-sm; } }
.hosts-empty { padding: $space-5; text-align: center; color: var(--text-secondary); }
.field-row { display: flex; align-items: center; gap: $space-4; margin-bottom: $space-3; > :last-child { flex: 1; } }
.field-label { width: 110px; flex: none; font-size: $fs-sm; color: var(--text-secondary); }
.field-actions { display: flex; gap: $space-2; margin-top: $space-3; }
.host-form-fields { border: 0; margin: 0; padding: 0; min-width: 0; display: flex; flex-direction: column; gap: $space-2; }
.host-form { display: flex; flex-direction: column; gap: $space-2; }
.fingerprint-hint { margin: 0 0 $space-3; font-size: $fs-sm; color: var(--text-secondary); }
.fingerprint-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin: $space-3 0 0;
  padding: 0;
  list-style: none;

  li { display: flex; gap: $space-3; align-items: baseline; }
  strong { flex: none; width: 90px; font-size: $fs-sm; }
  code { font-family: var(--font-mono, monospace); font-size: $fs-sm; word-break: break-all; }
}
</style>
