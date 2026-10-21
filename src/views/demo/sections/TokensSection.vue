<script setup lang="ts">
defineOptions({ name: 'DemoTokens' })

const surfaces = [
  { name: '--bg-base', v: 'var(--bg-base)', note: '页面底' },
  { name: '--bg-surface', v: 'var(--bg-surface)', note: '卡片面' },
  { name: '--bg-elevated', v: 'var(--bg-elevated)', note: '浮起面' },
  { name: '--bg-overlay', v: 'var(--bg-overlay)', note: '弹层' },
]

const semantic = [
  { name: '--accent', v: 'var(--accent)', note: '强调·青绿' },
  { name: '--up', v: 'var(--up)', note: '涨·红' },
  { name: '--down', v: 'var(--down)', note: '跌·绿' },
  { name: '--success', v: 'var(--success)', note: '成功' },
  { name: '--warning', v: 'var(--warning)', note: '警告' },
  { name: '--danger', v: 'var(--danger)', note: '危险' },
  { name: '--info', v: 'var(--info)', note: '信息' },
]

const texts = [
  { name: '--text-primary', v: 'var(--text-primary)', sample: '主要文字 主要文字' },
  { name: '--text-secondary', v: 'var(--text-secondary)', sample: '次要文字 次要文字' },
  { name: '--text-tertiary', v: 'var(--text-tertiary)', sample: '辅助文字 辅助文字' },
  { name: '--text-disabled', v: 'var(--text-disabled)', sample: '禁用文字 禁用文字' },
]

const borders = [
  { name: '--border-subtle', v: 'var(--border-subtle)' },
  { name: '--border-base', v: 'var(--border-base)' },
  { name: '--border-strong', v: 'var(--border-strong)' },
]

const typeScale = [
  { cls: 'fs-xs', label: '$fs-xs · 12px' },
  { cls: 'fs-sm', label: '$fs-sm · 13px' },
  { cls: 'fs-md', label: '$fs-md · 14px' },
  { cls: 'fs-lg', label: '$fs-lg · 16px' },
  { cls: 'fs-xl', label: '$fs-xl · 20px' },
  { cls: 'fs-2xl', label: '$fs-2xl · 24px' },
  { cls: 'fs-3xl', label: '$fs-3xl · 30px' },
]

const spaces = [
  { label: '$space-1 · 4px', w: '4px' },
  { label: '$space-2 · 8px', w: '8px' },
  { label: '$space-3 · 12px', w: '12px' },
  { label: '$space-4 · 16px', w: '16px' },
  { label: '$space-5 · 20px', w: '20px' },
  { label: '$space-6 · 24px', w: '24px' },
  { label: '$space-8 · 32px', w: '32px' },
  { label: '$space-10 · 40px', w: '40px' },
  { label: '$space-12 · 48px', w: '48px' },
]

const radii = [
  { label: '$radius-sm · 6px', v: '6px' },
  { label: '$radius-md · 8px', v: '8px' },
  { label: '$radius-lg · 12px', v: '12px' },
  { label: '$radius-full', v: '9999px' },
]

const shadows = [
  { name: '--shadow-sm', v: 'var(--shadow-sm)' },
  { name: '--shadow-md', v: 'var(--shadow-md)' },
  { name: '--shadow-lg', v: 'var(--shadow-lg)' },
]
</script>

<template>
  <div id="demo-tokens" class="panel demo-section">
    <h2 class="demo-section-title">设计令牌 Design Tokens</h2>
    <p class="demo-section-desc">
      双层体系：_variables.scss（SCSS $ 常量，编译期）+ tokens.scss（CSS var，运行期随暗/亮主题切换）。
      红线：业务代码禁止硬编码色值/字号/间距。
    </p>

    <div class="demo-block">
      <p class="demo-block-title">表面与边框</p>
      <div class="demo-grid">
        <div v-for="s in surfaces" :key="s.name" class="swatch">
          <div class="swatch-color" :style="{ background: s.v }" />
          <div class="swatch-meta">
            <span class="swatch-name">{{ s.name }}</span>
            {{ s.note }}
          </div>
        </div>
        <div v-for="b in borders" :key="b.name" class="swatch">
          <div class="swatch-color" :style="{ background: 'var(--bg-surface)', borderBottom: `4px solid ${b.v}` }" />
          <div class="swatch-meta">
            <span class="swatch-name">{{ b.name }}</span>
            边框
          </div>
        </div>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">语义色（涨跌为 A 股惯例红涨绿跌，表格列用 class-name="up/down"）</p>
      <div class="demo-grid">
        <div v-for="c in semantic" :key="c.name" class="swatch">
          <div class="swatch-color" :style="{ background: c.v }" />
          <div class="swatch-meta">
            <span class="swatch-name">{{ c.name }}</span>
            {{ c.note }}
          </div>
        </div>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">文字层级</p>
      <div class="demo-row">
        <span v-for="t in texts" :key="t.name" :style="{ color: t.v }">{{ t.sample }}</span>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">字号阶梯（数字列统一 class-name="num" 等宽 + tabular-nums）</p>
      <div class="demo-row" style="align-items: flex-end">
        <div v-for="t in typeScale" :key="t.cls" style="text-align: center">
          <div :class="t.cls" class="type-sample">MyUI Aa</div>
          <div class="demo-card" style="border: none; background: transparent; padding: 4px 0">{{ t.label }}</div>
        </div>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">间距阶梯（4px 基准）</p>
      <div v-for="s in spaces" :key="s.label" class="demo-row" style="gap: 12px">
        <span class="demo-card" style="width: 110px; padding: 2px 0">{{ s.label }}</span>
        <div class="space-bar" :style="{ width: s.w }" />
      </div>
    </div>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">圆角</p>
        <div class="demo-row">
          <div v-for="r in radii" :key="r.label" class="demo-card" :style="{ borderRadius: r.v, width: '96px', padding: '18px 0' }">
            {{ r.label }}
          </div>
        </div>
      </div>
      <div class="demo-block">
        <p class="demo-block-title">阴影</p>
        <div class="demo-row">
          <div v-for="s in shadows" :key="s.name" class="demo-card" :style="{ boxShadow: s.v, width: '130px', padding: '18px 0' }">
            {{ s.name }}
          </div>
        </div>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">面板层级：.panel（常规）→ .glass-panel（悬浮玻璃）→ .glow-accent（选中发光）</p>
      <div class="demo-grid">
        <div class="panel"><span class="text-secondary">.panel 半透明面板</span></div>
        <div class="glass-panel panel-demo-pad"><span class="text-secondary">.glass-panel 悬浮玻璃</span></div>
        <div class="panel glow-accent panel-demo-pad"><span class="text-secondary">.panel + .glow-accent</span></div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.panel-demo-pad {
  padding: $space-4;
}
.type-sample {
  color: var(--text-primary);
  &.fs-xs { font-size: $fs-xs; }
  &.fs-sm { font-size: $fs-sm; }
  &.fs-md { font-size: $fs-md; }
  &.fs-lg { font-size: $fs-lg; }
  &.fs-xl { font-size: $fs-xl; }
  &.fs-2xl { font-size: $fs-2xl; }
  &.fs-3xl { font-size: $fs-3xl; }
}
</style>
