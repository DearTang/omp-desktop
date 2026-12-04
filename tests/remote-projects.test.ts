import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  isRemotePathLike,
  parseRemoteProjectKey,
  remoteProjectKey,
  remoteRelativePath,
  sameRemotePath,
} from '@/services/omp/remote-projects'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

describe('远程项目键与路径规则', () => {
  it('主机 id 含冒号也能解析：路径必以 / 或 ~ 开头，分隔符取第一个后跟它们的冒号', () => {
    const key = remoteProjectKey('gw:dev', '/srv/app')
    expect(key).toBe('remote:gw:dev:/srv/app')
    expect(parseRemoteProjectKey(key)).toEqual({ hostId: 'gw:dev', workspace: '/srv/app' })
    expect(parseRemoteProjectKey('remote:host-1:~/proj')).toEqual({ hostId: 'host-1', workspace: '~/proj' })
  })

  it('本机路径不是远程键', () => {
    expect(parseRemoteProjectKey('F:\\local-project')).toBeNull()
    expect(parseRemoteProjectKey('remote:host-1:proj')).toBeNull()
  })

  it('路径形态与后端同口径：~、~/… 或绝对路径', () => {
    expect(isRemotePathLike('~')).toBe(true)
    expect(isRemotePathLike('~/proj')).toBe(true)
    expect(isRemotePathLike('/srv/proj')).toBe(true)
    expect(isRemotePathLike('proj')).toBe(false)
    expect(isRemotePathLike('')).toBe(false)
  })

  it('正文里的文件路径按工作区相对口径归一，越界与无法解析的形态返回 null', () => {
    expect(remoteRelativePath('/srv/app', 'src/a.ts')).toBe('src/a.ts')
    expect(remoteRelativePath('/srv/app/', './src/a.ts')).toBe('src/a.ts')
    expect(remoteRelativePath('/srv/app', '/srv/app/src/a.ts')).toBe('src/a.ts')
    expect(remoteRelativePath('/srv/app', '/srv/app')).toBe('')
    // 前缀相似但不同目录、工作区外、未展开的 ~/ 与 ~ 工作区都不下结论
    expect(remoteRelativePath('/srv/app', '/srv/app2/src/a.ts')).toBeNull()
    expect(remoteRelativePath('/srv/app', '/etc/passwd')).toBeNull()
    expect(remoteRelativePath('/srv/app', '~/x')).toBeNull()
    expect(remoteRelativePath('~/proj', '/home/deploy/proj/a.ts')).toBeNull()
    expect(remoteRelativePath('/srv/app', '')).toBeNull()
  })

  it('旧会话的 ~/x 与登记的绝对路径按同一目录归并，名字相近的目录不误并', () => {
    expect(sameRemotePath('~/proj/app', '/home/deploy/proj/app')).toBe(true)
    expect(sameRemotePath('~/proj/app', '~/proj/app/')).toBe(true)
    expect(sameRemotePath('/srv/a', '/srv/a/')).toBe(true)
    expect(sameRemotePath('~/app', '/srv/xapp')).toBe(false)
    expect(sameRemotePath('~/app', '/srv/app/child')).toBe(false)
    // 家目录本身没有可比的后缀：不知道远端 HOME 就不下结论
    expect(sameRemotePath('~', '/home/deploy')).toBe(false)
  })
})

describe('远程项目登记', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('登记后键由主机与服务器绝对路径组成，重复登记只更新应用类型与显示名', () => {
    const store = useOmpProjectsStore()
    const key = store.addRemoteProject({ hostId: 'host-1', workspace: '/srv/app', backend: 'omp', name: '订单服务' })
    expect(key).toBe('remote:host-1:/srv/app')
    expect(store.projects[key]).toMatchObject({ remote: { hostId: 'host-1', backend: 'omp' }, name: '订单服务' })

    const again = store.addRemoteProject({ hostId: 'host-1', workspace: '/srv/app', backend: 'hermes' })
    expect(again).toBe(key)
    expect(store.projects[key]).toMatchObject({ remote: { backend: 'hermes' } })
    expect(store.projects[key]?.name).toBeUndefined()
  })

  it('移除只动本机登记：置顶与标注一起清掉，别的项目不受影响', () => {
    const store = useOmpProjectsStore()
    const key = store.addRemoteProject({ hostId: 'host-1', workspace: '/srv/app', backend: 'omp' })
    const other = store.addRemoteProject({ hostId: 'host-2', workspace: '/srv/other', backend: 'hermes' })
    store.ensureMeta('F:\\local')
    store.toggleProjectPin(key)
    store.setProjectLabel(key, 'pink')
    store.setProjectOrder([key, other, 'F:\\local'])

    store.removeRemoteProject(key)

    expect(store.projects[key]).toBeUndefined()
    expect(store.isProjectPinned(key)).toBe(false)
    expect(store.projectLabelOf(key)).toBeUndefined()
    expect(store.projectOrder).toEqual([other, 'F:\\local'])
    expect(store.projects[other]).toBeDefined()
    expect(store.projects['F:\\local']).toBeDefined()
  })

  it('本机项目没有远程登记，移除远程项目不会把它删掉', () => {
    const store = useOmpProjectsStore()
    store.ensureMeta('F:\\local')
    store.removeRemoteProject('F:\\local')
    expect(store.projects['F:\\local']).toBeDefined()
  })

  it('移除主机时级联移除它的全部远程项目，别的主机的项目保留', () => {
    const store = useOmpProjectsStore()
    store.addRemoteProject({ hostId: 'host-1', workspace: '/srv/a', backend: 'omp' })
    store.addRemoteProject({ hostId: 'host-1', workspace: '/srv/b', backend: 'hermes' })
    store.addRemoteProject({ hostId: 'host-2', workspace: '/srv/c', backend: 'omp' })

    expect(store.removeRemoteProjectsOfHost('host-1')).toBe(2)
    expect(store.remoteProjectKeysOfHost('host-1')).toEqual([])
    expect(store.remoteProjectKeysOfHost('host-2')).toEqual(['remote:host-2:/srv/c'])
  })
})
