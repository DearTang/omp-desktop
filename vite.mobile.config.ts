import { defineConfig, type Plugin } from 'vite'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import vue from '@vitejs/plugin-vue'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

// 构建期常量与桌面 vite.config.ts 同源：桌面壳组件的版本芯片直接读它们
const semver = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf-8')).version as string
const buildTime = new Date().toISOString()
// 与 Rust build.rs 使用相同优先级和兜底规则；显式传 BUILD_ID 时两端构建才能保证一致。
const buildId =
  process.env.BUILD_ID?.trim() || process.env.GITHUB_SHA?.trim() || `${semver}-${Math.floor(Date.now() / 1000)}`

/**
 * 版本标识产物：与桌面 vite.config.ts 的 versionPlugin 同款。
 *
 * relay 的网页版本管理靠它识别「暂存的是哪一版、能不能激活」——
 * 没有 version.json 的包一律拒绝上线（可能是半成品或来路不明的包）。
 */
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

/**
 * 把桌面壳的品牌资产（public/favicon.svg）原样发进产物根。
 *
 * 为什么不能用 publicDir：本构建把 publicDir 关掉了——仓库根的 public/ 里
 * 还有 1MB 级的演示视频与地图 JSON，整份复制进公网产物纯属浪费。而侧栏顶排
 * 的应用标识（WorkbenchSidebar 的 `src="/favicon.svg"`）与 index.html 的
 * 标签图标都要它：缺了这个文件，relay 的 SPA 兜底会把 index.html 当图片返回，
 * 表现为左上角图标裂开、标签页图标 404。
 *
 * 发文件而不是在 src/mobile/public/ 复制一份：品牌资产只有一份真源
 * （仓库根 public/favicon.svg），复制出来必然漂移。
 */
function appMarkPlugin(): Plugin {
  return {
    name: 'app-mark-plugin',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'favicon.svg',
        source: readFileSync(resolve(import.meta.dirname, 'public/favicon.svg')),
      })
    },
  }
}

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
export default defineConfig(({ mode }) => ({
  /**
   * 桌面组件（侧栏版本芯片、设置页关于面板）在 setup 里直接读这些构建期常量。
   * 缺 define 时不是空值而是 ReferenceError——整块桌面壳会挂不上（无链接时
   * 看不出来，只有门开后才炸）。取值口径与桌面 vite.config.ts 完全一致。
   */
  define: {
    __APP_BUILD_ID__: JSON.stringify(buildId),
    __APP_SEMVER__: JSON.stringify(semver),
    __APP_BUILD_TIME__: JSON.stringify(buildTime),
    __APP_VERSION__: JSON.stringify(semver),
    __APP_FLAVOR__: JSON.stringify(mode === 'test' ? 'test' : ''),
  },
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
    versionPlugin(),
    appMarkPlugin(),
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
  // 唯一需要的是 favicon.svg，由上面的 appMarkPlugin 单独发出。
  publicDir: false,
  build: {
    outDir: resolve(import.meta.dirname, 'dist-mobile'),
    emptyOutDir: true,
    // 同桌面端：仅由 build-web.mjs 显式开启并立即移出归档，绝不留在公网 dist-mobile 中。
    sourcemap: process.env.OMP_SOURCEMAP === '1' ? 'hidden' : false,
    rollupOptions: {
      input: resolve(import.meta.dirname, 'src/mobile/index.html'),
      output: {
        // 与桌面端同口径：双语文案独立分包，避免入口 chunk 超预算。
        manualChunks(id) {
          if (id.includes('/src/languages/modules/')) return 'i18n-messages'
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
  },
}))
