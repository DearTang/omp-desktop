<script setup lang="ts">
/**
 * 启动提示：让用户挑这次要打开的会话。
 *
 * 两类条目合成一个列表：异常会话（上次未正常结束 / 失败，置顶并标注原因）与普通
 * 最近会话（按最后活跃时间补足，`RECENT_SESSION_PICK_LIMIT` 个）。默认勾选规则：
 * 有异常会话时只勾异常（全选）；没有异常会话时勾第一个（最新）。
 *
 * 纯展示 + 选择，**不负责**起会话——会话创建只有工作台一处（见 index.vue 的
 * createSession）。本组件只把选中的 id 抛给父级，由父级决定异常项要不要发「继续」。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyCheckbox, MyDialog } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { relativeTimeKey } from '@/stores/modules/omp-tasks'

export interface AbnormalSessionItem {
  id: string
  title: string
  /** 项目名（cwd 的末段） */
  project: string
  /** 失败原因原文（可能为空）；`INTERRUPTED_REASON` 已由父级译成文案 */
  reason: string
  /** HTTP 错误码，0 = 未识别 */
  code: number
  /** true = 上次未正常结束的会话（打开后要发「继续」接着跑） */
  abnormal: boolean
  /** 最后活跃时间（秒级 epoch），普通条目行内展示相对时间 */
  modified: number
}

const props = defineProps<{ items: AbnormalSessionItem[] }>()
const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{ continue: [ids: string[]] }>()

const { t } = useLocale()

const selected = ref(new Set<string>())

watch(
  open,
  (value) => {
    if (!value) return
    // 有异常会话时只默认勾选异常（全部）；没有异常会话时勾第一个（最新）。
    // 用户点「打开」就是「都接着跑」，取消个别才需要动作。
    const abnormal = props.items.filter((item) => item.abnormal)
    selected.value = new Set(abnormal.length ? abnormal.map((item) => item.id) : props.items.slice(0, 1).map((item) => item.id))
  },
  { immediate: true },
)

const allSelected = computed(() => props.items.length > 0 && selected.value.size === props.items.length)
const partialSelected = computed(() => selected.value.size > 0 && !allSelected.value)

function toggle(id: string, next: boolean): void {
  const set = new Set(selected.value)
  if (next) set.add(id)
  else set.delete(id)
  selected.value = set
}

function toggleAll(next: boolean): void {
  selected.value = next ? new Set(props.items.map((item) => item.id)) : new Set()
}

function reasonOf(item: AbnormalSessionItem): string {
  const reason = item.reason || t('omp.sessionRunFailed')
  return item.code ? `${reason} · HTTP ${item.code}` : reason
}

/** 普通条目的第二行：相对时间（与侧栏同一口径，见 relativeTimeKey） */
function timeOf(item: AbnormalSessionItem): string {
  if (!item.modified) return ''
  const { key, n } = relativeTimeKey(item.modified)
  return t(key, { n })
}

function confirm(): void {
  emit('continue', props.items.filter((item) => selected.value.has(item.id)).map((item) => item.id))
}
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.abnormalTitle')"
    width="min(600px, calc(100vw - 48px))"
    :dismissable="false"
    body-scroll
    body-max-height="46vh"
    body-class="abnormal-body"
    @update:model-value="open = $event"
  >
    <p class="abnormal-hint">{{ t('omp.abnormalHint') }}</p>

    <div class="abnormal-toolbar">
      <label class="abnormal-select-all">
        <MyCheckbox
          :model-value="allSelected"
          :indeterminate="partialSelected"
          :aria-label="t('omp.abnormalSelectAll')"
          bare
          @update:model-value="(value: boolean | Array<string | number>) => toggleAll(value === true)"
        />
        <span class="abnormal-select-text">{{ t('omp.abnormalSelectAll') }}</span>
      </label>
      <span class="abnormal-flex" />
      <button type="button" class="abnormal-none" @click="toggleAll(false)">
        {{ t('omp.abnormalSelectNone') }}
      </button>
    </div>

    <ul class="abnormal-list">
      <li v-for="item in items" :key="item.id" class="abnormal-row">
        <MyCheckbox
          :model-value="selected.has(item.id)"
          :aria-label="item.title"
          bare
          @update:model-value="(value: boolean | Array<string | number>) => toggle(item.id, value === true)"
        />
        <div class="abnormal-main">
          <div class="abnormal-title-row">
            <span class="abnormal-tag" :class="item.abnormal ? 'is-abnormal' : 'is-normal'">
              {{ item.abnormal ? t('omp.abnormalTagAbnormal') : t('omp.abnormalTagNormal') }}
            </span>
            <span class="abnormal-title" :title="item.title">{{ item.title }}</span>
            <span v-if="item.project" class="abnormal-project">{{ item.project }}</span>
          </div>
          <p class="abnormal-reason" :title="item.abnormal ? reasonOf(item) : timeOf(item)">
            {{ item.abnormal ? reasonOf(item) : timeOf(item) }}
          </p>
        </div>
      </li>
    </ul>

    <template #footer>
      <span class="abnormal-count">{{ t('omp.abnormalSelectedCount', { n: selected.size }) }}</span>
      <MyButton variant="secondary" size="small" @click="open = false">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" size="small" :disabled="selected.size === 0" @click="confirm">
        {{ t('omp.abnormalContinue') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
/* body 由 MyDialog 的 body-class 落上这个类（EP 原生 header/body/footer-class，
   消费方不必 :deep() 打穿内部类名）。该元素由 MyDialog 渲染并 teleport 到
   body，祖先链上没有本组件的 scoped 属性，:deep() 也匹配不到，只能 :global。
   flex column：hint / toolbar / list 三段各自按内容高度排，列表超 46vh 时在自身内部
   滚动（flex 子项滚动要 min-height: 0，见下）。 */
:global(.abnormal-body) {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* hint 与 toolbar 是定高等宽的说明/操作条，不参与剩余高度分配：
   body 变成 flex column 后它们默认 flex-shrink:1，极端矮窗口下会被列表
   挤压变形（文字被压扁、工具条高度塌掉）。显式关掉收缩。 */
.abnormal-hint {
  flex-shrink: 0;
  margin: 0 0 $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.5;
}

.abnormal-toolbar {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
  /* 分隔线到卡片的间距只在这里留一次：原先这里 8px + 列表 margin-top 8px
     叠成 16px，是「选项与内容中间大段空白」的主要来源。 */
  padding-bottom: $space-2;
  border-bottom: 1px solid var(--border-subtle);
}

.abnormal-select-all {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  cursor: pointer;

  /* EP 复选框默认 32px 高，把整条工具条撑高后底部空出一截，与「全部取消」
     按钮和下面的卡片之间形成视觉大段空白。压到 20px（小号 24 再收一档，
     与本行 12px 文字的 16px 行高匹配，勾选框仍好点）。
     FieldShell 是 display:block，同样要钉住宽度，否则会占掉「全部取消」前的空隙。 */
  :deep(.el-checkbox) {
    --el-checkbox-height: 20px;
    margin-right: 0;
  }

  :deep(.my-field) {
    flex: 0 0 auto;
    width: auto;
  }
}

.abnormal-select-text {
  /* nowrap：label 是 flex 行，这两个汉字是 flex 子项，默认会被压到一字宽折成
     「全 / 选」两行（实测 span 宽 14px、两行各 12px）。flex-shrink: 0 一并关掉收缩。 */
  flex-shrink: 0;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-secondary);
  line-height: 16px;
}

.abnormal-flex {
  flex: 1;
}

.abnormal-none {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 0 $space-1;
  border: none;
  background: transparent;
  color: var(--text-disabled);
  font-size: $fs-xs;
  line-height: 16px;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}

/* 会话可能几十条：列表自身滚动，底部按钮始终可见。

   `flex: 1 1 auto` + `min-height: 0`：列表只吃 body 里除 hint / toolbar 外的剩余高度，
   超出的部分在自身内部滚动（body 不再被撑出第二层滚动条）。剩余高度为负时列表收缩到 0，
   条目少时列表按内容高度排，选项区与底部按钮之间不留空白带（用户报「选项和内容中间
   有大段空白、应顶满」）。

   行**不**参与高度分配（`flex: 0 0 auto`）：拉伸行只会把文字贴顶、卡片下半留空白。
   行高恒为内容高度，行内 `align-items: center` 让文字垂直居中，不留空尾巴。 */
.abnormal-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  flex: 1 1 auto;
  min-height: 0;
  max-height: 46vh;
  /* 顶到工具栏分隔线：间距已由 .abnormal-toolbar 的 padding-bottom 给足 */
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
}

.abnormal-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex: 0 0 auto;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);

  /* 同工具栏：EP 复选框默认 32px 高，与卡片里的文字列（37px）不成比例。
     压到 20px 让勾选框与文字基线对齐，行高仍是文字列的内容高度。 */
  :deep(.el-checkbox) {
    --el-checkbox-height: 20px;
    margin-right: 0;
  }

  /* MyCheckbox 的 FieldShell 是 display:block，在 flex 行里会被拉到剩余宽度
     （实测 412px，而真复选框只 22px），把勾选框与文字隔成一大段空白。
     钉成复选框自身宽度，剩下的空间全给文字列。 */
  :deep(.my-field) {
    flex: 0 0 auto;
    width: auto;
  }
}

.abnormal-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.abnormal-title-row {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  min-width: 0;
}

.abnormal-tag {
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: $radius-sm;
  font-size: $fs-xs;
  line-height: 16px;
  font-weight: 600;
  white-space: nowrap;

  &.is-abnormal {
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 14%, transparent);
  }

  &.is-normal {
    color: var(--text-tertiary);
    background: color-mix(in srgb, var(--text-tertiary) 14%, transparent);
  }
}

.abnormal-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.abnormal-project {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

.abnormal-reason {
  margin: 0;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.abnormal-count {
  margin-right: auto;
  font-size: $fs-xs;
  color: var(--text-disabled);
}
</style>
