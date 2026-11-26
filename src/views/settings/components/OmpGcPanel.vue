<script setup lang="ts">
/**
 * omp 存储回收（`omp gc`）的入口。
 *
 * 为什么放在设置 → 基础分区、紧挨「回收站」：它维护的是**引擎侧**的存储
 * （会话冷归档、无引用 blob、WAL、崩溃报告），和桌面端自己的缓存 / 回收站不是
 * 同一份东西，所以标题行显式说明它动的是引擎侧；而挨着回收站放，gcHint 里
 * 「与本应用的回收站是两套东西」这句话正好把两者的边界说清。
 * （此前挂在「关于」分区，会被当成版本信息的一部分。）
 *
 * 两条不可让步的约定：
 * 1. **先预览、再执行**。omp 的 gc 默认 dry-run（不传 --apply 不动任何文件），
 *    所以第一按钮永远是预览，预览输出原样展示给用户看。
 * 2. **执行前二次确认**。--apply 会归档 / 压缩 / 回收，属不可逆操作，且用户可能
 *    跳过预览直接点执行。
 *
 * 长耗时（扫全部会话目录、压缩冷会话可到分钟级）：沿用「进行中对话框」形态，
 * 不让用户以为点了没反应。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyCheckbox, MyDialog, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import {
  OMP_GC_FLAGS,
  ompGcApply,
  ompGcPreview,
  type OmpGcFlag,
} from '@/api/omp/commands'

const { t } = useLocale()

/**
 * 勾选的清理项。
 *
 * 默认全选除 `--strip` 外的项：预览零成本，用户能看清每项都会做什么；
 * `--strip` 会删掉思考签名/加密推理/缓存响应（会话仍可恢复，但缓存复用下降），
 * 必须由用户显式勾选。
 */
const selected = ref<OmpGcFlag[]>([...OMP_GC_FLAGS].filter((flag) => flag !== '--strip'))
/** 弹窗模式：null = 关着；否则是本次弹窗对应的动作，用于标题与脚注文案 */
const mode = ref<'preview' | 'apply' | null>(null)
const output = ref('')
/** 本次动作是否失败：失败时脚注必须说失败，不能沿用「预览/未执行」这类中性文案 */
const failed = ref(false)
const running = ref(false)

/**
 * 清理项 → 文案。显式表而非从 flag 拼 i18n key：拼 key 时改一个 flag 名会静默变成
 * 「找不到词条」的字面量，且 locale parity 测试查不出来（key 是算出来的，
 * 不在词条文件里）。
 */
const FLAG_LABEL_KEYS: Record<OmpGcFlag, string> = {
  '--blobs': 'omp.gcFlagBlobs',
  '--archive': 'omp.gcFlagArchive',
  '--wal': 'omp.gcFlagWal',
  '--stale': 'omp.gcFlagStale',
  '--compress': 'omp.gcFlagCompress',
  '--strip': 'omp.gcFlagStrip',
}

const selectedSet = computed(() => new Set(selected.value))
/** 一项都没勾时禁止预览/执行：不带范围开关的 `omp gc --apply` 会落到 omp 默认作用域，
 *  与「零选中 = 什么都不清」的表意相反（用户取消全部勾选通常是想收手，不是想全清）。 */
const canRun = computed(() => selected.value.length > 0)

function labelOf(flag: OmpGcFlag): string {
  return t(FLAG_LABEL_KEYS[flag])
}

function toggle(flag: OmpGcFlag, checked: boolean): void {
  const next = new Set(selected.value)
  if (checked) next.add(flag)
  else next.delete(flag)
  selected.value = [...next]
}

async function run(apply: boolean): Promise<void> {
  if (running.value) return
  if (apply) {
    const confirmed = await confirmDialog({
      title: t('omp.gcApplyTitle'),
      message: t('omp.gcApplyConfirm'),
      type: 'warning',
      confirmButtonText: t('omp.gcApplyAction'),
      cancelButtonText: t('common.cancel'),
    })
    if (!confirmed) return
  }
  running.value = true
  mode.value = apply ? 'apply' : 'preview'
  output.value = ''
  failed.value = false
  try {
    const flags = [...selectedSet.value]
    const res = apply ? await ompGcApply(flags) : await ompGcPreview(flags)
    output.value = res.output
    if (!res.ok) {
      failed.value = true
      toast(`${t('omp.gcFailed')}${res.error}`, { type: 'error' })
      return
    }
    // 长耗时任务允许中途关掉对话框；关掉之后成功也要有回执，否则用户只看到
    // 「点了、没了」——失败有 toast、成功却没有，是不对称的。
    if (apply && res.applied) toast(t('omp.gcApplied'), { type: 'success' })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    output.value = reason
    failed.value = true
    toast(`${t('omp.gcFailed')}${reason}`, { type: 'error' })
  } finally {
    running.value = false
  }
}
</script>

<template>
  <div>
    <!--
      用设置页的字段原语（.field-row / .field-label / .field-control）排版，
      与同页其它区块同一套列宽与间距；此前面板自带一套左对齐的排版，
      混在「基础」分区里看着像另一个页面。
    -->
    <div class="field-row">
      <span class="field-label">{{ t('omp.gcScopeLabel') }}</span>
      <div class="field-control">
        <div class="gc-flags">
          <MyCheckbox
            v-for="flag in OMP_GC_FLAGS"
            :key="flag"
            :model-value="selectedSet.has(flag)"
            size="small"
            @update:model-value="(value: unknown) => toggle(flag, value === true)"
          >
            {{ labelOf(flag) }}
          </MyCheckbox>
        </div>
        <p v-if="selectedSet.has('--strip')" class="block-hint">{{ t('omp.gcStripHint') }}</p>
      </div>
    </div>
    <!-- 操作行：标签位留空，按钮与上一行的控件列左缘对齐（同页代理区块同款写法） -->
    <div class="field-row">
      <span class="field-label" />
      <div class="field-control">
        <MyButton size="small" variant="secondary" :loading="running" :disabled="!canRun" @click="run(false)">
          {{ t('omp.gcPreview') }}
        </MyButton>
        <!--
          执行按钮与预览按钮分开、且明确标注不可逆：用户可能跳过预览直接点执行，
          所以二次确认不能省（预览与执行之间磁盘状态也可能已变）。
        -->
        <MyButton size="small" variant="danger" outline :loading="running" :disabled="!canRun" @click="run(true)">
          {{ t('omp.gcApply') }}
        </MyButton>
      </div>
    </div>
    <p class="block-hint">{{ t('omp.gcHint') }}</p>

    <MyDialog
      :model-value="mode !== null"
      :title="mode === 'apply' ? t('omp.gcApplyTitle') : t('omp.gcPreviewTitle')"
      size="lg"
      body-scroll
      dismissable
      footer-align="end"
      @update:model-value="(value: boolean) => { if (!value) mode = null }"
    >
      <p v-if="running" class="gc-running">{{ t('omp.gcRunning') }}</p>
      <MyTextArea v-else :model-value="output" :rows="14" readonly class="gc-textarea" />
      <p class="gc-note">
        {{ running ? '' : failed ? t('omp.gcFailed') : mode === 'apply' ? t('omp.gcApplied') : t('omp.gcDryRun') }}
      </p>

      <template #footer>
        <MyButton variant="secondary" size="small" @click="mode = null">{{ t('common.close') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
/* 清理项一行排开：勾选项本身不换行时一行放得下，超出宽度再折行 */
.gc-flags {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2 $space-3;
}

.gc-running {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.gc-textarea {
  font-family: $font-mono;
  font-size: $fs-xs;
}

.gc-note {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>