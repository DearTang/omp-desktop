<script setup lang="ts">
/**
 * omp 安装 / 修复引导对话框（missing 与 broken 两个状态共用）。
 * - missing（未安装）：一键跑 omp.sh 官方脚本；无 bun 的机器官方脚本自动落
 *   独立 omp.exe，零前置依赖（不需要 Node）。
 * - broken（已定位到 omp 但起不来，典型：npm 渠道 + 系统 bun 低于 omp 的
 *   engines 要求）：一键先 bun.sh 升 bun，再跑 omp.sh 官方脚本重装修复。
 * 数据与动作全部来自 useOmpHealth 单例；本组件只负责展示与交互，
 * 挂载点在 MainWindowRuntime（启动检测与会话失败兜底都会打开它）。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { openExternalUrl } from '@/api/omp/commands'
import {
  OMP_BUN_UPGRADE_BUN_COMMAND,
  OMP_BUN_UPGRADE_COPY_HINT,
  OMP_DOC_URL,
  OMP_OFFICIAL_INSTALL_COMMAND,
  bunUpgradeCommandOf,
} from '@/config/ompInstall'
import type { OmpInstallResult } from '@/api/omp/types'

defineOptions({ name: 'OmpInstallGuideDialog' })

const open = defineModel<boolean>({ default: false })

const { t } = useLocale()
const health = useOmpHealth()

/** 打开时快照模式：安装过程会翻转 health.status，正文视图不能跟着跳 */
const mode = ref<'install' | 'repair'>('install')
const result = ref<OmpInstallResult | null>(null)

watch(
  open,
  (value) => {
    if (value) {
      mode.value = health.status.value === 'broken' ? 'repair' : 'install'
    }
    result.value = null
  },
  // immediate：挂载时已经打开（如会话失败兜底先渲染再开）也要捕获模式
  { immediate: true },
)

// 安装一开始就收起对话框：进度改由左下角常驻卡片（OmpInstallNotice）接管。
// 不收起的话用户点一下其他位置对话框就消失（dismissable），而后台要跑约 1 分钟，
// 界面没了就完全不知道还在不在动（2026-10-29 用户实测反馈）。
watch(health.installing, (running) => {
  if (running) open.value = false
})

const broken = computed(() => mode.value === 'repair')
// 失败 = 命令返回了失败结论，或 IPC 抛了异常（result 为 null 但有错误文案）
const failed = computed(
  () => (result.value !== null && !result.value.ok) || (result.value === null && !!health.installError.value),
)
const outputTail = computed(() => {
  const lines = (result.value?.output ?? '').split('\n').map((line) => line.trimEnd()).filter(Boolean)
  return lines.slice(-10).join('\n')
})

/** 诊断文案：与「关于」面板共用 useOmpHealth 的同一份翻译（一种信息一种呈现） */
const diagnosis = computed(() => health.diagnosis.value || t('omp.installGuideUnknown'))

/**
 * 手动命令与 Rust 侧执行的分流必须逐字一致（改一边要改另一边）：
 * 命令构造收敛在 @/config/ompInstall（单一来源），这里只按状态取用。
 *
 * repair 是三步：先把新 bun 下到暂存目录（走镜像，秒级）→ 覆盖实际生效的那份
 * → 再跑 omp 官方脚本。npm 在 Windows 的全局装法不覆盖目录根部的裸 bun.exe，
 * 少了覆盖那步就是「升级成功、版本没变」。
 *
 * 下载给了两条（有 npm / 只有 bun），因为用户手动复制时未必装了 npm；
 * 一键修复那条路 Rust 侧会自动挑。
 */
const manualCommands = computed(() =>
  mode.value === 'repair'
    ? [
        bunUpgradeCommandOf(health.bunSource.value),
        OMP_BUN_UPGRADE_BUN_COMMAND,
        OMP_BUN_UPGRADE_COPY_HINT,
        OMP_OFFICIAL_INSTALL_COMMAND,
      ]
    : [health.installCommand.value],
)

async function runAction(): Promise<void> {
  // 并发保护在 useOmpHealth.install 内（它会给出明确原因），这里只防连点
  if (health.installing.value) return
  result.value = null
  const outcome = await health.install(mode.value)
  if (outcome?.ok) {
    toast(t('omp.installGuideSuccess', { version: outcome.versionAfter || '' }), { type: 'success' })
  }
}

async function copyCommand(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast(t('message.copyOk'), { type: 'success' })
  } catch {
    toast(t('message.copyFail'), { type: 'warning' })
  }
}

async function openDoc(): Promise<void> {
  try {
    await openExternalUrl(OMP_DOC_URL)
  } catch {
    // 浏览器打不开时无兜底可做（引导框与手动命令仍在）
  }
}
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t(broken ? 'omp.installGuideTitleRepair' : 'omp.installGuideTitleMissing')"
    width="min(600px, calc(100vw - 48px))"
    dismissable
    @update:model-value="open = $event"
  >
    <div class="ig">
      <!-- 完成（成功或失败）后只展示结果，引导内容收起 -->
      <template v-if="result && result.ok">
        <p class="ig-ok">{{ t('omp.installGuideSuccess', { version: result.versionAfter || '' }) }}</p>
        <p class="ig-hint">{{ t('omp.installGuideRestartHint') }}</p>
      </template>
      <template v-else-if="failed">
        <!-- 失败原因：installError 是 useOmpHealth 收口后的最终文案（网络不通
          等分类错误已本地化），取不到时再用命令返回的原文兜底 -->
        <p class="ig-error">
          {{ t('omp.installGuideFailed', { error: health.installError.value || result?.error || '' }) }}
        </p>
        <pre v-if="outputTail" class="ig-output">{{ outputTail }}</pre>
      </template>
      <template v-else>
        <p class="ig-message">
          <template v-if="broken">
            {{ t('omp.installGuideBrokenMessage', { path: health.path.value }) }}
          </template>
          <template v-else>{{ t('omp.installGuideMissingMessage') }}</template>
        </p>
        <div v-if="broken" class="ig-block">
          <span class="ig-label">{{ t('omp.installGuideDiagnosis') }}</span>
          <code class="ig-diagnosis">{{ diagnosis }}</code>
        </div>
        <div class="ig-block">
          <span class="ig-label">{{ t('omp.installGuideManual') }}</span>
          <div v-for="cmd in manualCommands" :key="cmd" class="ig-cmd">
            <code class="ig-command">{{ cmd }}</code>
            <MyButton size="small" variant="secondary" @click="copyCommand(cmd)">
              {{ t('omp.installGuideCopy') }}
            </MyButton>
          </div>
        </div>
        <p v-if="health.installing.value" class="ig-running">{{ t('omp.installGuideRunning') }}</p>
      </template>
    </div>
    <template #footer>
      <MyButton variant="secondary" :disabled="health.installing.value" @click="openDoc">
        {{ t('omp.notInstalledOpenDoc') }}
      </MyButton>
      <MyButton
        v-if="!result || failed"
        variant="primary"
        :loading="health.installing.value"
        @click="runAction"
      >
        {{ t(broken ? 'omp.installGuideRepair' : 'omp.installGuideInstall') }}
      </MyButton>
      <MyButton v-else variant="primary" @click="open = false">{{ t('common.close') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.ig {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.ig-message,
.ig-ok,
.ig-error,
.ig-hint,
.ig-running {
  margin: 0;
  font-size: $fs-md;
  line-height: 1.6;
  color: var(--text-primary);
}

.ig-ok {
  color: var(--accent);
}

.ig-error {
  color: var(--danger);
}

.ig-hint,
.ig-running {
  color: var(--text-secondary);
}

.ig-block {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.ig-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.ig-diagnosis {
  padding: $space-2;
  border-radius: $radius-sm;
  background: var(--bg-secondary);
  font-family: inherit;
  word-break: break-all;
}

.ig-cmd {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ig-command {
  flex: 1;
  min-width: 0;
  padding: $space-2 $space-3;
  border-radius: $radius-sm;
  background: var(--bg-secondary);
  font-size: $fs-sm;
  word-break: break-all;
}

.ig-output {
  max-height: 180px;
  margin: 0;
  padding: $space-2 $space-3;
  border-radius: $radius-sm;
  background: var(--bg-secondary);
  font-size: $fs-sm;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
