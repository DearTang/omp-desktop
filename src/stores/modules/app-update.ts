/**
 * 应用更新状态机（对齐 myshell 的更新模式）。
 *
 * 规则：
 * - **启动时自动查一次**（`checkOnce()`，每会话仅一次；失败静默，不弹窗不亮绿点）；
 * - **首次发现新版本自动弹卡片**（左下角 `AppUpdateNotice`），版本号旁同时亮小绿点；
 * - **「忽略」按版本号绑定**（`ignoredVersion` 持久化）：同一版本不再自动弹，
 *   检测到**不一致的新版本**才重新弹（这就是「拒绝后不重复打扰」的全部逻辑）；
 * - **下载必须由用户点「更新」触发**，弹窗绝不自动开始下载；下载完成后再点
 *   「立即安装并重启」才静默安装（安装必然要退出应用，这个不可逆动作交给用户确认）；
 * - 应用内完成下载与安装，**正常流程不跳转 Gitee**（只有 release 没挂安装器
 *   附件时才提示去下载页兜底）。
 *
 * 状态只持久化 `ignoredVersion`：其余（检查结果、进度、失败原因）都是会话级的。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import { i18n } from '@/languages'
import { listenChannel } from '@/api/omp/bridge'
import { downloadAppUpdate, installAppUpdate } from '@/api/omp/commands'
import { fetchLatestRelease, isRemoteNewer, type AppRelease } from '@/services/omp/app-update'
import { setAppUpdateFlag } from '@/services/omp/app-update-flag'

export type AppUpdatePhase = 'prompt' | 'downloading' | 'ready' | 'installing' | 'failed'

/** 下载进度事件名（与 Rust 侧 `app-update://progress` 一致） */
export const APP_UPDATE_PROGRESS_EVENT = 'app-update://progress'

const APP_VERSION = __APP_VERSION__

/** 本会话是否已自动查过（跨组件共享，避免工作台/关于各查一遍） */
let autoCheckRan = false
/** 在飞检查的 promise：同一时刻只发一次请求，后到的调用 join 它（见 check） */
let inFlight: Promise<void> | null = null
/** 在飞期间是否合入过非静默调用（结束后需要补跑一次，让用户看到结果） */
let pendingManual = false
/** 进度订阅解绑函数（下载结束即释放，避免重复订阅） */
let unsubscribeProgress: (() => void) | null = null

type AppUpdateStore = ReturnType<typeof useAppUpdateStore>

function stopProgressListener(): void {
  unsubscribeProgress?.()
  unsubscribeProgress = null
}

async function startProgressListener(store: AppUpdateStore): Promise<void> {
  stopProgressListener()
  unsubscribeProgress = await listenChannel(APP_UPDATE_PROGRESS_EVENT, (payload) => {
    const downloaded = Number(payload.downloaded ?? 0)
    const total = Number(payload.total ?? 0)
    if (!Number.isFinite(downloaded) || downloaded < 0) return
    store.progress = { downloaded, total: Number.isFinite(total) && total > 0 ? total : 0 }
  })
}

export const useAppUpdateStore = defineStore('ompdesktop-app-update', {
  state: () => ({
    /** 已拒绝（忽略）的版本号：同版本不再自动弹，换版本必弹 */
    ignoredVersion: '',
    release: null as AppRelease | null,
    /** 本会话是否已尝试过自动检查（失败也算，避免反复打扰） */
    checkedThisSession: false,
    checking: false,
    phase: 'prompt' as AppUpdatePhase,
    /** 已下载安装器路径（ready 态才有值） */
    installerPath: '',
    progress: null as { downloaded: number; total: number } | null,
    /** 失败/手动检查失败的原因（自动检查失败不写，保持静默） */
    errorText: '',
    /** 用户手动关掉卡片（不写 ignoredVersion：下次会话或手动检查仍会提示） */
    noticeClosed: false,
  }),
  getters: {
    /** 远端是否有比当前更新的版本 */
    hasUpdate(state): boolean {
      return !!state.release && isRemoteNewer(APP_VERSION, state.release.version)
    },
    /** 是否该显示左下角更新卡片 */
    noticeVisible(): boolean {
      return this.hasUpdate && !this.noticeClosed && this.ignoredVersion !== this.release?.version
    },
    /** release 是否挂了 exe 附件（没有就只能去下载页） */
    canInstallInApp(state): boolean {
      return !!state.release?.assetUrl
    },
    /** 下载进度百分比（total 缺失时返回 0） */
    downloadPercent(state): number {
      const total = state.progress?.total ?? 0
      if (total <= 0) return 0
      return Math.min(100, Math.round(((state.progress?.downloaded ?? 0) / total) * 100))
    },
    /** 当前应用版本（卡片文案用） */
    currentVersion(): string {
      return APP_VERSION
    },
  },
  actions: {
    /** 启动时调用：每会话只自动检查一次 */
    async checkOnce(): Promise<void> {
      if (autoCheckRan) return
      autoCheckRan = true
      await this.check(true)
    },

    /**
     * 检查更新。
     * `silent = true`（自动检查）：失败与「已是最新」都不产生任何打扰；
     * `silent = false`（关于弹窗里手动点 / 打开即检查）：失败写入 `errorText` 供界面展示。
     *
     * 防重入是「合并」而不是「丢弃」：已有检查在飞时后到的调用 await 同一次请求，
     * 不再自己发一次。直接 return 会让「打开关于即检查」变成空操作 —— 界面停在
     * 「检查中」，等在飞那次（通常是启动时的静默检查）自己结束，而它失败又不写
     * `errorText`，用户点开对话框只看到转圈停掉、手里一个结果都没有，必须再手点一次。
     */
    async check(silent = true): Promise<void> {
      if (inFlight) {
        // 非静默调用要留下痕迹：在飞那次若空手而归，结束后补跑一次带错误提示的
        if (!silent) pendingManual = true
        await inFlight
        return
      }
      inFlight = this.runCheck(silent)
      try {
        await inFlight
      } finally {
        inFlight = null
        if (pendingManual) {
          pendingManual = false
          // 在飞那次是静默的、且既没 release 也没 error：补跑一次，让非静默
          // 调用方一定拿到看得见的结论（补跑自身失败也会写 errorText，不会递归）
          if (!this.release && !this.errorText) await this.check(false)
        }
      }
    },

    /** 真正发请求的一段（与防重入的收尾拆开，合并分支才能共用同一份状态机） */
    async runCheck(silent: boolean): Promise<void> {
      this.checking = true
      try {
        const release = await fetchLatestRelease()
        if (!release) {
          if (!silent) this.errorText = i18n.global.t('omp.appCheckFailed')
          return
        }
        this.release = release
        this.errorText = ''
        // 新结果到位：清掉上次的临时关闭与失败态，卡片在确实有新版本时重新出现
        // （ignoredVersion 不动 —— 用户拒绝过的版本不该因为一次手动检查又弹回来）
        this.noticeClosed = false
        if (this.phase !== 'downloading' && this.phase !== 'installing') this.phase = 'prompt'
        // 壳层小绿点只看这个轻量标志（拒绝更新后仍然亮：新版本客观存在）
        setAppUpdateFlag(this.hasUpdate, this.release?.tag ?? '')
      } finally {
        this.checking = false
        this.checkedThisSession = true
      }
    },

    /** 拒绝本次更新：把「版本号 + 拒绝状态」绑定持久化 */
    ignore(): void {
      this.ignoredVersion = this.release?.version ?? ''
      this.noticeClosed = true
    },

    /** 手动关闭卡片（不改拒绝绑定，下次会话仍会提示） */
    closeNotice(): void {
      this.noticeClosed = true
    },

    /** 点「更新」：用户显式同意后才开始下载 */
    async accept(): Promise<void> {
      const release = this.release
      if (!release || this.phase === 'downloading' || this.phase === 'installing') return
      if (!release.assetUrl) {
        this.errorText = i18n.global.t('omp.appUpdateNoAsset')
        this.phase = 'failed'
        return
      }
      this.noticeClosed = false
      this.phase = 'downloading'
      this.errorText = ''
      this.progress = { downloaded: 0, total: release.assetSize }
      try {
        // 进度监听也纳入失败分支：订阅失败若不 catch，状态机会卡死在
        // downloading（重入守卫挡住重试）且无任何错误提示
        await startProgressListener(this)
        this.installerPath = await downloadAppUpdate(release.assetUrl)
        this.phase = 'ready'
      } catch (error) {
        this.errorText = error instanceof Error ? error.message : i18n.global.t('omp.appUpdateFailed')
        this.phase = 'failed'
      } finally {
        stopProgressListener()
      }
    },

    /**
     * 点「立即安装并重启」：静默安装后重启应用。
     * 命令返回即代表脚本已拉起，正常情况下进程随即退出。
     */
    async install(): Promise<void> {
      if (!this.installerPath || this.phase === 'installing') return
      this.phase = 'installing'
      this.errorText = ''
      try {
        await installAppUpdate(this.installerPath)
      } catch (error) {
        this.errorText = error instanceof Error ? error.message : i18n.global.t('omp.appUpdateFailed')
        this.phase = 'failed'
      }
    },

    /** 重试：清掉失败态回到 prompt（ready 态重试 = 直接安装） */
    retry(): void {
      this.errorText = ''
      this.phase = this.installerPath ? 'ready' : 'prompt'
    },
  },
  persist: {
    ...piniaPersistConfig('ompdesktop-app-update'),
    pick: ['ignoredVersion'],
  },
})
