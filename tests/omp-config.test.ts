import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'
import {
  isConfigConflictError,
  listOmpConfigEntries,
  readOmpConfig,
  saveOmpConfig,
  saveOmpConfigEntries,
  writeOmpConfigRaw,
} from '@/api/omp/commands'
import {
  OMP_APPROVAL_LABEL_KEYS,
  OMP_APPROVAL_MODES,
  OMP_MARKETPLACE_AUTO_UPDATE,
  OMP_MARKETPLACE_AUTO_UPDATE_LABEL_KEYS,
  OMP_MEMORY_BACKENDS,
  OMP_MEMORY_LABEL_KEYS,
  OMP_MODEL_ROLES,
  OMP_ROLE_LABEL_KEYS,
  OMP_ROLE_STORAGE,
  OMP_ROLE_STORAGE_LABEL_KEYS,
  OMP_SYMBOL_LABEL_KEYS,
  OMP_SYMBOL_PRESETS,
} from '@/config/ompSettings'

function expectBilingual(key: string): void {
  expect(i18n.global.t(key, {}, { locale: 'zh-CN' })).not.toBe(key)
  expect(i18n.global.t(key, {}, { locale: 'en' })).not.toBe(key)
}

describe('omp 配置可选值', () => {
  it('模型角色与各枚举都有中英标签，且数量与映射一一对应', () => {
    expect(Object.keys(OMP_ROLE_LABEL_KEYS)).toHaveLength(OMP_MODEL_ROLES.length)
    expect(Object.keys(OMP_SYMBOL_LABEL_KEYS)).toHaveLength(OMP_SYMBOL_PRESETS.length)
    expect(Object.keys(OMP_MEMORY_LABEL_KEYS)).toHaveLength(OMP_MEMORY_BACKENDS.length)
    expect(Object.keys(OMP_APPROVAL_LABEL_KEYS)).toHaveLength(OMP_APPROVAL_MODES.length)
    expect(Object.keys(OMP_MARKETPLACE_AUTO_UPDATE_LABEL_KEYS)).toHaveLength(OMP_MARKETPLACE_AUTO_UPDATE.length)
    expect(Object.keys(OMP_ROLE_STORAGE_LABEL_KEYS)).toHaveLength(OMP_ROLE_STORAGE.length)

    for (const key of [
      ...Object.values(OMP_ROLE_LABEL_KEYS),
      ...Object.values(OMP_SYMBOL_LABEL_KEYS),
      ...Object.values(OMP_MEMORY_LABEL_KEYS),
      ...Object.values(OMP_APPROVAL_LABEL_KEYS),
      ...Object.values(OMP_MARKETPLACE_AUTO_UPDATE_LABEL_KEYS),
      ...Object.values(OMP_ROLE_STORAGE_LABEL_KEYS),
    ]) {
      expectBilingual(key)
    }
  })

})

describe('omp 配置读写（浏览器预览走 mock）', () => {
  it('读取返回配置路径与模型角色', async () => {
    const snapshot = await readOmpConfig()
    expect(snapshot.path).toContain('config.yml')
    expect(snapshot.modelRoles.default).toBeTruthy()
  })

  it('保存后回显改动（表单保存 → 重新渲染同一份数据）', async () => {
    const next = await saveOmpConfig({
      symbolPreset: 'ascii',
      modelRoles: { default: 'anthropic/claude-sonnet-4-5', smol: 'openai/gpt-4.1-mini' },
      webSearchEnabled: false,
    })
    expect(next.symbolPreset).toBe('ascii')
    expect(next.modelRoles.default).toBe('anthropic/claude-sonnet-4-5')
    expect(next.modelRoles.smol).toBe('openai/gpt-4.1-mini')
    expect(next.webSearchEnabled).toBe(false)
  })

  it('原始 YAML 覆盖写入后回显原文', async () => {
    const raw = 'symbolPreset: nerd\ntheme:\n  dark: titanium\n'
    const next = await writeOmpConfigRaw(raw)
    expect(next.raw).toBe(raw)
  })

  it('子智能体并发上限可写入、可回显，清空即删键回退默认', async () => {
    const set = await saveOmpConfig({ taskMaxConcurrency: 4 })
    expect(set.taskMaxConcurrency).toBe(4)

    // null = 删除该键（桌面端会话回退默认 5）
    const cleared = await saveOmpConfig({ taskMaxConcurrency: null })
    expect(cleared.taskMaxConcurrency).toBeNull()
  })

  it('MCP 命名空间阈值可写入、可回显，清空即删键回退默认 12', async () => {
    const set = await saveOmpConfig({ mcpNamespaceThreshold: 20 })
    expect(set.mcpNamespaceThreshold).toBe(20)

    // 0 是合法值（显式禁用聚合）
    const zero = await saveOmpConfig({ mcpNamespaceThreshold: 0 })
    expect(zero.mcpNamespaceThreshold).toBe(0)

    const cleared = await saveOmpConfig({ mcpNamespaceThreshold: null })
    expect(cleared.mcpNamespaceThreshold).toBeNull()
  })

  it('插件自动更新可写入、可回显，清空即删键', async () => {
    const auto = await saveOmpConfig({ marketplaceAutoUpdate: 'auto' })
    expect(auto.marketplaceAutoUpdate).toBe('auto')

    const off = await saveOmpConfig({ marketplaceAutoUpdate: 'off' })
    expect(off.marketplaceAutoUpdate).toBe('off')

    // 空串 = 删键：回显空（omp 默认 notify），不是把空串当值存住
    const cleared = await saveOmpConfig({ marketplaceAutoUpdate: '' })
    expect(cleared.marketplaceAutoUpdate).toBe('')
  })
})

describe('omp 配置 raw 覆盖写的并发冲突检测', () => {
  it('读取快照带回内容指纹，覆盖写回时原样传给后端', async () => {
    const before = await readOmpConfig()
    // 文件存在时必须给出非空指纹，否则后端收不到基线、冲突检测形同虚设
    expect(before.exists).toBe(true)
    expect(before.rawRevision).toBeTruthy()

    const next = await writeOmpConfigRaw(before.raw, before.rawRevision)
    // 写回成功后指纹必须刷新，否则同一窗口下一次保存会被自己判成冲突
    expect(next.rawRevision).toBeTruthy()
    expect(next.rawRevision).not.toBe('')
  })

  it('能从错误对象里识别出冲突（Error 与裸字符串两种形态）', () => {
    const message = '__CONFIG_CONFLICT__ 配置已被外部修改，请重新读取后再保存'
    expect(isConfigConflictError(new Error(message))).toBe(true)
    expect(isConfigConflictError(message)).toBe(true)
    // 其它错误不能被误判成冲突，否则正常报错会误导用户去点重新读取
    expect(isConfigConflictError(new Error('YAML 解析失败'))).toBe(false)
    expect(isConfigConflictError(undefined)).toBe(false)
  })

  it('冲突与覆盖写的提示文案中英双语齐备', () => {
    for (const key of ['omp.configRawConflict', 'omp.configRawOverwriteHint']) {
      expectBilingual(key)
    }
  })
})

describe('omp 配置面板文案', () => {
  it('中英双语齐备', () => {
    for (const key of [
      'omp.settingsOmpConfig',
      'omp.configReload',
      'omp.configSave',
      'omp.configSaved',
      'omp.configSaveFailed',
      'omp.configModelRoles',
      'omp.configAppearance',
      'omp.configBehavior',
      'omp.configWebSearch',
      'omp.configWebSearchEnabled',
      'omp.configWebSearchEnabledHint',
      'omp.configAdvanced',
      'omp.configSaveRaw',
      'omp.configRunList',
      'omp.configAll',
      'omp.configAllHint',
      'omp.configSearch',
      'omp.configGroupAll',
      'omp.configOnlyChanged',
      'omp.configUnset',
      'omp.configRedacted',
      'omp.configResetItem',
      'omp.configSaveEntries',
      'omp.configEntriesDirty',
      'omp.configEntriesEmpty',
      'omp.configEntriesLoadFailed',
      'omp.configEntriesSaved',
      'omp.configJsonInvalid',
      'omp.configValueHint',
      'omp.configTabAppearance',
      'omp.configTabContext',
      'omp.configTabFiles',
      'omp.configTabInteraction',
      'omp.configTabInternal',
      'omp.configTabMemory',
      'omp.configTabModel',
      'omp.configTabProviders',
      'omp.configTabShell',
      'omp.configTabTasks',
      'omp.configTabTools',
      'omp.configTabConfig',
      'omp.configTaskConcurrency',
      'omp.configTaskConcurrencyHint',
      'omp.configMcpNamespaceThreshold',
      'omp.configMcpNamespaceThresholdHint',
      'omp.loopTitle',
      'omp.loopHint',
    ]) {
      expectBilingual(key)
    }
  })
})

describe('omp 全量设置项（浏览器预览走 mock）', () => {
  it('列出全部设置项，带分组、类型与枚举取值', async () => {
    const entries = await listOmpConfigEntries()
    expect(entries.length).toBeGreaterThan(0)

    const symbol = entries.find((entry) => entry.key === 'symbolPreset')
    expect(symbol?.tab).toBe('appearance')
    expect(symbol?.kind).toBe('enum')
    expect(symbol?.options).toEqual(['unicode', 'nerd', 'ascii'])

    // 未设置项与已脱敏项都要能区分
    const unset = entries.find((entry) => entry.key === 'theme.light')
    expect(unset?.set).toBe(false)
    expect(unset?.value).toBe('')
    const secret = entries.find((entry) => entry.key === 'images.urls.credentials')
    expect(secret?.redacted).toBe(true)
    expect(secret?.value).toBe('')
  })

  it('按 dotted key 保存后回显新值', async () => {
    await saveOmpConfigEntries([
      { key: 'theme.dark', kind: 'string', value: 'catppuccin-macchiato' },
      { key: 'edit.fuzzyThreshold', kind: 'number', value: '0.8' },
      { key: 'statusLine.leftSegments', kind: 'array', value: '["vim","git"]' },
    ])
    const entries = await listOmpConfigEntries()
    expect(entries.find((entry) => entry.key === 'theme.dark')?.value).toBe('catppuccin-macchiato')
    expect(entries.find((entry) => entry.key === 'edit.fuzzyThreshold')?.value).toBe('0.8')
    expect(entries.find((entry) => entry.key === 'statusLine.leftSegments')?.value).toBe('["vim","git"]')
  })

  it('清空值即删除该键（回退默认值）', async () => {
    await saveOmpConfigEntries([{ key: 'theme.dark', kind: 'string', value: '' }])
    const entries = await listOmpConfigEntries()
    const dark = entries.find((entry) => entry.key === 'theme.dark')
    expect(dark?.set).toBe(false)
    expect(dark?.value).toBe('')
  })
})
