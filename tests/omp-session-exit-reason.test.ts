import { describe, expect, it } from 'vitest'
import {
  classifyOmpExit,
  fallbackExitDetail,
  firstLine,
} from '@/services/omp/session-exit-reason'
import { stdinDisconnectNotice } from '@/services/omp/omp-compat'

/**
 * 真实 stderr 样本：omp 18.3.2 经 cmd /C 启动时的 fatal 输出。
 * 首行是 Bun 打印的 Bun.stdin 实现源码（readable-stream 的 _stream_readable.js 首行），
 * 正是它被误当成「退出原因」展示给了用户。
 */
const ENOTCONN_STDERR = `1 | (function (stream, autoAllocateChunkSize) {"use strict";
              ^
ENOTCONN: socket is not connected, open
 syscall: "open",
   errno: -107,
    code: "ENOTCONN"

      at R8e (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:48355:4381)
      at lB (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:48398:70)`

describe('classifyOmpExit', () => {
  it('识别 stdin 通道断开', () => {
    expect(classifyOmpExit(ENOTCONN_STDERR)).toBe('stdin-disconnected')
  })

  it('识别 readPipedInput 等待输入的诊断文案', () => {
    expect(classifyOmpExit('Reading prompt from piped stdin (waiting for EOF)')).toBe('stdin-disconnected')
  })

  it('识别模型与会话缺失', () => {
    expect(classifyOmpExit('Error: Model "deepseek-v4.1-flash" not found')).toBe('model-not-found')
    expect(classifyOmpExit('Error: Session "01a0d240" not found')).toBe('session-not-found')
  })

  it('识别「恢复会话时模型已不存在」：与 --model 不存在的兜底路径不同', () => {
    // 真实样本（omp 18.10.3）：不传 --model 恢复一个记录模型已被删掉的会话时进程退出
    const stderr = [
      'error: Could not restore model zcode-plan/glm-5.3-flash',
      '      at nqu (G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js:35606:19367)',
    ].join('\n')
    expect(classifyOmpExit(stderr)).toBe('session-model-missing')
    // 与 model-not-found 是两类：前者清本地默认模型、后者改用默认模型重开
    expect(classifyOmpExit('Error: Model "x/y" not found')).not.toBe('session-model-missing')
  })

  it('stdin 断开优先于「恢复模型失败」', () => {
    const mixed = 'error: Could not restore model a/b\n' + ENOTCONN_STDERR
    expect(classifyOmpExit(mixed)).toBe('stdin-disconnected')
  })

  it('stdin 断开优先于其它原因：18.3.2 是在读 stdin 时就抛了，参数根本没解析', () => {
    const mixed = 'Model "x" not found\n' + ENOTCONN_STDERR
    expect(classifyOmpExit(mixed)).toBe('stdin-disconnected')
  })

  it('未知原因与空输入返回 null（调用方回落到首行摘要）', () => {
    expect(classifyOmpExit('')).toBeNull()
    expect(classifyOmpExit('some unrelated failure')).toBeNull()
  })
})

describe('fallbackExitDetail', () => {
  it('取首个非空行', () => {
    expect(firstLine('\n\n  boom  \nsecond')).toBe('boom')
  })

  it('空 stderr 没有摘要', () => {
    expect(fallbackExitDetail('')).toBe('')
    expect(fallbackExitDetail('\n  \n')).toBe('')
  })

  it('超长首行截断，避免 toast 被撑爆', () => {
    const long = 'x'.repeat(500)
    const detail = fallbackExitDetail(long)
    expect(detail.length).toBeLessThan(long.length)
    expect(detail.endsWith('…')).toBe(true)
  })
})

describe('stdinDisconnectNotice', () => {
  it('只回传版本号，不给「版本过新、可回退」的引导', () => {
    // 版本守卫已整体删除：上界是手工常量，应用内更新一次 omp 就必然过期并误报
    // （18.3.5 > 18.3.4 时横幅常驻，而 18.3.4 恰恰是刚跑过会话的版本），
    // 且「回退到 18.3.4」对已在该版本上正常使用的用户是纯噪音。
    // 故障真因是应用自己接管管道时断了 stdin，与版本无关，见 omp-compat.ts 文件头。
    expect(stdinDisconnectNotice('18.3.5')).toEqual({ version: '18.3.5' })
  })

  it('版本探测失败时回传空串，由调用方翻成「未知版本」', () => {
    for (const raw of ['', '   ']) {
      expect(stdinDisconnectNotice(raw)).toEqual({ version: '' })
    }
  })

  it('不再暴露 known / outOfRange 字段', () => {
    const notice = stdinDisconnectNotice('99.0.0')
    expect(notice).not.toHaveProperty('known')
    expect(notice).not.toHaveProperty('outOfRange')
  })
})
