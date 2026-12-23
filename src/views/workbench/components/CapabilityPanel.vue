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
 * - MCP：运行态取 get_state 的 mcpMounted（dumpTools 的 mcp__ 工具 + 提示词里的
 *   MCP 命令清单合并——18.x 是 `xd://mcp__…` 设备路由，19.x 是反引号命令名，按配置里
 *   的服务器名分组），配置态取 listCapabilities（读盘，轻量），两者对不上即静默失败警示。
 *   **本会话启停开关与清单同在「已用」视图**（默认视图）：关一台服务器后不必切 tab
 *   就能看它从清单里消失。
 * - 扩展状态：session.state.extStatuses / extWidgets，渲染交给 ExtensionWidgetCards
 *   （ANSI 清洗、上界裁剪、纯文本渲染都在那边，这里只管排位）。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon } from '@/components/MyUI'
import { listCapabilities } from '@/api/omp/commands'
import { fallbackSlashCommands } from '@/services/omp/skill-commands'
import { formatTokenCount } from '@/utils/format'
import { deriveRuntimeCapabilities } from '@/services/omp/runtime-capabilities'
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
  /** 本会话允许加载的 MCP 服务器名（默认集 ∪ 本会话打开 − 本会话关闭，见 session-mcp-overrides） */
  sessionMcpAllowed?: string[]
  /** 新会话的 MCP 默认加载集（全局启用 − 设置页排除）：用来区分「默认加载」与「本会话临时打开」 */
  mcpDefaultSet?: string[]
  /** 引擎支持会话级 MCP 热重载：开关不再重开会话，提示文案据此切换 */
  liveMcpReload?: boolean
}>()

const emit = defineEmits<{
  /**
   * 翻转某服务器的本会话开关；宿主负责写覆盖表并重启会话。
   *
   * `unlisted=true` 表示这台服务器在 mcp.json 里是 `enabled: false`，宿主要先写
   * 用户级 `enabledServers` 名单解禁它，否则 overlay 剔不掉也加不回来。
   */
  'toggle-session-mcp': [name: string, allowed: boolean, unlisted: boolean]
  /** 运行只读的 omp 命令（如 /memory view、/workflows） */
  'run-command': [command: string]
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

/**
 * 配置里的全部服务器（含 `enabled: false`）。
 *
 * 会话级开关要看到它们：用户的典型场景正是「dbx 在 mcp.json 里是 enabled:false，
 * 测试时想在本会话临时打开」——只列 enabled 的话这条根本不出现。
 *
 * 这些行**可开**（不再是置灰指路）：宿主会先写用户级 mcp.json 的 `enabledServers`
 * 名单解禁它，再重启会话。`disabledExtensions` 只能把服务器从发现结果里剔掉，
 * 不能反过来启用全局停用项；`enabledServers` 是引擎唯一认的覆盖通道。
 */
const mcpEntries = ref<{ name: string; enabled: boolean }[] | null>(null)

void listCapabilities(props.workspace || undefined)
  .then((snapshot) => {
    configuredMcpNames.value = snapshot.mcpServers.filter((entry) => entry.enabled).map((entry) => entry.name)
    mcpEntries.value = snapshot.mcpServers.map((entry) => ({ name: entry.name, enabled: entry.enabled }))
  })
  .catch(() => {
    configuredMcpNames.value = null
    mcpEntries.value = null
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

/** 服务器名 → 调用次数（给「已挂载」清单的同一行叠加「本会话用过几次」） */
const usedMcpCounts = computed(() => new Map(usedMcp.value.map((entry) => [entry.name, entry.count])))

/**
 * MCP 段行数据：**运行态为主，调用记录兜底**。
 *
 * 运行态（get_state 的 mcpMounted）带工具数与 token 估算，是用户要看的量；本会话
 * 调用次数叠加在同行——此前「调用 N 次」与「N 个工具」分列两个视图，同一台服务器
 * 在两处各显示一半信息，用户得来回切 tab 才能拼出全貌。
 *
 * 运行态为空（会话首帧未到 / 读盘失败）时回落调用记录：那种情况下只剩
 * 「用过哪些服务器」可显示，好过整段消失。
 */
const mcpRows = computed(() => {
  if (mcpServers.value.length > 0) {
    return mcpServers.value.map((entry) => ({
      server: entry.server,
      // 命名空间聚合的服务器只有一个条目，但 toolCount 才是真实工具数
      tools: entry.toolCount,
      tokens: entry.tokens,
      used: usedMcpCounts.value.get(entry.server) ?? 0,
    }))
  }
  return usedMcp.value.map((entry) => ({ server: entry.name, tools: 0, tokens: 0, used: entry.count }))
})

/** 运行态：本会话已挂载的 MCP 工具，按服务器分组（含提示词路由推导的条目） */
const mcpServers = computed(() => groupMcpTools(props.status.mcpMounted, configuredMcpNames.value ?? []))

const mcpServerCount = computed(() => mcpServers.value.length)

/** 已挂载工具总数：命名空间条目按聚合的 toolCount 计，普通条目每条 1 */
const mcpToolCount = computed(() => mcpServers.value.reduce((sum, entry) => sum + entry.toolCount, 0))

/**
 * 本会话「本该加载」的配置服务器：本会话允许集 ∩ 配置里已登记的。
 *
 * 对账（警示 / 部分加载提示）必须用这份，不能用 `configuredMcpNames`：默认全禁
 * 语义下没进允许集的服务器当然不挂载，算进去就成了「配置了却一个都没起来」的假警报。
 */
const expectedMcpNames = computed(() => {
  const allowed = new Set(props.sessionMcpAllowed ?? [])
  return (configuredMcpNames.value ?? []).filter((name) => allowed.has(name))
})

/** 已挂载的服务器里有多少个是本会话期望加载的（不在配置里的条目——插件/内置——不计入对账） */
const loadedConfiguredCount = computed(() => {
  const loaded = new Set(mcpServers.value.map((entry) => entry.server))
  return expectedMcpNames.value.filter((name) => loaded.has(name)).length
})

/**
 * MCP 加载警示：本会话期望加载的服务器一个工具都没挂上（握手失败只进 omp 日志，
 * 界面上原本毫无痕迹）；部分挂上时也提示，方便发现个别服务器挂了。
 *
 * 运行态来自 get_state，会话首帧未到 / refreshState 在途时还是空数组——此时判
 * 'none' 会对着一个还在加载的会话喊「N 个配置全挂了」。因此「会话已经产出过状态帧」
 * 是前置条件（sessionId 为空即启动未完成）。
 *
 * 有挂载 ≠ 握手成功：omp 对连不上的服务器仍会挂上工具缓存的路由。措辞因此收敛到
 * 「已挂载」，不宣称「已连通」；反过来，运行态为空也可能是引擎换了清单形态而没被
 * 识别（18.x 的 xd:// 路由 / 19.x 的反引号命令名），警示文案不能断言是握手失败。
 */
const mcpWarning = computed<'none' | 'partial' | null>(() => {
  const expected = expectedMcpNames.value.length
  if (expected <= 0) return null
  if (!props.status.sessionId) return null
  if (mcpToolCount.value === 0) return 'none'
  if (loadedConfiguredCount.value < expected) return 'partial'
  return null
})

/* ---------- 会话级启停 ---------- */

/**
 * 本会话启停段要列的服务器 = 配置里的全部条目（含全局停用的）。
 *
 * 全局停用的行**可开**：宿主会先写用户级 `enabledServers` 名单解禁它，再重启会话
 * （实测 omp 18.18.6 认这个覆盖，`disabledExtensions` 只能减不能加）。
 * 代价是这份名单跨客户端可见，所以只在用户显式打开时才写，关闭时移除。
 */
const sessionToggleable = computed(() =>
  [...(mcpEntries.value ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
)

/** 该服务器本会话是否加载（默认不加载，白名单或本会话临时打开才加载） */
function isSessionAllowed(name: string): boolean {
  return (props.sessionMcpAllowed ?? []).includes(name)
}

/**
 * 未加载时的口径，三种：
 * - 全局停用（`enabled: false`）：打开 = 本会话临时解禁；
 * - 在默认集里却被本会话关掉：用户主动关的；
 * - 不在默认集里（设置页排除了）：默认不加载。
 *
 * 「在默认集里」不再等同于「全局启用」——设置页可以把某个全局启用的服务器排除出
 * 默认集，那种行要显示「已排除」，让用户知道去哪恢复。
 */
function sessionOffHint(name: string, globallyEnabled: boolean): string {
  if (!globallyEnabled) return t('omp.capMcpGlobalOffSessionHint')
  if ((props.mcpDefaultSet ?? []).includes(name)) return t('omp.capMcpSessionBlockedHint')
  return t('omp.capMcpExcludedHint')
}

/* ---------- 扩展状态 ---------- */

/** 没有扩展在说话就不占位：空一块比不渲染更难解释 */
const hasExt = computed(() => props.statuses.length > 0 || props.widgets.length > 0)

/** omp 当前会话真实注册的工具与命令，不另建第二套能力注册表 */
const runtimeCapabilities = computed(() =>
  deriveRuntimeCapabilities(props.status.runtimeTools ?? [], props.commands),
)

function runtimeStatusLabel(status: (typeof runtimeCapabilities.value)[number]['status']): string {
  if (status === 'tool') return t('omp.capRuntimeTool')
  if (status === 'command') return t('omp.capRuntimeCommand')
  return t('omp.capRuntimeUnavailable')
}
</script>

<template>
  <div class="capability-panel">
    <!-- 视图切换：已用（默认，只看本会话实际调用过的）/ 全部（原清单） -->
    <el-radio-group v-model="scope" size="small" class="scope-switch">
      <el-radio-button value="used">{{ t('omp.capPanelUsed') }}</el-radio-button>
      <el-radio-button value="all">{{ t('omp.capPanelAll') }}</el-radio-button>
    </el-radio-group>

    <section class="panel-section runtime-section">
      <div class="section-head">
        <MyIcon name="Blocks" class="section-icon" />
        <span class="section-title">{{ t('omp.capRuntimeTitle') }}</span>
      </div>
      <ul class="entry-list runtime-list">
        <li v-for="cap in runtimeCapabilities" :key="cap.key" class="entry-item runtime-row">
          <span class="entry-name">{{ t(cap.labelKey) }}</span>
          <span class="entry-meta" :class="`is-${cap.status}`">{{ runtimeStatusLabel(cap.status) }}</span>
          <button
            v-if="cap.action && cap.status !== 'unavailable'"
            type="button"
            class="runtime-action"
            @click="emit('run-command', cap.action!)"
          >{{ t('omp.capRuntimeRun') }}</button>
          <span v-else class="runtime-command">{{ cap.command }}</span>
        </li>
      </ul>
      <p class="panel-hint">{{ t('omp.capRuntimeHint') }}</p>
    </section>

    <template v-if="scope === 'used'">
      <p v-if="usedSkills.length === 0 && usedMcp.length === 0 && !sessionToggleable.length" class="panel-hint">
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

      <section v-if="mcpRows.length || sessionToggleable.length" class="panel-section">
        <div class="section-head">
          <MyIcon name="Connection" class="section-icon" />
          <span class="section-title">{{ t('omp.capPanelMcp') }}</span>
          <span v-if="mcpRows.length" class="section-count">{{ mcpRows.length }}</span>
        </div>
        <ul v-if="mcpRows.length" class="entry-list mcp-usage-list">
          <li v-for="row in mcpRows" :key="row.server" class="entry-item">
            <span class="entry-name" :title="row.server">{{ row.server }}</span>
            <span class="entry-meta">
              <template v-if="row.tools > 0">
                {{ t('omp.contextMcpServerTools', { n: row.tools }) }}
                <template v-if="row.tokens > 0"> · {{ formatTokenCount(row.tokens) }}</template>
                · {{ t('omp.capPanelUsedTimes', { n: row.used }) }}
              </template>
              <template v-else>{{ t('omp.capPanelUsedTimes', { n: row.used }) }}</template>
            </span>
          </li>
        </ul>
        <p v-else class="panel-hint">{{ t('omp.capPanelMcpNone') }}</p>
        <!-- 管控开关：与清单同段。原来是「全部」视图里的独立一节，而「已用」是默认
             视图——用户打开面板想临时关台服务器得先切 tab，关完还要切回去看有没有生效。 -->
        <div v-if="sessionToggleable.length" class="mcp-session-block">
          <p class="panel-hint">{{ t(props.liveMcpReload ? 'omp.capMcpSessionHintLive' : 'omp.capMcpSessionHint') }}</p>
          <ul class="entry-list">
            <li v-for="entry in sessionToggleable" :key="`session-${entry.name}`" class="entry-item session-row">
              <span class="entry-name" :title="entry.name">{{ entry.name }}</span>
              <span v-if="!isSessionAllowed(entry.name)" class="entry-meta session-hint">
                {{ sessionOffHint(entry.name, entry.enabled) }}
              </span>
              <el-switch
                :model-value="isSessionAllowed(entry.name)"
                size="small"
                :aria-label="t('omp.capMcpSessionToggle', { name: entry.name })"
                @change="(value: string | number | boolean) => emit('toggle-session-mcp', entry.name, Boolean(value), !entry.enabled)"
              />
            </li>
          </ul>
        </div>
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
    <section v-if="mcpServerCount > 0 || (mcpEntries?.length ?? 0) > 0" class="panel-section">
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
              {{ t('omp.contextMcpServerTools', { n: entry.toolCount }) }} · {{ formatTokenCount(entry.tokens) }}
            </template>
            <template v-else>{{ t('omp.contextMcpServerTools', { n: entry.toolCount }) }}</template>
          </span>
        </li>
      </ul>
      <p v-else class="panel-hint">{{ t('omp.capPanelMcpNone') }}</p>

      <!-- 本会话启停已挪到「已用」视图（默认视图）：那里同时显示清单与开关，
           关掉一台服务器后不必切 tab 就能确认它从清单里消失。 -->
    </section>
    </template>

    <!-- 静默失败警示：配置态与运行态对不上（握手失败只进 omp 日志，此处补足现场提示）。
         面板级渲染——「已用」是默认视图，藏进「全部」分支等于握手失败的用户打开看不到
         role="alert"（旧 ContextPanel 打开即见，ocr 第三轮审计） -->
    <p v-if="mcpWarning === 'none'" class="panel-warning" role="alert">
      {{ t('omp.contextMcpNoneWarning', { configured: expectedMcpNames.length }) }}
    </p>
    <p v-else-if="mcpWarning === 'partial'" class="panel-warning" role="alert">
      {{ t('omp.contextMcpPartialWarning', { configured: expectedMcpNames.length, loaded: loadedConfiguredCount }) }}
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

/* MCP 段里「已挂载清单」与「会话启停」是上下两份清单（开关已从「全部」视图并到
   默认的「已用」视图）：两份都吃满 260px 会把弹层撑到视口外，而两者分工不同——
   前者是「挂了什么」，行短信息密，给足；后者是「要开哪台」，行高且带开关，
   给一半就够。开关量远大于清单量的场景（全停用下逐个解禁）靠外层弹层滚动兜底。 */
.mcp-session-block > .entry-list {
  max-height: 132px;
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

.runtime-row {
  align-items: center;
}

.runtime-row .entry-meta.is-tool {
  color: var(--success);
}

.runtime-row .entry-meta.is-command {
  color: var(--info);
}

.runtime-row .entry-meta.is-unavailable {
  color: var(--text-disabled);
}

.runtime-action,
.runtime-command {
  flex-shrink: 0;
  margin-left: auto;
  font-size: var(--font-size-metadata);
}

.runtime-action {
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--accent);
  cursor: pointer;
}

.runtime-action:hover {
  border-color: var(--accent);
  background: var(--accent-subtle);
}

.runtime-action:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.runtime-command {
  color: var(--text-disabled);
  font-family: var(--font-mono);
}

/* 本会话启停段：与上方「已挂载」清单拉开一档，避免看成同一份数据的两列 */
.mcp-session-block {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding-top: $space-2;
  border-top: 1px dashed var(--border-subtle);
}

.session-row {
  align-items: center;
  justify-content: space-between;
}

.session-hint {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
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
