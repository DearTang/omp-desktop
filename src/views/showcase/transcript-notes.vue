<script setup lang="ts">
/**
 * 会话转录「引擎摘要」展示形态对照页（设计决策用，非产品功能页）。
 *
 * 背景：transcript.ts 的 pushEngineNote 把四类结构性条目（压缩摘要 / 分支摘要 /
 * 引擎提示 / 钩子输出）一律收敛成 role:'system' 消息，渲染层只有 .system-line
 * 一种灰色居中形态——用户分不清哪条是「引擎对上下文的总结」、哪条是模型发言。
 *
 * 本页把「现状」与三个候选方案并排摆出，供挑选后再落地数据层（ChatMessage.noteKind）
 * 与渲染层（MessageRow）。落地前此页只读不改任何行为。
 */
import { ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyIcon } from '@/components/MyUI'

defineOptions({ name: 'ScTranscriptNotes' })

/** 四类引擎条目：文案取自 languages/modules/{zh,en}.ts 的真实词条拼装结果 */
interface NoteSample {
  key: string
  /** 类型徽标（对应 i18n 的 engineNoteCompaction / Branch / Custom / Hook） */
  kind: string
  icon: string
  /** 摘要正文：短样本一行，长样本多句 */
  text: string
}

const SAMPLES: NoteSample[] = [
  {
    key: 'compact-short',
    kind: '上下文已压缩',
    icon: 'Fold',
    text: '把三个 provider 的请求层合并为一个适配器',
  },
  {
    key: 'compact-long',
    kind: '上下文已压缩',
    icon: 'Fold',
    text:
      '已完成 RPC 帧解析层重构：str/num/bool/sub/list 宽松读取工具收敛到 transcript.ts 单文件，消息定位改为按 id 查找并保留 toolResult 挂靠；上下文明细估算新增 CJK 判定，token 粗估口径与 omp 自身 estimate 对齐；历史分页补齐 compactionSummary / branchSummary / custom / hookMessage 四类结构性条目；自动重试引擎改为按错误码匹配，429 之外不再误触发。',
  },
  {
    key: 'branch',
    kind: '分支摘要',
    icon: 'Connection',
    text: '从第 3 轮分叉，回退到 applyFrame 重构之前的状态',
  },
  {
    key: 'custom',
    kind: '引擎提示',
    icon: 'Document',
    text: '阻塞项：缺少回归测试',
  },
  {
    key: 'hook',
    kind: '钩子输出',
    icon: 'Terminal',
    text: 'pre-commit 检查通过（typecheck + 前端单测）',
  },
]

/** 折叠态预览长度：按码点截断，避免 emoji 切出半个代理对（同 MessageRow.thinkingSummary） */
const PREVIEW_MAX = 60

function previewOf(text: string): string {
  const chars = Array.from(text)
  return chars.length > PREVIEW_MAX ? `${chars.slice(0, PREVIEW_MAX).join('')}…` : text
}

/** 展开态集合：key = `${方案}:${样本 key}`，三方案互不干扰 */
const opened = ref<Set<string>>(new Set())

function isOpen(scheme: string, key: string): boolean {
  return opened.value.has(`${scheme}:${key}`)
}

function toggle(scheme: string, key: string): void {
  const next = new Set(opened.value)
  const id = `${scheme}:${key}`
  if (next.has(id)) next.delete(id)
  else next.add(id)
  opened.value = next
}
</script>

<template>
  <ShowcasePage
    title="会话转录的引擎摘要形态"
    desc="压缩摘要 / 分支摘要 / 引擎提示 / 钩子输出在转录里今天长什么样、可以长什么样。同一组样本在四种形态下对照，选定形态后再落地到数据层与 MessageRow。"
  >
    <div class="panel showcase-section">
      <h2 class="section-title">现状</h2>
      <p class="section-desc">
        四类引擎条目在 transcript.ts 里被收敛成同一种 role:'system' 消息，渲染层只有一个 .system-line：灰色、居中、小字、无图标无徽标。
        用户看到的是一行不起眼的灰字，既不知道它是引擎写给模型的内部摘要，也分不清它和上面那句模型发言的关系。
      </p>

      <DemoBlock title="今日形态" desc="role:'system' → .system-line（居中、灰、小字）">
        <div class="note-stream">
          <div class="system-line">上下文已压缩：把三个 provider 的请求层合并为一个适配器</div>
          <div class="system-line">分支摘要：从第 3 轮分叉，回退到 applyFrame 重构之前的状态</div>
          <div class="system-line">引擎提示：阻塞项：缺少回归测试</div>
          <div class="system-line">钩子输出：pre-commit 检查通过（typecheck + 前端单测）</div>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">方案 A：徽标摘要卡</h2>
      <p class="section-desc">
        行首图标 + 类型徽标 + 摘要正文，浅色卡片 + 左侧竖线，与「智能计划」卡片同一视觉族。长摘要默认折叠成一行预览，点「展开全文」看全。
        语义最强：用户一眼能看出「这是引擎的总结，不是模型在说话」。
      </p>

      <DemoBlock title="徽标摘要卡" desc="图标 + 类型徽标 + 正文；长摘要可展开">
        <div class="note-stream">
          <div v-for="sample in SAMPLES" :key="sample.key" class="note-card">
            <div class="note-card-head">
              <MyIcon :name="sample.icon" class="note-card-icon" />
              <span class="note-card-kind">{{ sample.kind }}</span>
              <button
                v-if="sample.text.length > PREVIEW_MAX"
                type="button"
                class="note-card-toggle"
                @click="toggle('a', sample.key)"
              >
                {{ isOpen('a', sample.key) ? '收起' : '展开全文' }}
              </button>
            </div>
            <p class="note-card-body">{{ isOpen('a', sample.key) ? sample.text : previewOf(sample.text) }}</p>
          </div>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">方案 B：折叠详情行</h2>
      <p class="section-desc">
        保持单行紧凑：图标 + 类型徽标 + 摘要首行省略号，整行可点，点开后在行内展开全文。占用空间最小，长会话里翻看不累。
        与「思考过程」折叠块同一交互套路。
      </p>

      <DemoBlock title="折叠详情行" desc="单行 chip，点击展开全文">
        <div class="note-stream">
          <button
            v-for="sample in SAMPLES"
            :key="sample.key"
            type="button"
            class="note-row"
            :class="{ 'is-open': isOpen('b', sample.key) }"
            @click="toggle('b', sample.key)"
          >
            <MyIcon :name="sample.icon" class="note-row-icon" />
            <span class="note-row-kind">{{ sample.kind }}</span>
            <span class="note-row-text">{{ isOpen('b', sample.key) ? sample.text : previewOf(sample.text) }}</span>
          </button>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">方案 C：标签正文块</h2>
      <p class="section-desc">
        顶部一行小标签写明「引擎摘要 · 类型」，下面接正文块（左竖线 + 常规字号）。压缩摘要动辄几百字，给它一个独立的正文区域比塞进 chip 更好读。
      </p>

      <DemoBlock title="标签正文块" desc="小标签 + 独立正文区">
        <div class="note-stream">
          <div v-for="sample in SAMPLES" :key="sample.key" class="note-block">
            <div class="note-block-label">
              <MyIcon :name="sample.icon" class="note-block-label-icon" />
              <span>引擎摘要 · {{ sample.kind }}</span>
            </div>
            <p class="note-block-body">{{ sample.text }}</p>
          </div>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">落地时还需要定的两件事</h2>
      <DemoBlock title="待定项" desc="与展示形态无关，但影响实现路径">
        <ol class="note-todo">
          <li>
            <b>增强范围</b>：四类引擎条目全部加标识，还是只标「压缩摘要 / 分支摘要」这两种真正的摘要？
            引擎提示里混着 advisor 的审查笔记，它更像第二模型的结论而不是摘要。
          </li>
          <li>
            <b>数据层改法</b>：给 ChatMessage 增加可选 noteKind 字段由 pushEngineNote 写入（干净，但触碰单测覆盖面很大的 transcript.ts）；
            还是不碰数据结构、在渲染层按文案前缀识别（零风险，但脆弱）。
          </li>
        </ol>
      </DemoBlock>
    </div>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.section-desc {
  margin: 0 0 $space-4;
  font-size: $fs-sm;
  line-height: 1.7;
  color: var(--text-secondary);
}

/* 转录片段容器：模拟消息流的行距与左对齐 */
.note-stream {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  align-items: stretch;
}

/* ---- 现状：MessageRow.vue 的 .system-line 原样复刻 ---- */
.system-line {
  align-self: center;
  max-width: 80%;
  padding: $space-1 $space-3;
  border-radius: $radius-md;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  font-size: $fs-xs;
  color: var(--text-tertiary);
  text-align: center;
}

/* ---- 方案 A：徽标摘要卡（对齐 .plan-card 视觉族） ---- */
.note-card {
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-left: 2px solid var(--accent);
  border-radius: 0 $radius-md $radius-md 0;
  background: var(--bg-elevated);
}

.note-card-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.note-card-icon {
  display: inline-flex;
  font-size: $fs-sm;
  color: var(--accent);
}

.note-card-kind {
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--accent);
}

.note-card-toggle {
  margin-left: auto;
  padding: 0;
  border: none;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--text-secondary);
  }
}

.note-card-body {
  margin: $space-1 0 0;
  font-size: $fs-sm;
  line-height: 1.7;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ---- 方案 B：折叠详情行（对齐 .thinking-block 交互） ---- */
.note-row {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  align-self: flex-start;
  max-width: 100%;
  padding: 2px $space-2;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  text-align: left;
  cursor: pointer;

  &:hover {
    color: var(--text-secondary);
    background: var(--bg-surface);
  }

  &.is-open {
    border-color: var(--border-subtle);
    background: var(--bg-surface);
    color: var(--text-secondary);
    align-self: stretch;
    white-space: pre-wrap;
  }
}

.note-row-icon {
  display: inline-flex;
  flex-shrink: 0;
  font-size: $fs-sm;
}

.note-row-kind {
  flex-shrink: 0;
  font-weight: 600;
  color: var(--accent);
}

.note-row-text {
  min-width: 0;
}

/* ---- 方案 C：标签正文块 ---- */
.note-block {
  border-left: 2px solid var(--border-subtle);
  padding-left: $space-3;
}

.note-block-label {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.note-block-label-icon {
  display: inline-flex;
  font-size: $fs-xs;
}

.note-block-body {
  margin: $space-1 0 0;
  font-size: $fs-sm;
  line-height: 1.7;
  color: var(--text-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ---- 待定项 ---- */
.note-todo {
  margin: 0;
  padding-left: $space-5;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  font-size: $fs-sm;
  line-height: 1.7;
  color: var(--text-secondary);

  b {
    color: var(--text-primary);
  }
}
</style>
