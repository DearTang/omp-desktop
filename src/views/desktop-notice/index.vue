<script setup lang="ts">
/**
 * 会话提醒卡片窗（独立 desktop-notice 窗口）：主窗口不可见时在屏幕右上角
 * （操作提示窗下方）显示授权/选择/计划/完成/失败卡片，点击卡片回到对应会话。
 *
 * 队列与已读都在主窗口：这里只渲染 Rust 推来的快照，点击/关闭经命令转发回
 * 主窗口处理。窗口刚创建时前端还没挂载、事件会丢，挂载后先拉一次
 * `desktop_notice_latest` 补显。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { invokeCommand, listenChannel } from '@/api/omp/bridge'
import { useLocale } from '@/composables/useLocale'
import {
  DESKTOP_NOTICE_MAX_VISIBLE,
  type SessionNoticeKind,
  type SessionNoticePayload,
} from '@/services/omp/session-notice-model'

defineOptions({ name: 'DesktopNotice' })

const { t } = useLocale()

const notices = ref<SessionNoticePayload[]>([])

function toNotice(payload: unknown): SessionNoticePayload | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const { id, taskId, title, kind, detail } = record
  if (typeof id !== 'string' || typeof taskId !== 'string' || typeof title !== 'string') return null
  if (kind !== 'approval' && kind !== 'choice' && kind !== 'plan' && kind !== 'done' && kind !== 'failed') {
    return null
  }
  return { id, taskId, title, kind, detail: typeof detail === 'string' ? detail : '' }
}

function toNotices(payload: unknown): SessionNoticePayload[] {
  if (!Array.isArray(payload)) return []
  return payload.map(toNotice).filter((item): item is SessionNoticePayload => item !== null)
}

const visibleNotices = computed(() => notices.value.slice(0, DESKTOP_NOTICE_MAX_VISIBLE))
const overflow = computed(() => Math.max(0, notices.value.length - DESKTOP_NOTICE_MAX_VISIBLE))

let unlisten: (() => void) | null = null

onMounted(async () => {
  unlisten = await listenChannel('desktop-notice://update', (payload) => {
    notices.value = toNotices(payload)
  })
  const latest = await invokeCommand<unknown>('desktop_notice_latest').catch(() => null)
  const restored = toNotices(latest)
  if (restored.length && !notices.value.length) notices.value = restored
})

onBeforeUnmount(() => {
  unlisten?.()
})

function kindLabel(kind: SessionNoticeKind): string {
  switch (kind) {
    case 'approval':
      return t('omp.sessionNoticeApproval')
    case 'choice':
      return t('omp.sessionNoticeChoice')
    case 'plan':
      return t('omp.sessionNoticePlan')
    case 'done':
      return t('omp.sessionNoticeDone')
    case 'failed':
      return t('omp.sessionNoticeFailed')
  }
}

function kindClass(kind: SessionNoticeKind): string {
  if (kind === 'done') return 'is-done'
  if (kind === 'failed') return 'is-failed'
  return 'is-blocking'
}

function open(notice: SessionNoticePayload): void {
  void invokeCommand('desktop_notice_open', { taskId: notice.taskId, noticeId: notice.id }).catch(() => undefined)
}

function dismiss(notice: SessionNoticePayload): void {
  // 本地先移除：主窗口收到转发后推新快照，推回前不闪旧卡片
  notices.value = notices.value.filter((item) => item.id !== notice.id)
  void invokeCommand('desktop_notice_dismiss', { noticeId: notice.id }).catch(() => undefined)
}
</script>

<template>
  <div class="dn-stack">
    <div v-for="notice in visibleNotices" :key="notice.id" class="dn-card" :class="kindClass(notice.kind)">
      <button type="button" class="dn-body" :title="notice.title" @click="open(notice)">
        <span class="dn-head">
          <span class="dn-dot" />
          <span class="dn-kind">{{ kindLabel(notice.kind) }}</span>
          <span class="dn-session">{{ t('omp.sessionNoticeTitle', { title: notice.title }) }}</span>
        </span>
        <span v-if="notice.detail" class="dn-detail">{{ notice.detail }}</span>
        <span class="dn-foot">{{ t('omp.sessionNoticeClickOpen') }}</span>
      </button>
      <button
        type="button"
        class="dn-close"
        :aria-label="t('omp.sessionNoticeDismiss')"
        :title="t('omp.sessionNoticeDismiss')"
        @click.stop="dismiss(notice)"
      >
        ×
      </button>
    </div>
    <div v-if="overflow > 0" class="dn-more">{{ t('omp.sessionNoticeMore', { n: overflow }) }}</div>
  </div>
</template>

<style scoped lang="scss">
.dn-stack {
  box-sizing: border-box;
  height: 100vh;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: hidden;
}

.dn-card {
  position: relative;
  box-sizing: border-box;
  flex: none;
  height: 84px;
  display: flex;
  border-radius: 12px;
  background: rgba(22, 24, 30, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
  color: #e8eaef;
}

.dn-card.is-blocking {
  border-left: 3px solid #e6a23c;
}

.dn-card.is-done {
  border-left: 3px solid #67c23a;
}

.dn-card.is-failed {
  border-left: 3px solid #f56c6c;
}

.dn-body {
  flex: 1;
  min-width: 0;
  padding: 10px 34px 10px 14px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  font: inherit;
}

.dn-body:hover {
  background: rgba(255, 255, 255, 0.05);
}

.dn-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dn-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #e6a23c;
}

.is-done .dn-dot {
  background: #67c23a;
}

.is-failed .dn-dot {
  background: #f56c6c;
}

.dn-kind {
  flex: none;
  font-size: $fs-sm;
  font-weight: 600;
}

.dn-session {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #9aa3b2;
  font-size: $fs-xs;
}

.dn-detail {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #c9ced8;
  font-size: $fs-xs;
}

.dn-foot {
  color: #6f7787;
  font-size: $font-size-metadata;
}

.dn-close {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #8b93a3;
  font-size: $fs-lg;
  line-height: 1;
  cursor: pointer;
}

.dn-close:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #e8eaef;
}

.dn-more {
  flex: none;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #8b93a3;
  font-size: $fs-xs;
}
</style>
