import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import vue from '@vitejs/plugin-vue'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
import type { Plugin } from 'vite'

// 展示版本、部署身份与构建时间分别承担不同职责，更新判断只比较 buildId。
const semver = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf-8')).version as string
const buildTime = new Date().toISOString()
// 与 Rust build.rs 使用相同优先级和兜底规则；显式传 BUILD_ID 时两端构建才能保证一致。
const buildId =
  process.env.BUILD_ID?.trim() || process.env.GITHUB_SHA?.trim() || `${semver}-${Math.floor(Date.now() / 1000)}`

function versionPlugin(): Plugin {
  return {
    name: 'version-plugin',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ buildId, semver, buildTime }),
      })
    },
  }
}

export default defineConfig(({ mode }) => ({
  // 新项目按部署路径修改 base（如 '/sanqikai/'）
  base: "/",
  plugins: [
    vue(),
    // EP 按需样式（importStyle: 'css'）：应用模板层 el-* 由 resolver 注入对应样式；
    // MyUI 包内组件自 v0.19.0 起每模块自带 EP 按需样式副作用 import，
    // resolver 无需（也无法）扫描 node_modules —— 全量引入已被移除（见 main.ts）。
    AutoImport({
      resolvers: [ElementPlusResolver({ importStyle: 'css' })],
      dts: false,
    }),
    Components({
      resolvers: [ElementPlusResolver({ importStyle: 'css' })],
      dts: false,
    }),
    versionPlugin(),
  ],
  define: {
    __APP_BUILD_ID__: JSON.stringify(buildId),
    __APP_SEMVER__: JSON.stringify(semver),
    __APP_BUILD_TIME__: JSON.stringify(buildTime),
    // 保留现有页脚/侧栏展示接口；展示语义版本，不参与更新判断。
    __APP_VERSION__: JSON.stringify(semver),
    // 构建 flavor 标记（纯展示）：测试包经 `vite build --mode test` 产出，
    // 侧栏版本芯片显示成 v1.30.0-test，与正式版一眼可分；别拿它做逻辑判断。
    __APP_FLAVOR__: JSON.stringify(mode === 'test' ? 'test' : ''),
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        // SCSS 编译期常量全局注入（$space-1/$fs-sm/...），框架层依赖此项
        additionalData: `@use "@/styles/_variables.scss" as *;`,
      },
    },
  },
  build: {
    // 仅由 build-web.mjs 显式开启并立刻移出归档到 .sourcemaps/<buildId>/，不进入安装包也不在 JS 留注释。
    sourcemap: process.env.OMP_SOURCEMAP === '1' ? 'hidden' : false,
    // CSS 压缩的浏览器目标：按 WebView2 的实际内核（Chromium 156）取。
    //
    // 起因是一次真实事故：项目里 `backdrop-filter` 与 `-webkit-backdrop-filter`
    // 成对书写时，默认目标下的压缩器认为「保留 -webkit- 版就够」，把标准版
    // 整条裁掉（实测 rolldown 把 `.a{backdrop-filter:…;-webkit-backdrop-filter:…}`
    // 压成 `.a{-webkit-backdrop-filter:…}`）。而 Chromium 早已移除该别名——
    // release 包里所有玻璃层（输入卡、状态栏、弹窗、侧栏）全部没有模糊，
    // 而 dev 模式不压缩，开发期完全看不见。
    //
    // 根治是把全仓的 `-webkit-backdrop-filter` 声明删掉（已做，39 处）。
    // 这里再显式设目标，是防止将来有人重新加回别名时又被压缩器裁掉标准版：
    // 该目标下压缩器会正确输出标准属性、并去掉多余别名。
    cssTarget: 'chrome120',
    rollupOptions: {
      output: {
        // 双语文案约 400 KB，全塞入口会突破 600 KB 门禁；独立分包但保持同步依赖，首屏语义不变。
        manualChunks(id) {
          if (id.includes('/src/languages/modules/')) return 'i18n-messages'
        },
      },
    },
  },
  server: {
    // 默认仅本机访问；真机/LAN 联调时显式运行 pnpm dev --host 0.0.0.0。
    host: '127.0.0.1',
    port: 5173,
    open: true,
    // 原来这里有一条 /api → 127.0.0.1:8000 的代理，服务的却是
    // MyUI 脚手架遗留、全仓零引用的 axios 实例（本项目没有后端）。实例已删，代理一并去掉。
  },
}))
