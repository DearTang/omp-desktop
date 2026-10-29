<script setup lang="ts">
/**
 * 「关于」的更新区块：两处共用的唯一实现。
 *
 * 使用方：
 * - `AboutDialog`（左下角版本号点开）
 * - 设置页「关于」（`src/views/settings/index.vue` 的 about 区块）
 *
 * 状态机、按钮、文案、进度条都收在这里，调用方只负责摆放位置与触发时机。
 * store 与 useOmpHealth 都是单例，两处同时存在也不会各跑一次检查/下载。
 */
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyTag } from '@/components/MyUI'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { useAppUpdateStore } from '@/stores/modules/app-update'
import { formatDateTime } from '@/utils/format'

defineOptions({ name: 'AboutUpdateSection' })

/**
 * hide-check：隐藏区块底部的「检查更新」按钮——对话框把它挪进底部操作栏
 * （与「打开发布页 / 关闭」并排，经 expose 的 checkAll 复用同一套逻辑），
 * 设置页没有底部操作栏，按钮留在原地（默认渲染）。
 */
const props = defineProps<{ hideCheck?: boolean }>()

const { t } = useLocale()
const health = useOmpHealth()
const update = useAppUpdateStore()

const appVersion = __APP_VERSION__
const buildTime = __APP_BUILD_TIME__

function formatBuildTime(value: string): string {
  // 走 @/utils/format 的单一来源：裸 toLocaleString 不跟随应用语言
  // （切到英文界面这里仍是本地化格式），也和其它界面显示的格式不一致
  return formatDateTime(value) || value
}

/** 点「更新」：把左下角卡片叫回来并开始下载（进度显示在卡片上，避免两处各画一套进度） */
function startUpdate(): void {
  update.noticeClosed = false
  void update.accept()
}

/** 点 omp CLI 行的「更新」：静默执行当前渠道的更新命令（进度与结果由 health 单例承载） */
function updateOmpCli(): void {
  void health.update()
}

/** 点「修复」：打开安装引导对话框（会话失败兜底与启动检测共用的同一入口） */
function openOmpGuide(): void {
  health.openGuide()
}

/**
 * 一键检查：应用更新 + omp CLI（后者是真实联网检查，30s 节流由 useOmpHealth 处理）。
 * 与打开时的自动检查走同一条路径，不另起状态机。
 */
function checkAll(): void {
  void update.check(false)
  void health.check(true)
}

defineExpose({ checkAll })
</script>

<template>
  <div class="about-version">
    <div class="version-row">
      <span class="version-label">{{ t('omp.aboutAppVersion') }}</span>
      <span class="version-value mono">v{{ appVersion }}</span>
      <MyTag v-if="update.checking" size="small" type="info" effect="plain">
        {{ t('omp.appChecking') }}
      </MyTag>
      <MyTag v-else-if="update.hasUpdate" size="small" type="warning" effect="plain">
        {{ t('omp.appNewVersion', { version: update.release?.tag ?? '' }) }}
      </MyTag>
      <MyTag v-else-if="update.release" size="small" type="success" effect="plain">
        {{ t('omp.appUpToDate') }}
      </MyTag>
      <MyTag v-else-if="update.errorText" size="small" type="info" effect="plain">
        {{ t('omp.appCheckFailed') }}
      </MyTag>
      <!-- 更新操作跟随状态机：prompt → 更新；downloading → 进度；ready → 安装并重启；installing → 进行中；failed → 重试 -->
      <template v-if="update.hasUpdate">
        <MyButton v-if="update.phase === 'prompt'" size="small" variant="primary" @click="startUpdate">
          {{ t('omp.updateNow') }}
        </MyButton>
        <MyButton v-else-if="update.phase === 'ready'" size="small" variant="primary" @click="update.install()">
          {{ t('omp.appUpdateInstall') }}
        </MyButton>
        <MyButton v-else-if="update.phase === 'failed'" size="small" variant="secondary" @click="update.retry()">
          {{ t('omp.appUpdateRetry') }}
        </MyButton>
        <MyTag v-else-if="update.phase === 'downloading'" size="small" type="info" effect="plain">
          {{ t('omp.appUpdateDownloading', { percent: update.downloadPercent }) }}
        </MyTag>
        <MyTag v-else-if="update.phase === 'installing'" size="small" type="info" effect="plain">
          {{ t('omp.appUpdateInstalling') }}
        </MyTag>
      </template>
    </div>
    <!-- 下载进度条（与左下角卡片同源：同一状态机的 phase/progress） -->
    <div v-if="update.phase === 'downloading'" class="about-progress">
      <span class="about-progress-bar" :style="{ width: `${update.downloadPercent}%` }" />
    </div>
    <div class="version-row">
      <span class="version-label">{{ t('omp.aboutBuildTime') }}</span>
      <span class="version-value mono">{{ formatBuildTime(buildTime) }}</span>
    </div>
    <div class="version-row">
      <span class="version-label">omp CLI</span>
      <span class="version-value mono">{{ health.current.value || '—' }}</span>
      <MyTag
        v-if="health.status.value === 'latest'"
        size="small"
        type="success"
        effect="plain"
      >
        {{ t('omp.statusLatest') }}
      </MyTag>
      <MyTag
        v-else-if="health.status.value === 'outdated'"
        size="small"
        type="warning"
        effect="plain"
      >
        {{ t('omp.statusOutdated') }} · {{ health.latest.value }}
      </MyTag>
      <MyTag
        v-else-if="health.status.value === 'missing'"
        size="small"
        type="danger"
        effect="plain"
      >
        {{ t('omp.statusMissing') }}
      </MyTag>
      <MyTag
        v-else-if="health.status.value === 'broken'"
        size="small"
        type="danger"
        effect="plain"
      >
        {{ t('omp.statusBroken') }}
      </MyTag>
      <!--
        omp CLI 的更新入口与「应用版本」行对称：此前这里只有一个只读标签，
        用户必须关掉对话框、去左下角卡片才能更新（卡片 z-index 低于对话框，
        打开「关于」时正好被盖住）。useOmpHealth 是单例，这里点的按钮与卡片、
        设置面板共用同一份 updating / 状态，不会各跑一次。
      -->
      <MyButton
        v-if="health.status.value === 'outdated' && health.updating.value"
        size="small"
        variant="secondary"
        loading
      >
        {{ t('omp.updating') }}
      </MyButton>
      <MyButton
        v-else-if="health.status.value === 'outdated'"
        size="small"
        variant="primary"
        @click="updateOmpCli"
      >
        {{ t('omp.updateNow') }}
      </MyButton>
      <!--
        missing（没装）也要有入口：此前这里只有「未安装」标签，用户看着状态却
        没有可点的动作，必须关掉对话框回到工作台才会自动弹引导。与 outdated /
        broken 两个状态共用同一个安装引导对话框（会话失败兜底与启动检测同一入口）。
      -->
      <MyButton
        v-else-if="health.status.value === 'missing'"
        size="small"
        variant="primary"
        @click="openOmpGuide"
      >
        {{ t('omp.installGuideInstall') }}
      </MyButton>
      <MyButton
        v-else-if="health.status.value === 'broken'"
        size="small"
        variant="primary"
        @click="openOmpGuide"
      >
        {{ t('omp.installGuideRepair') }}
      </MyButton>
    </div>
    <!-- 更新失败原因（exit 0 但版本没动的情况在 toast 里，这里只放真正的失败） -->
    <p v-if="health.updateError.value" class="about-cli-error">{{ health.updateError.value }}</p>
    <!-- broken（装了起不来）的启动失败原因：版本行是「—」时，这里是用户唯一能看懂的线索。
         文案用 useOmpHealth 的共用翻译（原始报错是英文的 Bun 版本提示）。 -->
    <p v-else-if="health.status.value === 'broken' && health.diagnosis.value" class="about-cli-error">
      {{ health.diagnosis.value }}
    </p>
    <!--
      「上游已发布、本渠道尚未收录」：这是「点更新没反应」的真正原因，版本行上只显示
      「已是最新」会让人以为漏了更新。放在这里而不是做成提示，是因为它每次打开
      「关于」都成立，属于常驻事实而非瞬时事件。
    -->
    <p v-else-if="health.upstream.value" class="about-cli-hint">
      {{ t('omp.upstreamAhead', { upstream: health.upstream.value, latest: health.latest.value }) }}
    </p>
    <!-- 手动检查：与打开「关于」时的自动检查同一条路径（不另起状态机）；
         hide-check 时不渲染——调用方把按钮挪进自己的操作栏，经 expose 复用 checkAll -->
    <div v-if="!props.hideCheck" class="about-actions">
      <MyButton
        variant="secondary"
        outline
        size="small"
        :loading="update.checking || health.checking.value"
        @click="checkAll"
      >
        {{ t('omp.checkUpdate') }}
      </MyButton>
    </div>
  </div>
</template>

<style scoped lang="scss">
.about-version {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.version-row {
  display: flex;
  align-items: center;
  gap: $space-2;
}

/* 下载进度条：与左下角更新卡片同源（app-update store 的 progress） */
.about-progress {
  height: 3px;
  border-radius: $radius-full;
  background: var(--bg-surface);
  overflow: hidden;
}

.about-progress-bar {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}

.version-label {
  flex-shrink: 0;
  /* 标签列宽由宿主决定：对话框里是 76px（默认），设置页与同页其余字段对齐用 120px */
  width: var(--about-label-width, 76px);
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.version-value {
  font-size: $fs-sm;
  color: var(--text-primary);
}

/* omp CLI 更新失败原因：跟在 CLI 行下方，红色小字 */
.about-cli-error {
  margin: 0 0 0 calc(var(--about-label-width, 76px) + #{$space-2});
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--danger);
  overflow-wrap: anywhere;
}

.about-cli-hint {
  margin: 0 0 0 calc(var(--about-label-width, 76px) + #{$space-2});
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

.about-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-1;
}

.mono {
  font-family: $font-mono;
}
</style>
