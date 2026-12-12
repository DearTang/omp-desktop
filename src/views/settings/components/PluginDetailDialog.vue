<script setup lang="ts">
/**
 * 插件详情对话框：概览（来源/路径/版本/启停）+ 能力（extensions/skills 清单、
 * features 开关）+ 安全（安检徽标与重扫入口）。数据由父面板喂，动作全部转发。
 *
 * 「具体能做什么」优先取安检记录里的 AI 技能摘要（现成最佳描述源）；
 * 未扫描时列技能名并提示先扫描。features 只有 manifest 声明过的插件才有（omp 限制）。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, toast } from '@/components/MyUI'
import { pluginFeatures } from '@/api/omp/commands'
import type { PluginSecurityStatus, SkillSecurityVerdict } from '@/api/omp/types'

defineOptions({ name: 'PluginDetailDialog' })

const props = defineProps<{
  modelValue: boolean
  /** npm 或市场插件统一拍平的展示行 */
  plugin: {
    kind: 'npm' | 'market'
    name: string
    version: string
    description: string
    path: string
    scope: string
    marketplace: string
    homepage: string
    enabled: boolean
    extensionCount: number
    skillCount: number
    enabledFeatures: string[]
    availableFeatures: string[]
    managedBy?: string
    isLinked?: boolean
  } | null
  securityStatus: PluginSecurityStatus | undefined
  skillVerdicts: SkillSecurityVerdict[]
  busy: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  rescan: [pluginId: string, name: string]
  'toggle-enabled': [name: string, enabled: boolean]
}>()

const { t } = useLocale()

/** features 开关的本地态：omp 只在 npm 插件上可靠支持，市场插件显示说明 */
const features = ref<{ enabled: string[]; available: string[]; supported: boolean }>({
  enabled: [],
  available: [],
  supported: false,
})
const featuresBusy = ref(false)

/**
 * features 请求的身份：打开 A 关闭后立刻打开 B 时，A 的迟到响应会覆盖 B 的列表；
 * 随后 `toggleFeature` 用这份 enabled 拼全量 set 发给 B，等于把 A 的开关写进 B。
 * 每次请求自增，resolve 后比对才写回（与 PluginsPanel 的 generation 模式一致）。
 */
let featuresGeneration = 0

watch(
  () => [props.modelValue, props.plugin?.name],
  async ([open, name]) => {
    const generation = ++featuresGeneration
    // 切换插件/关闭时先清空：否则上一个 npm 插件的开关会残留在下一个插件上
    features.value = { enabled: [], available: [], supported: false }
    if (!open || !name || props.plugin?.kind !== 'npm') {
      // 上一代请求还在飞时关框：它的 finally 因世代不匹配会跳过复位，
      // 这里补一次，避免 featuresBusy 留成脏 true（虽无可见症状，但会被复用）。
      featuresBusy.value = false
      return
    }
    featuresBusy.value = true
    try {
      const result = await pluginFeatures(String(name))
      if (generation !== featuresGeneration) return
      features.value = {
        enabled: result.enabledFeatures,
        available: result.availableFeatures,
        supported: result.availableFeatures.length > 0,
      }
    } catch {
      if (generation !== featuresGeneration) return
      features.value = { enabled: [], available: [], supported: false }
    } finally {
      if (generation === featuresGeneration) featuresBusy.value = false
    }
  },
  { immediate: true },
)

const securityBadge = computed(() => {
  const status = props.securityStatus
  if (!status || status.skillCount === 0) return null
  switch (status.status) {
    case 'clean':
      return { text: t('omp.securityBadgeClean'), cls: 'ok' }
    case 'warn':
      return { text: t('omp.securityBadgeWarn'), cls: 'warn' }
    case 'risky':
      return { text: t('omp.securityBadgeRisky'), cls: 'danger' }
    case 'error':
      return { text: t('omp.securityBadgeError'), cls: 'warn' }
    default:
      return { text: status.stale ? t('omp.securityBadgeStale') : t('omp.securityBadgeUnscanned'), cls: 'ghost' }
  }
})

/** 被隔离的技能数：这些技能在 omp 侧被 disabledExtensions 硬禁用，列出来也调不动 */
const quarantinedCount = computed(() => props.securityStatus?.quarantinedSkills.length ?? 0)

const pluginSourceLabel = computed(() => {
  const plugin = props.plugin
  if (!plugin) return ''
  if (plugin.kind !== 'npm') return `${t('omp.pluginSourceMarket')} · ${plugin.marketplace}`
  if (plugin.managedBy === 'ompDesktop') return t('omp.pluginSourceBuiltin')
  if (plugin.isLinked) return t('omp.pluginSourceLinked')
  return t('omp.pluginSourceNpm')
})

/** 能力开关：omp plugin features --enable/--disable（全量 set 语义） */
async function toggleFeature(name: string, enabled: boolean): Promise<void> {
  if (!props.plugin || featuresBusy.value) return
  // 与加载路径共用同一个世代号：切换插件后，上一个插件迟到的 toggle 结果不能
  // 写进当前插件的 features —— 否则再点任一开关时，enable/disable 会按旧列表计算，
  // 把上一个插件的能力名发给当前插件。
  const generation = featuresGeneration
  const pluginName = props.plugin.name
  featuresBusy.value = true
  try {
    const enable = enabled
      ? [...features.value.enabled, name]
      : features.value.enabled.filter((item) => item !== name)
    const disable = features.value.available.filter((item) => !enable.includes(item))
    const result = await pluginFeatures(pluginName, enable, disable)
    if (generation !== featuresGeneration || props.plugin?.name !== pluginName) return
    features.value.enabled = result.enabledFeatures
    features.value.available = result.availableFeatures
    toast(t('omp.pluginFeatureToggled', { name, state: t(enabled ? 'common.enabled' : 'common.disabled') }), {
      type: 'success',
    })
  } catch (error) {
    if (generation !== featuresGeneration || props.plugin?.name !== pluginName) return
    toast(error instanceof Error ? error.message : String(error), { type: 'error' })
  } finally {
    if (generation === featuresGeneration) featuresBusy.value = false
  }
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="(plugin?.name ?? '') + (plugin?.version ? ' · ' + plugin.version : '')"
    width="640px"
    appendToBody
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <template v-if="plugin">
      <!-- 概览 -->
      <section class="pd-section">
        <h4 class="pd-title">{{ t('omp.pluginDetailOverview') }}</h4>
        <div class="pd-grid">
          <span class="pd-label">{{ t('omp.pluginDetailSource') }}</span>
          <span>{{ pluginSourceLabel }}</span>
          <span class="pd-label">{{ t('omp.pluginDetailScope') }}</span>
          <span>{{ plugin.scope }}</span>
          <span class="pd-label">{{ t('omp.pluginDetailPath') }}</span>
          <span class="mono pd-path" :title="plugin.path">{{ plugin.path }}</span>
        </div>
        <p v-if="plugin.description" class="pd-desc">{{ plugin.description }}</p>
        <div class="pd-row">
          <el-switch
            :model-value="plugin?.enabled ?? false"
            size="small"
            :disabled="busy"
            @change="(value: string | number | boolean) => plugin && emit('toggle-enabled', plugin.name, Boolean(value))"
          />
          <span class="pd-switch-label">{{ t('omp.pluginDetailEnabled') }}</span>
        </div>
      </section>

      <!-- 能力 -->
      <section class="pd-section">
        <h4 class="pd-title">{{ t('omp.pluginDetailCapabilities') }}</h4>
        <p class="pd-meta">
          {{ t('omp.pluginCaps', { e: plugin.extensionCount, s: plugin.skillCount }) }}
        </p>
        <!-- 被隔离的技能在 omp 侧被 disabledExtensions 硬禁用，能力区列出来却不能用；
             一行点明数量与去处，比让用户对着「列了 N 个但一个都调不动」猜要好。 -->
        <p v-if="quarantinedCount > 0" class="pd-note pd-quarantine">
          {{ t('omp.pluginQuarantinedHint', { n: quarantinedCount }) }}
        </p>
        <template v-if="plugin.kind === 'npm' && features.supported">
          <div v-for="name in features.available" :key="name" class="pd-feature">
            <span class="pd-feature-name">{{ name }}</span>
            <el-switch
              :model-value="features.enabled.includes(name)"
              size="small"
              :disabled="featuresBusy"
              @change="(value: string | number | boolean) => toggleFeature(name, Boolean(value))"
            />
          </div>
          <p class="pd-note">{{ t('omp.pluginFeatureNote') }}</p>
        </template>
        <p v-else class="pd-note">{{ t('omp.pluginFeatureNone') }}</p>
        <div v-if="plugin.skillCount > 0" class="pd-skills">
          <div v-for="verdict in skillVerdicts" :key="verdict.name" class="pd-skill">
            <span class="pd-skill-name mono">{{ verdict.name }}</span>
            <span class="pd-skill-badge" :class="verdict.verdict">{{ verdict.verdict }}</span>
            <p v-if="verdict.summary" class="pd-skill-summary">{{ verdict.summary }}</p>
          </div>
          <p v-if="skillVerdicts.length === 0" class="pd-note">{{ t('omp.pluginSkillsScanFirst') }}</p>
        </div>
      </section>

      <!-- 安全 -->
      <section class="pd-section">
        <h4 class="pd-title">{{ t('omp.pluginDetailSecurity') }}</h4>
        <div class="pd-row">
          <span v-if="securityBadge" class="plugin-badge" :class="securityBadge.cls">{{ securityBadge.text }}</span>
          <!-- 区分两种情况：真没有技能（skillCount 为 0）vs 有技能但还没扫描/状态缺失。
               一律显示「无技能」会和一个列着 N 个技能的能力区自相矛盾。 -->
          <span v-else-if="plugin.skillCount === 0" class="plugin-badge ghost">{{ t('omp.securityBadgeNoSkills') }}</span>
          <span v-else class="plugin-badge ghost">{{ t('omp.securityBadgeUnscanned') }}</span>
          <MyButton
            v-if="plugin.skillCount > 0"
            size="small"
            variant="secondary"
            :disabled="busy"
            @click="emit('rescan', plugin.name, plugin.name)"
          >
            {{ t('omp.securityRescanShort') }}
          </MyButton>
        </div>
      </section>
    </template>
    <template #footer>
      <MyButton @click="emit('update:modelValue', false)">{{ t('common.close') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.pd-section {
  & + & {
    margin-top: $space-3;
    padding-top: $space-3;
    border-top: 1px solid var(--border-subtle);
  }
}

.pd-title {
  margin: 0 0 $space-2;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.pd-grid {
  display: grid;
  grid-template-columns: 72px 1fr;
  gap: $space-1 $space-2;
  font-size: $fs-xs;
}

.pd-label {
  color: var(--text-tertiary);
}

.pd-path {
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pd-desc {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.pd-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-2;
}

.pd-switch-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.pd-meta {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.pd-feature {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  margin-bottom: $space-1;
}

.pd-feature-name {
  font-size: $fs-xs;
  font-family: $font-mono;
  color: var(--text-primary);
}

.pd-note {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 隔离提示用警示色：它是「列了却不能用的技能」这一类用户必须知道的事。
   令牌是 `--warning`（tokens.scss），`--text-warning` 不存在——那会让整条回落成
   灰字，警示信息看着像普通注释。 */
.pd-quarantine {
  color: var(--warning);
}

.pd-skills {
  margin-top: $space-2;
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.pd-skill {
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.pd-skill-name {
  font-size: $fs-xs;
  color: var(--text-primary);
}

.pd-skill-badge {
  margin-left: $space-2;
  padding: 0 $space-1;
  border-radius: $radius-sm;
  font-size: 11px;

  &.clean {
    color: var(--success, #67c23a);
    border: 1px solid var(--success, #67c23a);
  }

  &.warn {
    color: var(--warning, #e6a23c);
    border: 1px solid var(--warning, #e6a23c);
  }

  &.risky {
    color: var(--danger, #f56c6c);
    border: 1px solid var(--danger, #f56c6c);
  }
}

.pd-skill-summary {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
