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
const buildId =
  process.env.BUILD_ID?.trim() || process.env.GITHUB_SHA?.trim() || `${semver}-${buildTime}`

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
  server: {
    // 默认仅本机访问；真机/LAN 联调时显式运行 pnpm dev --host 0.0.0.0。
    host: '127.0.0.1',
    port: 5173,
    open: true,
    // 原来这里有一条 /api → 127.0.0.1:8000 的代理，服务的却是
    // MyUI 脚手架遗留、全仓零引用的 axios 实例（本项目没有后端）。实例已删，代理一并去掉。
  },
}))
