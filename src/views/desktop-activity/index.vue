<script setup lang="ts">
/**
 * 桌面操作提示（独立 desktop-activity 窗口）：右下角显示来源会话、动作与目标。
 *
 * 窗口由 Rust 侧按需创建并 3.5 秒后隐藏；首次创建时前端还没挂载，
 * 事件会丢，所以挂载后先拉一次 `desktop_activity_latest` 补显。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { invokeCommand, listenChannel } from '@/api/omp/bridge'
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'DesktopActivity' })

const { t } = useLocale()

interface ActivityPayload {
  session: string
  action: string
  target: string
}

/** 事件载荷是宽松对象：只认全字符串字段，缺一项就忽略这一帧。 */
function toNotice(payload: unknown): ActivityPayload | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const { session, action, target } = record
  if (typeof session !== 'string' || typeof action !== 'string' || typeof target !== 'string') {
    return null
  }
  return { session, action, target }
}

const notice = ref<ActivityPayload | null>(null)
let unlisten: (() => void) | null = null

onMounted(async () => {
  const latest = await invokeCommand<ActivityPayload | null>('desktop_activity_latest').catch(() => null)
  if (latest) notice.value = latest
  unlisten = await listenChannel('desktop-activity://update', (payload) => {
    const next = toNotice(payload)
    if (next) notice.value = next
  })
})

onBeforeUnmount(() => {
  unlisten?.()
})
</script>

<template>
  <div v-if="notice" class="da-card">
    <div class="da-session" :title="notice.session">{{ notice.session }}</div>
    <div class="da-line">
      <span class="da-dot" />
      <span class="da-action">{{ notice.action }}</span>
      <span class="da-target" :title="notice.target">{{ notice.target }}</span>
    </div>
    <div class="da-foot">{{ t('omp.desktopActivityFoot') }}</div>
  </div>
</template>

<style scoped lang="scss">
.da-card {
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: 12px 14px;
  border-radius: 12px;
  background: rgba(22, 24, 30, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
  color: #e8eaef;
  font-size: $fs-xs;
  line-height: 1.45;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
}

.da-session {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #8b93a3;
  font-size: $font-size-metadata;
}

.da-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.da-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #4f8cff;
}

.da-action {
  flex: none;
  font-weight: 600;
}

.da-target {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #c9ced8;
}

.da-foot {
  color: #6f7787;
  font-size: $font-size-metadata;
}
</style>
