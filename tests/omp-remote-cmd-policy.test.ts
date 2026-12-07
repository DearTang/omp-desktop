/**
 * 远程命令代理白名单的契约测试。
 *
 * 这张表是安全边界：远程浏览器能驱动桌面端哪些能力，全靠三档分级。
 * 钉住四件容易悄悄坏掉的事：
 * 1. deny 组恒拒（含 view 档）——删错一行就是把任意文件读取或软件安装
 *    暴露到房间密钥之后；
 * 2. read 前缀与显式表放行只读命令，view 档可用；
 * 3. read_models_config 这类含密钥的回显必须归 write（view 档不给看）；
 * 4. 未知命令默认 write——新命令先需要控制权限，不是默认放行。
 */
import { describe, expect, it } from 'vitest'
import {
  classifyRemoteCmd,
  remoteCmdAllowed,
  remoteEventChannelAllowed,
} from '@/services/omp/remote-cmd-policy'

describe('远程命令分级', () => {
  it('deny 组：任意文件读取、凭据整包、软件安装、不可逆 git、远程自身', () => {
    for (const cmd of [
      'read_image_file',
      'clipboard_file_paths',
      'export_models_config',
      'import_models_config',
      'update_omp',
      'install_omp',
      'download_app_update',
      'autostart_set',
      'git_push',
      'git_discard',
      'http_fetch_text',
      'remote_update_config',
      'remote_cmd_send',
      'show_main_window',
      'pet_set',
      // 配额凭据面：includeTrace 为真时返回原始响应与请求头（含明文
      // Authorization）；渲染层恒传 false，但远程端可自行构造参数
      'quota_script_vars',
      'quota_query_test',
      // 重启桌面应用会杀掉正在服务远程的那台机器
      'app_restart',
    ]) {
      expect(classifyRemoteCmd(cmd), cmd).toBe('deny')
    }
  })

  it('read 前缀：get_/list_/read_/check_/lookup_/probe_/query_ 归类为只读', () => {
    for (const cmd of [
      'get_omp_info',
      'list_sessions',
      'check_omp_install',
      'lookup_model_metadata',
      'probe_mcp_server',
      'query_provider_models',
      'read_omp_session_timeline',
    ]) {
      expect(classifyRemoteCmd(cmd), cmd).toBe('read')
    }
  })

  it('read 显式表：不符合前缀但确实只读的命令', () => {
    for (const cmd of ['git_status', 'git_diff', 'app_perf_snapshot', 'omp_daemon_units', 'omp_gc_preview']) {
      expect(classifyRemoteCmd(cmd), cmd).toBe('read')
    }
  })

  it('read_models_config 回显明文 apiKey，归 write（view 档不给看）', () => {
    expect(classifyRemoteCmd('read_models_config')).toBe('write')
  })

  it('回显明文凭据的读取命令归 write：配额源密码、代理密码（view 档不给看）', () => {
    // quota_sources_get 返回解密后的 account_password 与 extra_vars 里的 token；
    // proxy_settings_get 返回 ProxySettings.password。
    // read_omp_config 回传 config.yml 原文（含 auth.broker.token 等明文凭据）
    for (const cmd of ['quota_sources_get', 'proxy_settings_get', 'read_omp_config']) {
      expect(classifyRemoteCmd(cmd), cmd).toBe('write')
      expect(remoteCmdAllowed(cmd, true).ok, cmd).toBe(false)
      expect(remoteCmdAllowed(cmd, false).ok, cmd).toBe(true)
    }
  })

  it('proxy_test_connection 借桌面端探测任意 host:port，归 write（SSRF 面）', () => {
    expect(classifyRemoteCmd('proxy_test_connection')).toBe('write')
    expect(remoteCmdAllowed('proxy_test_connection', true).ok).toBe(false)
  })

  it('未知命令默认 write，不默认放行', () => {
    expect(classifyRemoteCmd('some_future_command')).toBe('write')
  })

  it('远程端取会话图片走 read_omp_blob（只读），任意文件读取仍被拒', () => {
    expect(classifyRemoteCmd('read_omp_blob')).toBe('read')
    expect(classifyRemoteCmd('read_image_file')).toBe('deny')
  })
})

describe('远程命令档位校验', () => {
  it('view 档：放行只读、拒绝写与动作', () => {
    expect(remoteCmdAllowed('list_sessions', true).ok).toBe(true)
    expect(remoteCmdAllowed('agent_start', true).ok).toBe(false)
    expect(remoteCmdAllowed('save_omp_config', true).ok).toBe(false)
  })

  it('control 档：放行只读与写', () => {
    expect(remoteCmdAllowed('list_sessions', false).ok).toBe(true)
    expect(remoteCmdAllowed('agent_start', false).ok).toBe(true)
    expect(remoteCmdAllowed('save_omp_config', false).ok).toBe(true)
  })

  it('deny 组：任何档位都拒，且给可展示的原因', () => {
    for (const viewOnly of [true, false]) {
      const verdict = remoteCmdAllowed('read_image_file', viewOnly)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) expect(verdict.reason).toContain('read_image_file')
    }
  })
})

describe('远程事件通道白名单', () => {
  it('会话帧不走事件转发（data 通道已逐帧转发）', () => {
    expect(remoteEventChannelAllowed('omp-frame')).toBe(false)
  })

  it('日志 / 退出 / 长命令回执 / PTY 流放行', () => {
    for (const channel of ['omp-log', 'omp-exit', 'remote://cmd:req-1', 'pty-output', 'pty-exit']) {
      expect(remoteEventChannelAllowed(channel), channel).toBe(true)
    }
  })

  it('桌面内部的远程事件不放行：状态帧带着注册码与同步口令', () => {
    for (const channel of [
      'remote://status',
      'remote://lockout',
      'remote://session-request',
      'remote://cmd-request',
      'remote://models-updated',
      'remote://session-started',
      'remote://',
    ]) {
      expect(remoteEventChannelAllowed(channel), channel).toBe(false)
    }
  })

  it('只读房间拿不到 PTY 流：终端输出属控制档', () => {
    // 事件订阅不经过命令白名单，view 档必须在这里单独拦——
    // 否则一条只读链接就能把每个 tab 的终端输出（含粘贴的密钥）读走。
    for (const channel of ['pty-output', 'pty-exit']) {
      expect(remoteEventChannelAllowed(channel, true), channel).toBe(false)
    }
    // 日志与长命令回执是只读房间的必需信息，收紧 PTY 不连带误伤它们
    for (const channel of ['omp-log', 'omp-exit', 'remote://cmd:req-1']) {
      expect(remoteEventChannelAllowed(channel, true), channel).toBe(true)
    }
  })

  it('任意其它通道拒绝', () => {
    for (const channel of ['window://state', 'pet://reload', 'app-update']) {
      expect(remoteEventChannelAllowed(channel), channel).toBe(false)
    }
  })
})
