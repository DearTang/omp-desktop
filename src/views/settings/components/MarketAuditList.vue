<script setup lang="ts">
/**
 * 市场安装确认框里的审计结果：规则层 findings + 扩展探针命中。
 *
 * 规则层（`src-tauri/src/skill_rules.rs`）只做单行启发式，漏报靠 omp 可选的
 * AI 深度审查补；这里只负责如实呈现「命中了哪条规则、在哪一行」。
 */
import { useLocale } from '@/composables/useLocale'
import type { SkillSecurityFinding } from '@/api/omp/types'

defineProps<{
  findings: SkillSecurityFinding[]
  probeHits?: string[]
}>()

const { t } = useLocale()

function tone(severity: string): 'danger' | 'warning' | 'info' {
  if (severity === 'high') return 'danger'
  if (severity === 'medium') return 'warning'
  return 'info'
}
</script>

<template>
  <div class="market-audit">
    <p v-if="findings.length === 0" class="market-audit-empty">{{ t('omp.marketAuditNoFindings') }}</p>
    <ul v-else class="market-audit-list">
      <li
        v-for="(finding, index) in findings"
        :key="`${finding.rule}-${finding.file}-${finding.line}-${index}`"
        class="market-audit-row"
      >
        <div class="market-audit-head">
          <MyTag size="small" :type="tone(finding.severity)">{{ finding.severity }}</MyTag>
          <span class="market-audit-rule">{{ finding.rule }}</span>
          <span class="market-audit-where">{{ finding.file || '—' }}<template v-if="finding.line">:{{ finding.line }}</template></span>
        </div>
        <p class="market-audit-reason">{{ finding.reason }}</p>
        <p v-if="finding.evidence" class="market-audit-evidence">{{ finding.evidence }}</p>
      </li>
    </ul>
    <p v-if="probeHits?.length" class="market-audit-probe">
      {{ t('omp.marketAuditProbe', { hits: probeHits.join('、') }) }}
    </p>
  </div>
</template>

<style scoped lang="scss">
.market-audit-empty {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-sm;
}

.market-audit-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.market-audit-row {
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.market-audit-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.market-audit-rule {
  font-family: $font-mono;
  color: var(--text-primary);
}

.market-audit-where {
  margin-left: auto;
  font-family: $font-mono;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 55%;
}

.market-audit-reason {
  margin: $space-1 0 0;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.market-audit-evidence {
  margin: $space-1 0 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  white-space: pre-wrap;
  word-break: break-all;
}

.market-audit-probe {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}
</style>
