import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'

// 与 vite.config.ts 的 define 对齐：源码里的 __APP_* 构建宏在测试环境同样要注入，
// 否则任何 import 到这些模块（例如应用更新 store、关于弹窗）的测试会以
// ReferenceError: __APP_VERSION__ is not defined 直接挂掉。
const pkg = JSON.parse(
  readFileSync(resolve(import.meta.dirname, './package.json'), 'utf8'),
) as { version: string }

export default defineConfig({
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_SEMVER__: JSON.stringify(pkg.version),
    __APP_BUILD_ID__: JSON.stringify(`test-${pkg.version}`),
    __APP_BUILD_TIME__: JSON.stringify('2026-01-01T00:00:00.000Z'),
    // 构建 flavor 为纯展示标记；测试里固定空串（测试侧栏显示带后缀的版本号没有意义）
    __APP_FLAVOR__: JSON.stringify(''),
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
    },
  },
  test: {
    environment: 'happy-dom',
    globals: true,
    include: ['tests/**/*.test.ts'],
    // 挂载整棵组件树的用例（工作台 / 侧栏）在 53 个测试文件并行时单机 CPU 争抢明显，
    // 默认 5000ms 会在负载高峰误判超时（实测同一提交时过时不过）。放宽到 15s。
    testTimeout: 15000,
    // 默认并发 = 逻辑核数 - 1：20 核机器上一次 `vitest run` 会拉起 19 个 fork，
    // 每个约 150MB，单次跑测试就占 3GB 物理内存（实测两个会话同时跑 = 6GB）。
    // 这些 worker 还挂在各自会话的进程子树里，直接推高整应用的占用读数。
    // 4 个足够喂满 IO 等待，内存降到约 0.8GB；代价是耗时上升约 1.5–2 倍。
    maxWorkers: 4,
    server: {
      deps: {
        // element-plus 样式入口（style/css）内部 import .css；inline 进 Vite 由 css 管线接管，
        // 否则 Node 原生加载外部化模块时会报 Unknown file extension ".css"。
        // myui 包的 dist 同样内联了 element-plus style/css 导入，须一并 inline。
        inline: ['myui', /element-plus\/es\/components\/[^/]+\/style/],
      },
    },
  },
})
