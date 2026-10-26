import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import vue from '@vitejs/plugin-vue'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

/**
 * 远程控制端（手机 + 电脑浏览器）的独立构建。
 *
 * 与桌面端 `vite.config.ts` 分开是刻意的，但「依赖隔离」那条已让位给功能一致：
 *
 * 1. **产物隔离**（仍成立）：输出到 `dist-mobile/`，中转服务只需要这一个目录。
 *    合并进主构建会把整个桌面端的 chunk 一起塞进 dist，部署到公网机器上
 *    白白暴露一堆用不到的资源。
 * 2. **入口文件名**（仍成立）：入口放在 `src/mobile/index.html` 而不是仓库根，
 *    输出才会叫 `index.html`。Vite 对 HTML 入口的输出名取自源文件基名，
 *    具名 input 改不了。而中转服务的 SPA 兜底只认 `index.html`——
 *    手机是从 `/r/<roomId>` 打开的，拿不到兜底就是一片白屏。
 * 3. ~~依赖隔离：不引 MyUI / Element Plus~~（已撤销）：宽屏浏览器端要与工作台
 *    同一套展示，就必须复用 MessageRow / ToolCard / TaskHudPanel / ContextPanel /
 *    UiRequestDialog 这些桌面组件，而它们建立在 MyUI（及其下的 Element Plus）之上。
 *    代价是产物变大，换的是「同一份实现、两端不再各画一套」。仍保留的硬约束：
 *    不得拖进 Tauri 专属路径——`@tauri-apps/api` 只允许出现在懒加载分支里
 *    （见 `src/api/omp/bridge.ts`），Tauri 才有的三个动作由
 *    `src/api/omp/web-bridge.ts` 装浏览器替身。
 *
 * 解析逻辑（transcript.ts）、markdown 渲染、样式 token 与桌面端共用同一份源码。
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
  plugins: [
    vue(),
    // EP 按需样式注入（与桌面 vite.config.ts 同一套）：本产物模板层的 el-*
    // （外壳的 el-config-provider）由 resolver 引入对应样式；MyUI 包内组件
    // 自 v0.19.0 起每模块自带按需样式副作用，resolver 无需扫 node_modules。
    AutoImport({
      resolvers: [ElementPlusResolver({ importStyle: 'css' })],
      dts: false,
    }),
    Components({
      resolvers: [ElementPlusResolver({ importStyle: 'css' })],
      dts: false,
    }),
  ],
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
