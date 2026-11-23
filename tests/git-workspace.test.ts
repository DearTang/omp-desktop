/**
 * git-workspace 换算层单测：仓库相对 ↔ workspace 相对的路径换算、
 * 同文件多段并段、目录递归计数——树标记与预览变更页都查这张表，
 * 换算错一处标记就指错文件，纯函数全部锁死。
 */
import { describe, expect, it } from 'vitest'
import type { GitFileChange, GitStatus } from '@/api/omp/types'
import {
  buildDirCounts,
  toRepoRelativePath,
  toWorkspaceRelative,
  workspaceStatusOf,
} from '@/services/omp/git-workspace'

function statusOf(changes: GitFileChange[], repoRoot = 'F:/proj'): GitStatus {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot,
    branch: 'main',
    upstream: null,
    detached: false,
    ahead: 0,
    behind: 0,
    operation: null,
    identityConfigured: true,
    changes,
  }
}

function change(path: string, section: GitFileChange['section'], kind: GitFileChange['kind'] = 'modified'): GitFileChange {
  return { path, kind, section, added: 1, removed: 0 }
}

describe('toWorkspaceRelative：仓库相对 → workspace 相对', () => {
  it('workspace 即仓库根：原样返回（分隔符归一）', () => {
    expect(toWorkspaceRelative('F:/proj', 'F:/proj', 'src/a.ts')).toBe('src/a.ts')
    expect(toWorkspaceRelative('F:\\proj', 'F:/proj/', 'src\\a.ts')).toBe('src/a.ts')
  })

  it('workspace 是仓库子目录：去前缀，仓库其余路径不进树', () => {
    expect(toWorkspaceRelative('F:/proj', 'F:/proj/packages/app', 'packages/app/src/a.ts')).toBe('src/a.ts')
    expect(toWorkspaceRelative('F:/proj', 'F:/proj/packages/app', 'packages/web/src/a.ts')).toBeNull()
    expect(toWorkspaceRelative('F:/proj', 'F:/proj/packages/app', 'README.md')).toBeNull()
  })

  it('大小写不敏感：Windows 盘符与段大小写常与 git 记录不一致', () => {
    expect(toWorkspaceRelative('f:/Proj', 'F:/proj', 'SRC/a.ts')).toBe('SRC/a.ts')
    expect(toWorkspaceRelative('F:/proj', 'F:/PROJ/packages/App', 'Packages/app/src/a.ts')).toBe('src/a.ts')
  })

  it('workspace 不在仓库内：null（防御，不该出现但出现即静默放弃）', () => {
    expect(toWorkspaceRelative('F:/proj', 'G:/other', 'src/a.ts')).toBeNull()
  })
})

describe('toRepoRelativePath：workspace 相对 → 仓库相对', () => {
  it('与 toWorkspaceRelative 互逆', () => {
    const root = 'F:/proj'
    const ws = 'F:/proj/packages/app'
    const original = 'packages/app/src/a.ts'
    expect(toRepoRelativePath(root, ws, toWorkspaceRelative(root, ws, original) ?? '')).toBe(original)
    expect(toRepoRelativePath(root, root, 'src/a.ts')).toBe('src/a.ts')
  })
})

describe('buildDirCounts：目录递归计数', () => {
  it('逐级祖先累加，根级文件不计数', () => {
    const counts = buildDirCounts(['src/a.ts', 'src/ui/b.ts', 'README.md'])
    expect(counts.get('src')).toBe(2)
    expect(counts.get('src/ui')).toBe(1)
    expect(counts.has('')).toBe(false)
  })

  it('同路径多条只计一次（调用方先并段）', () => {
    const counts = buildDirCounts(new Set(['src/a.ts', 'src/a.ts']))
    expect(counts.get('src')).toBe(1)
  })
})

describe('workspaceStatusOf：快照换算与并段', () => {
  it('MM（已暂存+未暂存同文件）并成一条，取未暂存段', () => {
    const status = statusOf([change('src/a.ts', 'staged'), change('src/a.ts', 'unstaged')])
    const ws = workspaceStatusOf(status, 'F:/proj')
    expect(ws.changes.size).toBe(1)
    expect(ws.changes.get('src/a.ts')?.section).toBe('unstaged')
    expect(ws.dirCounts.get('src')).toBe(1)
  })

  it('冲突段压过其余段（树上一眼看到冲突最要紧）', () => {
    const status = statusOf([change('src/a.ts', 'unstaged'), change('src/a.ts', 'conflicted')])
    expect(workspaceStatusOf(status, 'F:/proj').changes.get('src/a.ts')?.section).toBe('conflicted')
  })

  it('workspace 为子目录时过滤仓库其余条目并保留目录计数', () => {
    const status = statusOf([change('packages/app/src/a.ts', 'unstaged'), change('packages/web/b.ts', 'unstaged')])
    const ws = workspaceStatusOf(status, 'F:/proj/packages/app')
    expect(ws.changes.has('src/a.ts')).toBe(true)
    expect(ws.changes.has('packages/web/b.ts')).toBe(false)
    expect(ws.dirCounts.has('src')).toBe(true)
  })

  it('非仓库：changes 与 dirCounts 为空表，其余字段透传', () => {
    const ws = workspaceStatusOf({ ...statusOf([]), isRepository: false }, 'F:/plain')
    expect(ws.isRepository).toBe(false)
    expect(ws.changes.size).toBe(0)
    expect(ws.dirCounts.size).toBe(0)
  })
})
