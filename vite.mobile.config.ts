import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import vue from '@vitejs/plugin-vue'

/**
 * 手机端（远程控制）的独立构建。
 *
 * 与桌面端 `vite.config.ts` 分开是刻意的，有三个硬理由：
 *
 * 1. **产物隔离**：输出到 `dist-mobile/`，中转服务只需要这一个目录。
 *    合并进主构建会把整个桌面端的 chunk 一起塞进 dist，部署到公网机器上
 *    白白暴露一堆用不到的资源。
 * 2. **依赖隔离**：手机页跑在普通浏览器里，没有 Tauri IPC。这里的入口
 *    一旦 import 到 `@/api/omp/bridge`（Tauri / mock 双分支）就会把
 *    `@tauri-apps/api` 拖进产物。分开配置能把这事在构建期就暴露出来。
 * 3. **入口文件名**：入口放在 `src/mobile/index.html` 而不是仓库根，
 *    输出才会叫 `index.html`。Vite 对 HTML 入口的输出名取自源文件基名，
 *    具名 input 改不了（试过，rolldown 还会拒收改 bundle 的插件）。
 *    而中转服务的 SPA 兜底、以及任何现成的静态托管默认都只认 `index.html`
 *    ——手机是从 `/r/<roomId>` 打开的，拿不到兜底就是一片白屏。
 *
 * 解析逻辑（transcript.ts）与 markdown 渲染（services/omp/markdown.ts）
 * 两边共用同一份源码，不复制。
 */
export default defineConfig({
  /**
   * root 指向手机端自己的目录，这样入口 `index.html` 才会落在产物根。
   * 放在仓库根时 Vite 按「相对 root 的路径」输出，会得到 `src/mobile/index.html`
   * ——中转的 SPA 兜底在 `/r/<room>` 上找不到它，手机直接白屏。
   */
  root: resolve(import.meta.dirname, 'src/mobile'),
  /**
   * 必须用绝对路径，不能用 './'。
   * 手机是从 `/r/<roomId>` 打开的：相对 base 会把 `assets/x.js` 解析成
   * `/r/assets/x.js`，落到中转的 SPA 兜底上返回 index.html，页面直接白屏。
   */
  base: '/',
  plugins: [vue()],
  resolve: {
    // root 变了，别名仍要指向仓库的 src —— 共用的 transcript.ts / markdown.ts 都在那
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        additionalData: `@use "@/styles/_variables.scss" as *;`,
      },
    },
  },
  // 仓库根的 public/ 是桌面端的演示资源（demo-assets / geo / favicon）。
  // 手机端一个都用不上，却会被整份复制进部署产物——那是要放到公网机器上的目录。
  publicDir: false,
  build: {
    outDir: resolve(import.meta.dirname, 'dist-mobile'),
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(import.meta.dirname, 'src/mobile/index.html'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
  },
})
