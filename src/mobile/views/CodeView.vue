<script setup lang="ts">
/**
 * 二次确认：输入 6 位验证码。
 *
 * 这个界面**独占整屏**——没过验证的人不该在同一屏看到任何会话信息。
 * 输入框是 6 位纯数字，超过长度自动提交，避免多敲一次回车。
 */
import { computed, ref } from 'vue'
import { remote } from '../store'

const code = ref('')
const submitting = ref(false)

const locked = computed(() => remote.auth.state === 'locked')
const errorText = computed(() => {
  if (remote.auth.state === 'failed') {
    return remote.auth.message || '验证码不正确'
  }
  return ''
})

function onInput(event: Event): void {
  const el = event.target as HTMLInputElement
  // 只留数字；超过 6 位截断（粘贴多位数时很有用）
  const digits = el.value.replace(/\D/g, '').slice(0, 6)
  if (digits !== el.value) el.value = digits
  code.value = digits
  if (digits.length === 6 && !submitting.value) submit()
}

function submit(): void {
  if (code.value.length !== 6 || submitting.value || locked.value) return
  submitting.value = true
  remote.submitCode(code.value)
  // 结果由中转异步回；这里不阻塞按钮，锁定时才彻底锁死
  window.setTimeout(() => {
    submitting.value = false
    if (remote.auth.state === 'failed') code.value = ''
  }, 800)
}
</script>

<template>
  <div class="code-view">
    <div v-if="locked" class="panel">
      <p class="panel-title">远程已停止</p>
      <p class="panel-body">{{ remote.auth.message || '验证码错误次数过多，桌面端已关闭远程控制。' }}</p>
      <p class="panel-hint">如需继续，请回到电脑端重新开启并生成新的二维码。</p>
    </div>

    <div v-else class="panel">
      <p class="panel-title">输入验证码</p>
      <p class="panel-body">为确认是本人操作，请在电脑上查看 6 位数字验证码。</p>

      <input
        class="code-input"
        :value="code"
        type="text"
        inputmode="numeric"
        autocomplete="one-time-code"
        maxlength="6"
        placeholder="······"
        :aria-label="'6 位数字验证码'"
        @input="onInput"
        @keyup.enter="submit"
      />

      <p v-if="errorText" class="panel-error">
        {{ errorText }}<template v-if="remote.auth.attemptsLeft > 0">，还可尝试 {{ remote.auth.attemptsLeft }} 次</template>
      </p>

      <button
        class="submit"
        type="button"
        :disabled="code.length !== 6 || submitting"
        @click="submit"
      >
        {{ submitting ? '验证中…' : '确认' }}
      </button>

      <p class="panel-hint">
        连续输错 3 次将自动停止远程控制，并在电脑上弹出提醒。
      </p>
    </div>
  </div>
</template>

<style scoped lang="scss">
.code-view {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  padding: $space-4;
}

.panel {
  width: 100%;
  max-width: 360px;
  text-align: center;
}

.panel-title {
  margin: 0 0 $space-2;
  font-size: $fs-xl;
  font-weight: 600;
}

.panel-body {
  margin: 0 0 $space-5;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  line-height: 1.7;
}

.code-input {
  width: 100%;
  padding: $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-base);
  color: var(--text-primary);
  font-family: $font-mono;
  /* 大字号 + 宽字距：验证码是「照着电脑屏幕敲」的，可读性优先 */
  font-size: 32px;
  letter-spacing: 12px;
  text-align: center;
  text-indent: 12px;

  &:focus {
    outline: none;
    border-color: var(--accent);
  }
}

.panel-error {
  margin: $space-3 0 0;
  color: var(--danger);
  font-size: $fs-sm;
}

.submit {
  width: 100%;
  margin-top: $space-4;
  min-height: 44px;
  border: 0;
  border-radius: $radius-md;
  background: var(--accent);
  color: var(--accent-fg);
  font: inherit;
  font-size: $fs-md;
  cursor: pointer;

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

.panel-hint {
  margin: $space-4 0 0;
  color: var(--text-disabled);
  font-size: $fs-xs;
  line-height: 1.6;
}
</style>
