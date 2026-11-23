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
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyButton, MyTag, MyToggle, toast } from '@/components/MyUI'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { useAppUpdateStore } from '@/stores/modules/app-update'
import { useOmpAutoUpdate } from '@/composables/useOmpAutoUpdate'
import { compareVersions } from '@/services/omp/omp-version'
import { fetchRecommendedOmpVersion } from '@/services/omp/recommended-version'
import { openExternalUrl } from '@/utils/external-url'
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
const autoUpdate = useOmpAutoUpdate()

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

/**
 * 建议版本（后台可改，见 `services/omp/recommended-version.ts`）。
 * 取不到时服务内部已回落到内置常量，这里拿到的永远是一个可比的版本号。
 */
const recommendedVersion = ref('')

onMounted(() => {
  // 服务层契约是「绝不抛」（三处兜底都在里面），但 void 不吞 rejection：
  // 加一道 catch 保证任何意外都不变成 unhandled rejection
  void fetchRecommendedOmpVersion()
    .then((version) => {
      recommendedVersion.value = version
    })
    .catch(() => undefined)
})

/**
 * 当前 omp 低于「建议版本」：建议版本是桌面端做过适配的下限，低于它时部分功能
 * 可能不完整。拿不到当前版本（missing / broken / 未检查）时不显示——没有事实
 * 可比的版本不制造提示。
 */
const belowRecommended = computed(
  () =>
    !!health.current.value &&
    !!recommendedVersion.value &&
    compareVersions(health.current.value, recommendedVersion.value) < 0,
)

/** 点「修复」：打开安装引导对话框（会话失败兜底与启动检测共用的同一入口） */
function openOmpGuide(): void {
  health.openGuide()
}

/**
 * 托管方（管理器）的站点：按钮「去 X 更新」的落点。
 *
 * 只收录已知的托管方：名单来自 Rust 侧 `omp_managed_by` 能识别的那句
 * 「is installed and kept up to date by X; update it from X」。认不出来的管理器
 * （Rust 换了新托管方、句式未收录）返回空串，按钮退化为纯文字说明——宁可不给
 * 一个可能错的链接，也不替第三方产品瞎指一个去处。
 */
const MANAGED_BY_SITES: Record<string, string> = {
  // Tern（Stencil 的终端）自带 omp，装在 %LOCALAPPDATA%\Tern\omp\bin
  Tern: 'https://stencil.so/tern',
}

/** 托管方站点；未知托管方为空串 */
const managedBySite = computed(() => MANAGED_BY_SITES[health.managedBy.value] ?? '')

/**
 * 点「去 X 更新」：已知托管方开官网，未知的只说明（按钮此时也无处可去）。
 *
 * 走 `@/utils/external-url` 而不是 api 层的 openExternalUrl：外链用它打开是仓库
 * 统一约定（侧栏 / 面包屑同款），且它不依赖 Tauri invoke，远程端（手机/浏览器）
 * 同样能跳——桌面端与远程端跑的是同一份 src/。
 */
function openManagedBySite(): void {
  const site = managedBySite.value
  if (!site) {
    toast(t('omp.updateManagedUnknownSite', { manager: health.managedBy.value }), {
      type: 'warning',
    })
    return
  }
  const opened = openExternalUrl(site)
  if (!opened) {
    toast(t('omp.updateManagedUnknownSite', { manager: health.managedBy.value }), {
      type: 'warning',
    })
  }
}

onMounted(() => {
  // 自动更新开关读一次 omp 全局配置：这里读不到就渲染成禁用态，
  // 不猜默认值去显示（「未设置」与「显式 false」不是一回事）
  void autoUpdate.load()
})

/**
 * 点「omp 后台自动更新」开关：写 omp 的 `update.auto`（config.yml 定点写，其余键不动）。
 * 失败时 composable 内部回滚开关值，这里只负责把原因显示在 CLI 行下方。
 */
async function toggleAutoUpdate(next: boolean | string | number): Promise<void> {
  await autoUpdate.set(Boolean(next))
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
    <!--
      建议版本提示：放在最上面而不是版本行里——它是「你的 omp 太旧了」这件事的
      结论，先看到结论再看到版本表；行内标签会把「应用版本 / omp CLI / 建议版本」
      挤成三行密排，标签列还容易换行。
    -->
    <MyAlert v-if="belowRecommended" tone="warning" compact>
      {{ t('omp.recommendedOmpBelow', { current: health.current.value, recommended: recommendedVersion }) }}
    </MyAlert>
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
        第三方托管更新（典型：Tern 把自己装的 omp.exe 放进 PATH 首位）。此时
        桌面端的更新命令对这份安装一律无效，标签要说清「归 X 管」而不是
        「已是最新 / 有更新」——后两者都会诱导用户点一个注定无效的按钮。
      -->
      <MyTag
        v-else-if="health.status.value === 'managed'"
        size="small"
        type="info"
        effect="plain"
      >
        {{ t('omp.statusManaged', { manager: health.managedBy.value }) }}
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
      <!--
        托管态：给「去 X 更新」而不是「更新」。桌面端的渠道命令对这份安装无效，
        唯一可行的动作是打开托管方的站点（拿不到固定站点时退化为纯文字说明，
        见 managedBySite）。
      -->
      <MyButton
        v-else-if="health.status.value === 'managed'"
        size="small"
        variant="secondary"
        @click="openManagedBySite"
      >
        {{ t('omp.updateManagedOpen', { manager: health.managedBy.value }) }}
      </MyButton>
    </div>
    <!--
      托管态说明：说清「为什么桌面端更新不了」与「实际用的是哪一份」。
      不提「PATH 上另有可更新的 omp」——走到托管态就说明 PATH 上只有这一份
      （Rust 侧 omp_install_dirs 已让非托管安装优先，有第二份时不会进这个状态），
      暗示一条不存在的路比不说更糟。
    -->
    <p v-if="health.status.value === 'managed'" class="about-cli-hint">
      {{ t('omp.updateManagedHint', { manager: health.managedBy.value, path: health.path.value }) }}
    </p>
    <!-- 更新失败原因（exit 0 但版本没动的情况在 toast 里，这里只放真正的失败） -->
    <p v-if="health.updateError.value" class="about-cli-error">{{ health.updateError.value }}</p>
    <!--
      omp 自身的后台自动更新（18.16 的 update.auto）：omp 只通过 setup wizard 提供
      这个开关，桌面壳此前只能给一句「去终端 omp setup 开」。它落在 omp 的
      config.yml 里，读写在桌面端本来就有通道，因此这里直接做成可点的开关——
      与 CLI 版本行同一区块（它就是「omp 怎么更新自己」这件事）。
      未设置时渲染成关（omp 默认关），读不到配置时禁用并说明原因。
    -->
    <div v-else-if="health.status.value === 'latest' || health.status.value === 'outdated'" class="version-row about-auto-update">
      <span class="version-label">{{ t('omp.ompAutoUpdate') }}</span>
      <MyToggle
        :model-value="autoUpdate.enabled.value"
        size="small"
        :disabled="!autoUpdate.ready.value"
        :loading="autoUpdate.saving.value"
        :aria-label="t('omp.ompAutoUpdate')"
        @update:model-value="toggleAutoUpdate"
      />
      <span v-if="autoUpdate.ready.value" class="about-cli-hint about-cli-hint--inline">
        {{ t('omp.ompAutoUpdateHint') }}
      </span>
    </div>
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
    <!-- 自动更新开关的读写失败：独立于上面的 v-else-if 链——此前插在链中间
         会截断 broken → diagnosis 的兜底（错误非空时诊断被吞）。 -->
    <p v-if="autoUpdate.errorText.value && !health.updateError.value" class="about-cli-error">
      {{ t('omp.ompAutoUpdateFailed', { error: autoUpdate.errorText.value }) }}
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

/* MyAlert 自带 margin-bottom，与 flex 容器的 gap 叠加会让提示条与下方版本行离得过远；
   间距统一交给 gap 管。特异性写足，压过库里的 `.my-alert[data-v-*]` */
.about-version :deep(.my-alert) {
  margin-bottom: 0;
}

.version-row {
  display: flex;
  align-items: center;
  /* 标签与值之间的间距与设置页全局原语 .field-row 的 gap 一致（16px）：
     不一致时设置页「关于」里的「界面框架」值比上面四行版本号靠左 8px，
     同一列两个起始位置，看着像两套排版 */
  gap: $space-4;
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
  /* 标签名不换行：窄容器里换行会把右侧版本号顶到第二行，读起来像两行内容 */
  white-space: nowrap;
}

.version-value {
  font-size: $fs-sm;
  color: var(--text-primary);
}

/* omp CLI 更新失败原因：跟在 CLI 行下方，红色小字。
   缩进跟 .version-row 的标签列 + gap 对齐，否则文字起始位置比上面的值列靠左 */
.about-cli-error {
  margin: 0 0 0 calc(var(--about-label-width, 76px) + #{$space-4});
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--danger);
  overflow-wrap: anywhere;
}

.about-cli-hint {
  margin: 0 0 0 calc(var(--about-label-width, 76px) + #{$space-4});
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

/* 自动更新行内的说明文字：跟在开关右侧，不缩进（开关本身就是这一行的控件） */
.about-cli-hint--inline {
  margin: 0;
  flex: 1;
  min-width: 0;
}

.about-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-1;
  /* 按钮与上面版本行的「值」列左缘对齐（标签列 + gap）：这个区块只在设置页渲染
     （对话框把按钮挪进自己的操作栏），贴在标签列上会让同一页里两列起点不一致。
     设置页里其它区块的按钮行也是这个位置（空标签 + field-control）。 */
  margin-left: calc(var(--about-label-width, 76px) + #{$space-4});
}

.mono {
  font-family: $font-mono;
}
</style>
