<script setup lang="ts">
/**
 * 能力面板（会话状态条 Blocks 入口的 popover 内容）：
 * 技能（本会话可用）/ MCP（运行态服务器 × 工具数 + 配置态对账警示）/ 扩展状态三段。
 *
 * 为什么单独一栏而不是塞进上下文面板：三者都是「本会话挂了什么」的清单，
 * 与上下文面板的「token 占了多少」是两回事；混在一起时，MCP 明细把容量读数
 * 挤到弹层下半屏。
 *
 * 为什么这块不常驻消息区：扩展经 ctx.ui.setStatus / setWidget 上报的状态
 * （如 ponytail 的模式指示）此前渲染成状态条下方的常驻卡片，把消息流往下推。
 * 挪进这里后，会话窗口只留一枚图标入口。
 *
 * 数据来源：
 * - 技能：本会话命令清单里 source === 'skill' 的条目（omp 在会话建立后
 *   available_commands_update 上报，命令名带 skill: 前缀；未上报时退回
 *   listCapabilities 的技能清单兜底）。
 * - MCP：运行态取 get_state 的 mcpMounted（dumpTools 的 mcp__ 工具 + 提示词
 *   `xd://mcp__…` 设备路由合并，按配置里的服务器名分组），配置态取 listCapabilities
 *   （读盘，轻量），两者对不上即静默失败警示。
 * - 扩展状态：session.state.extStatuses / extWidgets，渲染交给 ExtensionWidgetCards
 *   （ANSI 清洗、上界裁剪、纯文本渲染都在那边，这里只管排位）。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon } from '@/components/MyUI'
import { listCapabilities } from '@/api/omp/commands'
import { fallbackSlashCommands } from '@/services/omp/skill-commands'
import { formatTokenCount } from '@/utils/format'
import ExtensionWidgetCards from './ExtensionWidgetCards.vue'
import {
  MCP_DEVICE_REF,
  groupMcpTools,
  type AgentStatus,
  type ChatMessage,
  type ExtensionWidgetLinesView,
  type ExtensionWidgetView,
} from '@/services/omp/transcript'

const props = defineProps<{
  status: AgentStatus
  /** 本会话 omp 上报的命令清单（含技能 / 扩展 / MCP 提示词）；空数组时退回能力清单 */
  commands: { name: string; description: string; source: string }[]
  statuses: ExtensionWidgetView[]
  widgets: ExtensionWidgetLinesView[]
  /** 会话工作区：项目级 MCP 配置（<cwd>/.omp/mcp.json）靠它才纳入配置态统计 */
  workspace?: string
  /** 会话消息流：「已用」视图从这里扫实际调用过的技能与 MCP */
  messages: ChatMessage[]
}>()

const { t } = useLocale()

/* ---------- 技能 ---------- */

/**
 * 去掉 omp 上报的 `skill:` 前缀。
 *
 * 实测 omp 的 available_commands 里技能命令名带前缀（`skill:${e.name}`），
 * 而桌面端的兜底清单（skill-commands.ts）用的是裸名——两条来源同名不同形，
 * 不归一的话切会话时面板里的技能名会突然多出一截前缀。
 */
function skillLabel(name: string): string {
  return name.startsWith('skill:') ? name.slice(6) : name
}

/**
 * 本会话技能清单。
 *
 * `live` = 来自 omp 的 available_commands_update，即引擎**真的注册了**
 * `/skill:<name>` 命令（本会话确实可用）。
 *
 * 兜底那份读的是磁盘扫描结果（~/.omp/agent/skills 等），与引擎实际是否注册
 * 不是一回事：`skills.enableSkillCommands` 关掉时引擎一条都不注册，面板却会
 * 照抄磁盘清单列出全部技能——展示的东西用户点下去用不了。兜底路径因此带
 * `live: false`，模板给一句口径说明，不再假装那就是本会话的可用集合。
 */
const skills = computed(() => {
  const live = props.commands.filter((command) => command.source === 'skill')
  const source = live.length ? live : fallbackSlashCommands().filter((command) => command.source === 'skill')
  return {
    live: live.length > 0,
    entries: source.map((command) => ({ name: skillLabel(command.name), description: command.description })),
  }
})

/* ---------- 本会话已用（从转录扫实际调用） ---------- */

/** 已用条目：名称 + 调用次数 */
interface UsedEntry {
  name: string
  count: number
}

/** 面板视图：默认「已用」——用户打开这面板多半只想确认这场会话动用了什么 */
const scope = ref<'used' | 'all'>('used')

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

/**
 * 从转录扫「实际调用过」的技能与 MCP 服务器（宽容解析，认得多少算多少）：
 * - MCP：工具调用名带 mcp__ 前缀（rpc-ui 会话的顶层工具形态）；普通 RPC 会话里
 *   MCP 工具是 xd 设备，真实调用形态是 `write` + argsText 里的 `xd://mcp__…`，
 *   两种都要认——只认前者的话 MCP「已用」永远是空的；
 * - 技能：用户文本 / 本地命令里的 /skill:<名>（显式调用）；read 的 argsText 含
 *   SKILL.md 路径（自动匹配加载手册的实际动作，路径末段即技能名）；工具名恰为
 *   skill 时解析其参数（前瞻兼容）。
 */
const usage = computed(() => {
  const skills = new Map<string, number>()
  const mcpTools = new Map<string, number>()
  for (const message of props.messages) {
    for (const match of `${message.command ?? ''}\n${message.text}`.matchAll(/\/skill:([\w.-]+)/g)) {
      bump(skills, match[1])
    }
    for (const tool of message.tools) {
      if (tool.name === 'skill') {
        const m = /"(?:skill|command|name)"\s*:\s*"([^"]+)"/.exec(tool.argsText) ?? /^"([\w.-]+)"$/.exec(tool.argsText.trim())
        if (m) bump(skills, m[1])
      } else if (tool.name === 'read') {
        const m = /[\\/]([\w.-]+)[\\/]+SKILL\.md/i.exec(tool.argsText)
        if (m) bump(skills, m[1])
      }
      // 顶层 mcp__ 工具与 xd:// 设备调用统一按工具名计数，分组交给 groupMcpTools。
      // 先做子串短路再跑正则：`argsText` 对 write/edit 是整份文件内容，面板打开
      // 期间每帧都会重扫一遍，全文正则没必要跑在不含设备路由的调用上。
      const deviceNames = tool.argsText.includes('xd://mcp__')
        ? [...tool.argsText.matchAll(MCP_DEVICE_REF)].map((match) => match[1])
        : []
      for (const name of [tool.name, ...deviceNames]) {
        if (name.startsWith('mcp__')) bump(mcpTools, name)
      }
    }
  }
  return { skills, mcpTools }
})

const usedSkills = computed<UsedEntry[]>(() => [...usage.value.skills].map(([name, count]) => ({ name, count })))

/** 已用技能的描述（tooltip）：从可用清单按名对齐，对不上就没有 */
function usedSkillDesc(name: string): string {
  return skills.value.entries.find((skill) => skill.name === name)?.description ?? ''
}

/* ---------- MCP ---------- */

/**
 * 配置态：启用的服务器名清单。组件由 v-if 懒挂载（popover 打开才建树），setup 即拉
 * 一次能力快照（读盘，轻量）——每次打开都是新值，不必常驻轮询。
 * 拿不到（预览态/失败）时为 null —— 只在确有配置的情况下才提示失败，避免误报。
 *
 * 这份名字不只是给计数用：工具名里的服务器段经过 omp 清洗（`chrome-devtools` →
 * `chrome_devtools`），只有按配置原名做最长前缀匹配才能把工具归到正确的服务器上。
 *
 * 前提是「懒挂载」一直成立（上游 v-if + 会话级 capabilityPanelOpen）。哪天改成常驻
 * 挂载，这行就得跟着挂到「开关切到打开」或 cwd 变化上，否则配置态会停在首帧——
 * 运行态有 refreshState 兜着，配置态没有。
 */
const configuredMcpNames = ref<string[] | null>(null)

void listCapabilities(props.workspace || undefined)
  .then((snapshot) => {
    configuredMcpNames.value = snapshot.mcpServers.filter((entry) => entry.enabled).map((entry) => entry.name)
  })
  .catch(() => {
    configuredMcpNames.value = null
  })

/** 已用 MCP：按服务器聚合调用次数（顶层 mcp__ 工具与 xd:// 设备调用同列） */
const usedMcp = computed<UsedEntry[]>(() => {
  const counts = usage.value.mcpTools
  if (counts.size === 0) return []
  const groups = groupMcpTools(
    [...counts.keys()].map((name) => ({ name, tokens: 0 })),
    configuredMcpNames.value ?? [],
  )
  return groups.map((group) => ({
    name: group.server,
    count: group.tools.reduce((sum, tool) => sum + (counts.get(tool) ?? 0), 0),
  }))
})

/** 运行态：本会话已挂载的 MCP 工具，按服务器分组（含提示词路由推导的条目） */
const mcpServers = computed(() => groupMcpTools(props.status.mcpMounted, configuredMcpNames.value ?? []))

const mcpServerCount = computed(() => mcpServers.value.length)

const mcpToolCount = computed(() => props.status.mcpMounted.length)

/** 已挂载的服务器里有多少个是配置里启用的（不在配置里的条目——插件/内置——不计入对账） */
const loadedConfiguredCount = computed(() => {
  const configured = configuredMcpNames.value
  if (!configured) return 0
  const loaded = new Set(mcpServers.value.map((entry) => entry.server))
  return configured.filter((name) => loaded.has(name)).length
})

/**
 * MCP 加载警示：有启用的配置但一个工具都没挂上 = 全部静默失败（握手失败只进
 * omp 日志，界面上原本毫无痕迹）；部分挂上时也提示，方便发现个别服务器挂了。
 *
 * 运行态来自 get_state，会话首帧未到 / refreshState 在途时还是空数组——此时判
 * 'none' 会对着一个还在加载的会话喊「N 个配置全挂了」。因此「会话已经产出过状态帧」
 * 是前置条件（sessionId 为空即启动未完成）。
 *
 * 有挂载 ≠ 握手成功：omp 对连不上的服务器仍会挂上工具缓存里的路由。措辞因此收敛到
 * 「已挂载」，不宣称「已连通」。
 */
const mcpWarning = computed<'none' | 'partial' | null>(() => {
  const configured = configuredMcpNames.value?.length ?? 0
  if (configured <= 0) return null
  if (!props.status.sessionId) return null
  if (mcpToolCount.value === 0) return 'none'
  if (loadedConfiguredCount.value < configured) return 'partial'
  return null
})

/* ---------- 扩展状态 ---------- */

/** 没有扩展在说话就不占位：空一块比不渲染更难解释 */
const hasExt = computed(() => props.statuses.length > 0 || props.widgets.length > 0)
</script>

<template>
  <div class="capability-panel">
    <!-- 视图切换：已用（默认，只看本会话实际调用过的）/ 全部（原清单） -->
    <el-radio-group v-model="scope" size="small" class="scope-switch">
      <el-radio-button value="used">{{ t('omp.capPanelUsed') }}</el-radio-button>
      <el-radio-button value="all">{{ t('omp.capPanelAll') }}</el-radio-button>
    </el-radio-group>

    <template v-if="scope === 'used'">
      <p v-if="usedSkills.length === 0 && usedMcp.length === 0" class="panel-hint">
        {{ t('omp.capPanelUsedEmpty') }}
      </p>

      <section v-if="usedSkills.length" class="panel-section">
        <div class="section-head">
          <MyIcon name="Collection" class="section-icon" />
          <span class="section-title">{{ t('omp.capPanelSkills') }}</span>
          <span class="section-count">{{ usedSkills.length }}</span>
        </div>
        <ul class="entry-list">
          <li v-for="skill in usedSkills" :key="skill.name" class="entry-item">
            <span class="entry-name" :title="usedSkillDesc(skill.name) || skill.name">{{ skill.name }}</span>
            <span class="entry-meta">{{ t('omp.capPanelUsedTimes', { n: skill.count }) }}</span>
          </li>
        </ul>
      </section>

      <section v-if="usedMcp.length" class="panel-section">
        <div class="section-head">
          <MyIcon name="Connection" class="section-icon" />
          <span class="section-title">{{ t('omp.capPanelMcp') }}</span>
          <span class="section-count">{{ usedMcp.length }}</span>
        </div>
        <ul class="entry-list">
          <li v-for="entry in usedMcp" :key="entry.name" class="entry-item">
            <span class="entry-name" :title="entry.name">{{ entry.name }}</span>
            <span class="entry-meta">{{ t('omp.capPanelUsedTimes', { n: entry.count }) }}</span>
          </li>
        </ul>
      </section>
    </template>

    <template v-else>
    <p v-if="skills.entries.length === 0 && mcpServerCount === 0 && !hasExt" class="panel-hint">
      {{ t('omp.capPanelEmpty') }}
    </p>

    <section v-if="skills.entries.length" class="panel-section">
      <div class="section-head">
        <MyIcon name="Collection" class="section-icon" />
        <span class="section-title">{{ t('omp.capPanelSkills') }}</span>
        <span class="section-count">{{ skills.entries.length }}</span>
      </div>
      <!-- 兜底清单来自磁盘扫描，不等于引擎本会话注册的集合：说清口径，别让用户以为都能用 -->
      <p v-if="!skills.live" class="panel-hint">{{ t('omp.capPanelSkillsScanned') }}</p>
      <ul class="entry-list">
        <li v-for="skill in skills.entries" :key="skill.name" class="entry-item">
          <span class="entry-name" :title="skill.name">{{ skill.name }}</span>
          <span class="entry-desc" :title="skill.description">{{ skill.description || '—' }}</span>
        </li>
      </ul>
    </section>

    <!-- MCP：已挂载的服务器与工具数（配置态启用数用于对账） -->
    <section v-if="mcpServerCount > 0 || (configuredMcpNames?.length ?? 0) > 0" class="panel-section">
      <div class="section-head">
        <MyIcon name="Connection" class="section-icon" />
        <span class="section-title">{{ t('omp.capPanelMcp') }}</span>
        <span class="section-count">{{ mcpToolCount }}</span>
      </div>
      <ul v-if="mcpServerCount > 0" class="entry-list">
        <li v-for="entry in mcpServers" :key="entry.server" class="entry-item">
          <span class="entry-name" :title="entry.server">{{ entry.server }}</span>
          <span class="entry-meta">
            <template v-if="entry.tokens > 0">
              {{ t('omp.contextMcpServerTools', { n: entry.tools.length }) }} · {{ formatTokenCount(entry.tokens) }}
            </template>
            <template v-else>{{ t('omp.contextMcpServerTools', { n: entry.tools.length }) }}</template>
          </span>
        </li>
      </ul>
      <p v-else class="panel-hint">{{ t('omp.capPanelMcpNone') }}</p>
    </section>
    </template>

    <!-- 静默失败警示：配置态与运行态对不上（握手失败只进 omp 日志，此处补足现场提示）。
         面板级渲染——「已用」是默认视图，藏进「全部」分支等于握手失败的用户打开看不到
         role="alert"（旧 ContextPanel 打开即见，ocr 第三轮审计） -->
    <p v-if="mcpWarning === 'none'" class="panel-warning" role="alert">
      {{ t('omp.contextMcpNoneWarning', { configured: configuredMcpNames?.length ?? 0 }) }}
    </p>
    <p v-else-if="mcpWarning === 'partial'" class="panel-warning" role="alert">
      {{ t('omp.contextMcpPartialWarning', { configured: configuredMcpNames?.length ?? 0, loaded: loadedConfiguredCount }) }}
    </p>

    <!-- 扩展状态：渲染（清洗 / 封顶 / 纯文本）都在 ExtensionWidgetCards，这里只管排位 -->
    <section v-if="hasExt" class="panel-section">
      <div class="section-head">
        <MyIcon name="Box" class="section-icon" />
        <span class="section-title">{{ t('omp.capPanelExtensions') }}</span>
        <span class="section-count">{{ statuses.length + widgets.length }}</span>
      </div>
      <ExtensionWidgetCards :statuses="statuses" :widgets="widgets" />
    </section>
  </div>
</template>

<style scoped lang="scss">
.capability-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  min-width: 296px;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.panel-section {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-width: 0;
}

.scope-switch {
  align-self: flex-start;
}

.section-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding-bottom: $space-1;
  border-bottom: 1px solid var(--border-subtle);
}

.section-icon {
  font-size: 13px;
  color: var(--text-tertiary);
}

.section-title {
  flex: 1;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.section-count {
  font-family: $font-mono;
  color: var(--text-tertiary);
}

.entry-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin: 0;
  padding: 0;
  list-style: none;
  /* 技能可达 80+ 条、MCP 可达十数个服务器：整段封顶并内部滚动，
     否则弹层会被撑到视口之外 */
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.entry-item {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  min-width: 0;
}

.entry-name {
  flex-shrink: 0;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  color: var(--text-primary);
}

.entry-desc {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-tertiary);
}

.entry-meta {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

/* 配置态与运行态不符的警示：比 hint 更醒目一档 */
.panel-warning {
  margin: 0;
  padding: $space-2 $space-3;
  border: 1px solid var(--warning);
  border-radius: $radius-md;
  background: var(--bg-surface);
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-secondary);
}

.panel-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-disabled);
}
</style>
