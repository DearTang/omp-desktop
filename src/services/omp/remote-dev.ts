/** 远程开发：主机、文件域与 Hermes 连接的统一前端入口。 */
import { invokeCommand } from '@/api/omp/bridge'

export interface RemoteHost {
  id: string
  name: string
  host: string
  user?: string
  port: number
  identityFile?: string
  workspace?: string
  profile?: string
}

export interface RemoteProbe {
  stage: string
  ok: boolean
  message: string
  version?: string
  recommendedVersion?: string
  workspaceValid?: boolean
  python3Valid?: boolean
}

export interface RemoteDirEntry {
  name: string
  path: string
  isDir: boolean
}

export interface RemoteFilePreview {
  content: string
  bytes: number
  truncated: boolean
  isBinary: boolean
  utf8Valid: boolean
  revision: string
  mtimeMs: number
}

export interface RemoteGitStatus {
  repoRoot: string
  isRepository: boolean
  branch: string
  changes: Array<{ path: string; section: string; kind: string }>
}

export interface RemoteGitDiff {
  path: string
  patch: string
  truncated: boolean
}

export interface RemoteSessionMeta {
  id: string
  title: string
  cwd: string
  timestamp: string
  /** 与本地 TaskItem 一致：Unix 秒。 */
  modified: number
}

/** 本地与远程是不同文件域；workspace 始终是对应域内的绝对路径。 */
export interface RemoteFileScope {
  hostId: string
  workspace: string
}

/** 同一远端文件域按主机与工作区判定；父级 computed 每次可能返回新对象。 */
export function sameRemoteScope(
  left: RemoteFileScope | undefined,
  right: RemoteFileScope | undefined,
): boolean {
  return left?.hostId === right?.hostId && left?.workspace === right?.workspace
}

export interface HermesAttachment {
  tunnelId: string
  wsUrl: string
  profileId?: string
  instanceId?: string
}

export function listRemoteHosts(): Promise<RemoteHost[]> {
  return invokeCommand('remote_host_list')
}

export function saveRemoteHost(host: RemoteHost): Promise<RemoteHost> {
  return invokeCommand('remote_host_save', { host: { ...host } })
}

export function removeRemoteHost(hostId: string): Promise<void> {
  return invokeCommand('remote_host_remove', { hostId })
}

export function probeRemoteHost(hostId: string): Promise<RemoteProbe> {
  return invokeCommand('remote_host_probe', { hostId })
}

/** 服务器公钥指纹（首次连接核对）：算法、SHA256 与可直接写入 known_hosts 的原文行。 */
export interface RemoteHostKey {
  algorithm: string
  fingerprint: string
  keyLine: string
}

export interface RemoteFingerprint {
  keys: RemoteHostKey[]
  /** 该主机已在 known_hosts 中登记（指纹变化时应用会拒绝覆盖）。 */
  trusted: boolean
}

/** 首次连接取服务器公钥指纹；不建立会话、不做认证。 */
export function fingerprintRemoteHost(hostId: string): Promise<RemoteFingerprint> {
  return invokeCommand('remote_host_fingerprint', { hostId })
}

/** 信任服务器公钥：只写入与确认值一致、且现取到的 `ssh-keyscan` 原始行。 */
export function trustRemoteHost(hostId: string, fingerprints: string[]): Promise<void> {
  return invokeCommand('remote_host_trust', { hostId, fingerprints })
}

/**
 * 把远端路径解析成服务器上的绝对路径；目录不存在或不可访问时抛错。
 * 登记远程项目必须先过它：远端会话头记录的 cwd 是绝对路径，登记项要与它同形。
 */
export function resolveRemotePath(hostId: string, path: string): Promise<string> {
  return invokeCommand('remote_path_resolve', { hostId, path })
}

export function listRemoteDirs(hostId: string, path: string): Promise<RemoteDirEntry[]> {
  return invokeCommand('remote_host_list_dirs', { hostId, path })
}

export function importSshConfig(): Promise<Array<{
  alias: string
  host: string
  user?: string
  port: number
  identityFile?: string
}>> {
  return invokeCommand('remote_host_import_ssh_config')
}

export function readRemoteFile(scope: RemoteFileScope, path: string): Promise<RemoteFilePreview> {
  return invokeCommand('remote_file_read', { hostId: scope.hostId, workspace: scope.workspace, path })
}

export function writeRemoteFile(
  scope: RemoteFileScope,
  path: string,
  content: string,
  expectedRevision: string,
): Promise<void> {
  return invokeCommand('remote_file_write', {
    hostId: scope.hostId,
    workspace: scope.workspace,
    path,
    content,
    expectedRevision,
  })
}

export function searchRemoteFiles(scope: RemoteFileScope, query: string): Promise<Array<{ path: string; isDir: boolean }>> {
  return invokeCommand('remote_search_files', { hostId: scope.hostId, workspace: scope.workspace, query })
}

export function remoteGitStatus(scope: RemoteFileScope): Promise<RemoteGitStatus> {
  return invokeCommand('remote_git_status', { hostId: scope.hostId, workspace: scope.workspace })
}

/**
 * 后端错误的结构化码前缀（`[code] 文案`）：判定用码，界面只显示文案。
 * 文案会随提示语调整，不能拿来当跨层契约。
 */
const REMOTE_ERROR_CODE = /^\[[a-z0-9-]+\]\s*/

export function stripRemoteErrorCode(message: string): string {
  return message.replace(REMOTE_ERROR_CODE, '')
}

/** 残留工作区锁（holder 已死）：只有用户确认接管才继续，见 Rust `LeaseError::Stale`。 */
const REMOTE_LEASE_STALE = '[remote-lease-stale]'

export function isRemoteLeaseStale(message: string): boolean {
  return message.startsWith(REMOTE_LEASE_STALE)
}

/** 远端目录条目转为文件树使用的 workspace 相对路径。 */
export function remoteTreeEntry(entry: RemoteDirEntry, workspace: string): { name: string; path: string; isDir: boolean } {
  const root = workspace.replace(/\/+$/, '')
  const path = entry.path === root ? '' : entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.path
  return { name: entry.name, path, isDir: entry.isDir }
}

export function remoteGitDiff(scope: RemoteFileScope, path: string): Promise<RemoteGitDiff> {
  return invokeCommand('remote_git_diff', { hostId: scope.hostId, workspace: scope.workspace, path })
}

export function listRemoteSessions(scope: RemoteFileScope): Promise<RemoteSessionMeta[]> {
  return invokeCommand('remote_sessions_list', { hostId: scope.hostId, workspace: scope.workspace })
}

export function getHermesConfig(): Promise<{ hostId: string }> {
  return invokeCommand('hermes_config_get')
}

export function saveHermesConfig(hostId: string): Promise<{ hostId: string }> {
  return invokeCommand('hermes_config_save', { hostId })
}

export function attachHermesGateway(hostId?: string): Promise<HermesAttachment> {
  return invokeCommand('hermes_gateway_attach', hostId ? { hostId } : {})
}

export function detachHermesGateway(tunnelId: string): Promise<void> {
  return invokeCommand('hermes_gateway_disconnect', { tunnelId })
}
