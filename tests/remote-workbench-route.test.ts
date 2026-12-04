import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const workbench = readFileSync('src/views/workbench/index.vue', 'utf8')
const remote = readFileSync('src/views/workbench/components/use-workbench-remote.ts', 'utf8')

describe('远程工作台路由与资源清理', () => {
  it('远程新建任务路由不得把服务器 cwd 写进本机 activeWorkspace', () => {
    expect(workbench).toMatch(
      /if \(route\.path !== '\/workbench' \|\| task !== 'new' \|\| route\.query\.remoteHostId\) return/,
    )
  })

  it('Hermes 会话列表无论成功失败都断开临时客户端', () => {
    expect(remote).toMatch(/finally\s*\{\s*client\.disconnect\(\)/)
  })

  it('Hermes 恢复用服务端会话 ID 作 taskId 与路由，避免路由查不到 openTask', () => {
    expect(remote).toMatch(/const taskId = sessionId/)
    expect(remote).toMatch(/await createSession\(\{/)
    expect(remote).toMatch(/query: \{ task: taskId, cwd: scope\.workspace \}/)
  })

  it('远程项目名不查本机 worktree 归属表', () => {
    expect(remote).toMatch(/getActiveTask\(\)\?\.remoteHostId \|\| welcomeRemoteScope\.value \? path : worktreeOwnerOf\(path\) \|\| path/)
  })
})
