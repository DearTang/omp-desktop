<script setup lang="ts">
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyRow, MyCol } from '@/components/MyUI'

defineOptions({ name: 'ScLayout' })
</script>

<template>
  <ShowcasePage
    title="容器与栅格"
    desc="MyUI 12 列响应式栅格，断点与能力对齐 layui（xs<768 · sm≥768 · md≥992 · lg≥1200 · xl≥1400）。支持 class API 与 Vue 组件 API 两种写法；列间距/偏移/嵌套/响应式显隐一应俱全。"
  >
    <div class="panel showcase-section">
      <h2 class="section-title">布局容器</h2>
      <p class="section-desc">.myui-container 在各断点固定宽度（750/970/1170/1330），.myui-fluid 始终 100%。</p>

      <DemoBlock
        title="容器 / 流体容器"
        desc="缩小窗口观察 container 定宽切换"
        code='<div class="myui-container">…</div>
<div class="myui-fluid">…</div>'
      >
        <div class="myui-container demo-container">myui-container（定宽居中）</div>
        <div class="myui-fluid demo-container">myui-fluid（100% 流体）</div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">基础栅格（class API）</h2>

      <DemoBlock
        title="等比例水平排列"
        desc="一行 12 等分，超 12 自动换行"
        code='<div class="myui-row">
  <div class="myui-col-md-6">6/12</div>
  <div class="myui-col-md-6">6/12</div>
</div>
<div class="myui-row">
  <div class="myui-col-md-3">3/12</div> ×4
</div>'
      >
        <div class="myui-row">
          <div class="myui-col-md-6"><div class="grid-cell">6/12</div></div>
          <div class="myui-col-md-6"><div class="grid-cell">6/12</div></div>
        </div>
        <div class="myui-row">
          <div v-for="i in 4" :key="i" class="myui-col-md-3"><div class="grid-cell">3/12</div></div>
        </div>
      </DemoBlock>

      <DemoBlock
        title="1 ~ 12 列"
        desc="任意等分组合"
        code='<div class="myui-row">
  <div class="myui-col-md-1">1/12</div> ×12
</div>
<div class="myui-row">
  <div class="myui-col-md-9">9/12</div><div class="myui-col-md-3">3/12</div>
</div>'
      >
        <div class="myui-row">
          <div v-for="i in 12" :key="i" class="myui-col-md-1"><div class="grid-cell">1/12</div></div>
        </div>
        <div class="myui-row">
          <div class="myui-col-md-9"><div class="grid-cell">9/12</div></div>
          <div class="myui-col-md-3"><div class="grid-cell">3/12</div></div>
        </div>
        <div class="myui-row">
          <div class="myui-col-md-4"><div class="grid-cell">4/12</div></div>
          <div class="myui-col-md-4"><div class="grid-cell">4/12</div></div>
          <div class="myui-col-md-4"><div class="grid-cell">4/12</div></div>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">响应式组合</h2>

      <DemoBlock
        title="移动 + 桌面组合"
        desc="xs:12/12 | md:8/12 等，缩小窗口观察堆叠"
        code='<div class="myui-row">
  <div class="myui-col-xs-12 myui-col-md-8">xs:12/12 | md:8/12</div>
  <div class="myui-col-xs-6 myui-col-md-4">xs:6/12 | md:4/12</div>
  <div class="myui-col-xs-6 myui-col-md-12">xs:6/12 | md:12/12</div>
</div>'
      >
        <div class="myui-row">
          <div class="myui-col-xs-12 myui-col-md-8"><div class="grid-cell">xs:12/12 | md:8/12</div></div>
          <div class="myui-col-xs-6 myui-col-md-4"><div class="grid-cell">xs:6/12 | md:4/12</div></div>
          <div class="myui-col-xs-6 myui-col-md-12"><div class="grid-cell">xs:6/12 | md:12/12</div></div>
        </div>
      </DemoBlock>

      <DemoBlock
        title="复杂多断点组合"
        desc="xs/sm/md 三档同时设定"
        code='<div class="myui-row">
  <div class="myui-col-xs-6 myui-col-sm-6 myui-col-md-4">…</div> ×5
</div>'
      >
        <div class="myui-row">
          <div class="myui-col-xs-6 myui-col-sm-6 myui-col-md-4"><div class="grid-cell">xs:6 sm:6 md:4</div></div>
          <div class="myui-col-xs-6 myui-col-sm-6 myui-col-md-4"><div class="grid-cell">xs:6 sm:6 md:4</div></div>
          <div class="myui-col-xs-4 myui-col-sm-12 myui-col-md-4"><div class="grid-cell">xs:4 sm:12 md:4</div></div>
          <div class="myui-col-xs-4 myui-col-sm-7 myui-col-md-8"><div class="grid-cell">xs:4 sm:7 md:8</div></div>
          <div class="myui-col-xs-4 myui-col-sm-5 myui-col-md-4"><div class="grid-cell">xs:4 sm:5 md:4</div></div>
        </div>
      </DemoBlock>

      <DemoBlock
        title="响应式显隐"
        desc="myui-show-*：仅该断点区间显示；myui-hide-*：仅该区间隐藏（缩放窗口观察）"
        code='<div class="myui-show-md-block">仅在 md (992-1200) 显示</div>
<div class="myui-hide-sm">仅在 sm (768-992) 隐藏</div>'
      >
        <div class="demo-row-flex">
          <div class="myui-show-md-block grid-cell grid-cell--accent">show-md（仅中屏可见）</div>
          <div class="myui-hide-sm grid-cell">hide-sm（小屏时隐藏）</div>
          <div class="myui-show-xs-block grid-cell grid-cell--accent">show-xs（仅手机可见）</div>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">列间距与偏移</h2>

      <DemoBlock
        title="列间距 space"
        desc="myui-col-space16：layui 同款间距语义（边缘对齐，不额外占位）"
        code='<div class="myui-row myui-col-space16">
  <div class="myui-col-md-4">1/3</div> ×3
</div>'
      >
        <div class="myui-row myui-col-space16">
          <div class="myui-col-md-4"><div class="grid-cell">1/3</div></div>
          <div class="myui-col-md-4"><div class="grid-cell">1/3</div></div>
          <div class="myui-col-md-4"><div class="grid-cell">1/3</div></div>
        </div>
      </DemoBlock>

      <DemoBlock
        title="列偏移 offset"
        desc="myui-col-md-offset-4：在 md 及以上向右偏移 4 列"
        code='<div class="myui-row">
  <div class="myui-col-md-4">4/12</div>
  <div class="myui-col-md-4 myui-col-md-offset-4">偏移4列</div>
</div>'
      >
        <div class="myui-row">
          <div class="myui-col-md-4"><div class="grid-cell">4/12</div></div>
          <div class="myui-col-md-4 myui-col-md-offset-4"><div class="grid-cell">偏移4列，从而靠右</div></div>
        </div>
        <div class="myui-row">
          <div class="myui-col-md-4 myui-col-md-offset-3"><div class="grid-cell">偏移3列</div></div>
          <div class="myui-col-md-4 myui-col-md-offset-1"><div class="grid-cell">偏移1列</div></div>
        </div>
      </DemoBlock>

      <DemoBlock
        title="栅格嵌套"
        desc="列内再放 row，可无穷嵌套"
        code='<div class="myui-row myui-col-space10">
  <div class="myui-col-md-8">
    <div class="myui-row myui-col-space6">
      <div class="myui-col-md-6">内部列</div> ×2
    </div>
  </div>
  <div class="myui-col-md-4">外部列</div>
</div>'
      >
        <div class="myui-row myui-col-space10">
          <div class="myui-col-md-8">
            <div class="myui-row myui-col-space6">
              <div class="myui-col-md-6"><div class="grid-cell">内部列</div></div>
              <div class="myui-col-md-6"><div class="grid-cell">内部列</div></div>
            </div>
          </div>
          <div class="myui-col-md-4"><div class="grid-cell grid-cell--tall">外部列</div></div>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">Vue 组件 API</h2>

      <DemoBlock
        title="MyRow / MyCol"
        desc="gutter 任意偶数值、align/justify 对齐、断点对象写法"
        code='<MyRow :gutter="16" align="middle" justify="center">
  <MyCol :span="6" :md="{ span: 4, offset: 1 }">…</MyCol>
  <MyCol :span="6" :md="4">…</MyCol>
</MyRow>'
      >
        <MyRow :gutter="16" align="middle">
          <MyCol :span="6"><div class="grid-cell">span=6</div></MyCol>
          <MyCol :span="6"><div class="grid-cell">span=6</div></MyCol>
          <MyCol :span="6"><div class="grid-cell">span=6</div></MyCol>
          <MyCol :span="6"><div class="grid-cell">span=6</div></MyCol>
        </MyRow>

        <MyRow :gutter="12" justify="center" class="mt-3">
          <MyCol :md="{ span: 4, offset: 2 }"><div class="grid-cell grid-cell--accent">md:4 offset:2</div></MyCol>
          <MyCol :md="4"><div class="grid-cell">md:4</div></MyCol>
          <MyCol :md="4"><div class="grid-cell">md:4</div></MyCol>
        </MyRow>
      </DemoBlock>
    </div>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.showcase-section {
  margin-bottom: $space-5;
}
.section-title {
  font-size: $fs-lg;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 $space-1;
}
.section-desc {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  margin: 0 0 $space-4;
}

.grid-cell {
  background: var(--accent-subtle);
  color: var(--accent);
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  padding: $space-2 $space-3;
  font-size: $fs-xs;
  font-family: var(--font-mono);
  text-align: center;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;

  &--accent {
    background: var(--accent);
    color: var(--accent-fg);
  }

  &--tall {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }
}

.demo-container {
  border: 1px dashed var(--border-strong);
  border-radius: $radius-md;
  padding: $space-3;
  text-align: center;
  font-size: $fs-sm;
  color: var(--text-secondary);
  margin-bottom: $space-3;
}

.demo-row-flex {
  display: flex;
  gap: $space-3;
  flex-wrap: wrap;
}

.mt-3 {
  margin-top: $space-3;
}
</style>
