/**
 * 安全修复的防回归测试（Rust 侧）。
 *
 * 覆盖的都是「改错了会静默失效」的那类修复：
 * - 凭据文件权限：改回普通 atomic_write 就是同机其他用户可读；
 * - 回环地址判定：改回前缀匹配就是明文传输豁免失效；
 * - 锁中毒：改回 unwrap 就是一次 panic 永久瘫痪子系统；
 * - 配额凭据：渲染进 URL 就是明文 Key 上屏。
 *
 * 断言走**源码契约**（读 Rust 源文件查关键调用），与仓库既有的
 * `tests/omp-session-usage-isolation.test.ts` 同一手法：这些是 Rust 侧的行为，
 * 从 TS 里跑真实的 Rust 进程代价太大。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(`${ROOT}/${file}`, 'utf8')

describe('凭据文件权限', () => {
  it('remote.json / zcode-proxy.json / models.yml 走权限收紧的写法', () => {
    // 这三个文件里分别是：relay 设备密钥、ZCode 转发器令牌、全部供应商明文 API Key
    const cases: [string, string][] = [
      ['src-tauri/src/remote/config.rs', 'remote.json'],
      ['src-tauri/src/zcode_proxy.rs', 'zcode-proxy.json'],
      ['src-tauri/src/models.rs', 'models.yml'],
    ]
    for (const [file, name] of cases) {
      const source = read(file)
      expect(source, `${file} 应写入 ${name}`).toContain(name)
      // 写盘必须走 atomic_write_credential（内部追加 chmod 0600）
      expect(
        source,
        `${file} 写 ${name} 必须用 atomic_write_credential（普通 atomic_write 权限是 0644）`,
      ).toContain('atomic_write_credential')
    }
  })

  it('凭据写盘不再直接用普通 atomic_write', () => {
    for (const file of [
      'src-tauri/src/remote/config.rs',
      'src-tauri/src/zcode_proxy.rs',
      'src-tauri/src/models.rs',
    ]) {
      const source = read(file)
      expect(
        source,
        `${file} 不应再直接调 atomic_write（那是无凭据文件的写法）`,
      ).not.toMatch(/[^_]atomic_write\(/)
    }
  })
})

describe('锁中毒容忍', () => {
  it('统一的 lock() 入口做中毒恢复', () => {
    const source = read('src-tauri/src/lock_util.rs')
    expect(source, 'lock_util 必须恢复中毒的锁').toContain('into_inner()')
  })

  it('高频路径不再有裸 lock().unwrap()', () => {
    // 这些文件在会话/终端/远程/工作流的热路径上：一次 panic 被放大成
    // 「该子系统此后每次调用都崩」
    for (const file of [
      'src-tauri/src/remote/mod.rs',
      'src-tauri/src/agent.rs',
      'src-tauri/src/pty.rs',
      'src-tauri/src/workflow.rs',
    ]) {
      const source = read(file)
      expect(source, `${file} 仍存在裸 lock().unwrap()`).not.toContain('lock().unwrap()')
    }
  })

  it('既有的 into_inner 写法也统一到 lock()', () => {
    // 仓库里此前有 19 处散落的 unwrap_or_else(|p| p.into_inner())，
    // 同一件事两种写法。现在统一到 lock_util::lock。
    for (const file of [
      'src-tauri/src/models.rs',
      'src-tauri/src/context_files.rs',
      'src-tauri/src/evolution.rs',
      'src-tauri/src/usage.rs',
    ]) {
      const source = read(file)
      expect(source, `${file} 仍有散落的 into_inner 写法`).not.toContain('into_inner()')
    }
  })
})

describe('远程地址的明文传输豁免', () => {
  it('回环判定按精确主机名，不按前缀', () => {
    const source = read('src-tauri/src/remote/mod.rs')
    expect(source, '回环判定不得用 starts_with 前缀匹配').not.toMatch(
      /fn is_loopback_url[\s\S]{0,400}starts_with/,
    )
    expect(source, '回环判定必须列出精确主机名').toContain('127.0.0.1')
  })
})

describe('远程内容加密', () => {
  it('data 帧必须加密，解密认证失败不得写会话', () => {
    const source = read('src-tauri/src/remote/mod.rs')
    expect(source).toContain('sync_crypto::encrypt_remote_frame')
    expect(source).toContain('sync_crypto::decrypt_remote_frame')
    expect(source).toContain('sync_crypto::remote_frame_counter')
  })

  it('内容私钥按凭据文件权限落盘，不出现在链接帧里', () => {
    const source = read('src-tauri/src/remote/key_exchange.rs')
    expect(source).toContain('atomic_write_credential')
    const protocol = read('src-tauri/src/remote/protocol.rs')
    expect(protocol).toContain('content_public_key')
    expect(protocol).not.toMatch(/private_key|private_pem/)
  })
})

describe('配额凭据不进 URL', () => {
  it('URL 模板不含 {{apiKey}} 替换', () => {
    const source = read('src-tauri/src/quota/mod.rs')
    // URL 走单独的渲染函数，凭据只允许出现在请求头与请求体
    expect(source, 'URL 渲染里不得替换凭据').not.toMatch(
      /fn render_url_template[\s\S]{0,400}apiKey/,
    )
    expect(source, 'URL 里出现 {{apiKey}} 必须直接报错').toContain('{{apiKey}}')
  })

  it('配额请求错误经过脱敏再上屏', () => {
    const source = read('src-tauri/src/quota/mod.rs')
    expect(source, '配额请求错误必须过 redact::scrub').toContain('redact::scrub')
  })
})

describe('路径护栏的 Windows 路径形态', () => {
  it('认得扩展路径前缀并截断备用数据流', () => {
    const source = read('src-tauri/src/ompdesktop_path_guard.js')
    expect(source, '必须识别 \\\\?\\ 扩展路径前缀').toContain('//?/')
    expect(source, '必须截断 NTFS 备用数据流').toContain('备用数据流')
  })
})
