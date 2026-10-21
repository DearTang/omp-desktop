<script setup lang="ts">
/**
 * VS Code 风格小图标（打开方式下拉用）。
 * Element Plus 图标集里没有编辑器品牌图标，这里以内联 SVG 的折角造型示意。
 */
defineOptions({ name: 'VsCodeIcon' })
</script>

<template>
  <svg class="vscode-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path
      fill="currentColor"
      d="M11.4 1.2 4.9 7.2 2.3 5.4 1 6.1l2.2 1.9L1 9.9l1.3.7 2.6-1.8 6.5 6L15 13.6V2.4zm0 3.1v7.4L7.3 8z"
    />
  </svg>
</template>

<style scoped lang="scss">
.vscode-icon {
  width: 14px;
  height: 14px;
  color: #3aa0ef;
}
</style>
