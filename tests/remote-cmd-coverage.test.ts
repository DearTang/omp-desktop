/**
 * 远程命令白名单的覆盖率门禁。
 *
 * 桌面端每加一个 tauri 命令，它就**可能**被远程端驱动（命令代理把 invoke
 * 转发到桌面端执行）。白名单里没登记的命令会落到「默认 write」——需要控制
 * 权限，但**没人知道它存在**，也可能根本不该远程可用（装软件、改系统配置…）。
 *
 * 这道门禁把「新增命令必须想一遍远程策略」变成机械检查：
 * Rust 注册表里出现白名单未覆盖的命令 → 测试失败，报出命令名。
 *
 * 登记方式：在 `remote-cmd-policy.ts` 的三张表里给它定档
 * （DENY / READ_EXPLICIT / READ_PREFIX_WRITE），或确认它匹配既有前缀规则。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyRemoteCmd } from '@/services/omp/remote-cmd-policy'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

/**
 * Rust 注册的命令名。
 *
 * 从 `generate_handler!` 块里取条目——命令名就是最后一段
 * （`agent::agent_start` → `agent_start`，裸函数 `show_main_window` 原样），
 * 与前端 invokeCommand 的第一个参数同名。
 */
function rustCommands(): string[] {
  const source = read('src-tauri/src/lib.rs')
  const start = source.indexOf('tauri::generate_handler![')
  if (start < 0) throw new Error('未找到 generate_handler! 注册块')
  const end = source.indexOf(']', start)
  const block = source.slice(start, end)
  const names = new Set<string>()
  // `module::command` 与裸函数名两种形式
  for (const match of block.matchAll(/([a-z_0-9]+)::([a-z_0-9]+)\s*,/g)) {
    names.add(match[2])
  }
  for (const match of block.matchAll(/^\s*([a-z_][a-z_0-9]*)\s*,\s*$/gm)) {
    names.add(match[1])
  }
  return [...names]
}

describe('远程命令白名单覆盖率', () => {
  it('写类命令都在白名单里显式定档（只读命令靠前缀规则自动覆盖）', () => {
    const commands = rustCommands()
    expect(commands.length).toBeGreaterThan(100)

    // 只读命令有前缀规则兜底（get_/list_/read_/…），不需要逐个登记；
    // 写类命令必须显式进表——它们才是有副作用、远程可驱动的那批。
    const readPrefixes = [/^get_/, /^list_/, /^read_/, /^check_/, /^lookup_/, /^probe_/, /^query_/]
    const policy = read('src/services/omp/remote-cmd-policy.ts')
    const explicit = new Set([...policy.matchAll(/'([a-z_0-9]+)':\s*true/g)].map((m) => m[1]))

    const uncovered = commands.filter((cmd) => {
      // 显式登记过（DENY / READ_EXPLICIT / WRITE_EXPLICIT 任一张表）
      if (explicit.has(cmd)) return false
      if (readPrefixes.some((prefix) => prefix.test(cmd))) return false
      // 落在默认 write 档：说明既没进显式表、也没匹配前缀——
      // 对新命令来说这正是「没人想过它能不能远程用」的信号。
      return classifyRemoteCmd(cmd) === 'write'
    })

    expect(
      uncovered,
      `这些写类命令没有明确的远程策略（默认落在 write 档，任何人拿到控制权限就能远程触发）：` +
        `在 remote-cmd-policy.ts 的 DENY / READ_EXPLICIT 里定档。` +
        `命中：${uncovered.join(', ')}`,
    ).toEqual([])
  })

  it('可从备份元数据恢复任意路径的命令必须 deny', () => {
    expect(classifyRemoteCmd('skill_repair_rollback')).toBe('deny')
  })

  it('白名单里的命令名都真实存在（防改名后留死条目）', () => {
    const commands = new Set(rustCommands())
    const policy = read('src/services/omp/remote-cmd-policy.ts')
    // 白名单里登记的命令名
    const registered = [...policy.matchAll(/'([a-z_0-9]+)':\s*true/g)].map((m) => m[1])
    const missing = registered.filter((cmd) => !commands.has(cmd))
    expect(
      missing,
      `白名单里登记了不存在的命令（Rust 侧已改名或删除）：${missing.join(', ')}`,
    ).toEqual([])
  })

  it('远程开发连接与凭据命令只能桌面本地执行', () => {
    const commands = [
      'remote_host_list',
      'remote_host_save',
      'remote_host_remove',
      'remote_host_probe',
      'remote_host_list_dirs',
      'remote_path_resolve',
      'remote_host_import_ssh_config',
      'remote_file_read',
      'remote_file_write',
      'remote_search_files',
      'remote_git_status',
      'remote_git_diff',
      'remote_sessions_list',
      'open_project_preview',
      'cc_safety_net_state',
      'cc_safety_net_open_gui',
      'cc_safety_net_create_proposal',
      'hermes_config_get',
      'hermes_config_save',
      'hermes_gateway_attach',
      'hermes_gateway_disconnect',
    ]
    for (const command of commands) expect(classifyRemoteCmd(command), command).toBe('deny')
  })

  /**
   * 「能读任意路径文件内容」的命令必须 deny。
   *
   * 判据是**能力**不是命令名：`read_image_file` 与 `read_project_file` 的
   * cwd/path 都由远程端给，等于把「读桌面磁盘任意文件」的通道挂在房间密钥后面。
   * 这类命令远程侧一旦没有对应界面，就只有越权读取面——必须 deny。
   */
  it('读任意路径文件内容的命令必须 deny', () => {
    const arbitraryFileReaders = ['read_image_file', 'read_project_file']
    for (const cmd of arbitraryFileReaders) {
      expect(
        classifyRemoteCmd(cmd),
        `${cmd} 能读任意路径的文件内容，必须定档 deny（改档前先想清楚远程侧有没有用它）`,
      ).toBe('deny')
    }
    // 文件树与 @ 搜索只返回文件名/路径，不读内容；远程 Web 端复用工作台界面，
    // 文件树和项目可用性检查都调用它们，保持 read 档。
    expect(classifyRemoteCmd('search_project_files')).toBe('read')
    expect(classifyRemoteCmd('list_project_dir')).toBe('read')
  })

  it('插件能力修改与体检自动修复必须归类为 write，只读查询保持 read', () => {
    expect(classifyRemoteCmd('plugin_features')).toBe('read')
    expect(classifyRemoteCmd('plugin_doctor')).toBe('read')
    expect(classifyRemoteCmd('plugin_set_features')).toBe('write')
    expect(classifyRemoteCmd('plugin_doctor_fix')).toBe('write')
  })
})
