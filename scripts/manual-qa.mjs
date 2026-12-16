#!/usr/bin/env node
/**
 * 真机验收队列：JSON 是唯一状态源，Markdown 只由 render 生成。
 * 本脚本不启动会话、不调用模型，也不自动把任何项目标记为通过。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_PATH = join(ROOT, 'docs', 'manual-qa.json')
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const RESULTS = new Set(['passed', 'failed', 'blocked'])
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const STATUSES = new Set(['pending', 'failed', 'blocked'])

function fail(message) {
  throw new Error(message)
}

export function parseVersion(value) {
  const match = VERSION_PATTERN.exec(String(value ?? '').trim())
  if (!match) return null
  return { core: match.slice(1, 4).map(Number), prerelease: match[4]?.split('.') ?? null }
}

export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) fail(`版本号无效：${!left ? a : b}`)
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1
  }
  if (!left.prerelease && !right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let i = 0; i < length; i += 1) {
    const x = left.prerelease[i]
    const y = right.prerelease[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx > ny ? 1 : -1
    if (nx !== null) return -1
    if (ny !== null) return 1
    return x < y ? -1 : 1
  }
  return 0
}

export function normalizePair(feature, testPoint) {
  return JSON.stringify([
    String(feature ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase(),
    String(testPoint ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase(),
  ])
}

function requiredText(value, name) {
  const text = String(value ?? '').trim()
  if (!text) fail(`${name}不能为空`)
  return text
}

function repeatOption(args, name) {
  const values = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name) {
      const value = args[i + 1]
      if (!value || value.startsWith('--')) fail(`${name}缺少值`)
      values.push(value)
      i += 1
    }
  }
  return values
}

function option(args, name) {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) fail(`${name}缺少值`)
  return value
}

function validateItem(item, location) {
  for (const key of ['id', 'feature', 'testPoint', 'recordedAt', 'version']) {
    if (typeof item[key] !== 'string' || !item[key].trim()) fail(`${location}缺少 ${key}`)
  }
  if (!/^QA-\d{3,}$/.test(item.id)) fail(`${location}编号非法：${item.id}`)
  if (!parseVersion(item.version)) fail(`${location}版本非法：${item.version}`)
  if (!Number.isFinite(Date.parse(item.recordedAt))) fail(`${location}记录时间非法：${item.recordedAt}`)
  if (!ISO_TIMESTAMP.test(item.recordedAt)) fail(`${location}记录时间必须为带时区的 ISO 8601：${item.recordedAt}`)
  if (!Array.isArray(item.preconditions) || !item.preconditions.length || item.preconditions.some((v) => typeof v !== 'string' || !v.trim())) {
    fail(`${location}缺少前置条件`)
  }
  if (!Array.isArray(item.steps) || !item.steps.length || item.steps.some((v) => typeof v !== 'string' || !v.trim())) {
    fail(`${location}缺少操作步骤`)
  }
  requiredText(item.expected, `${location}预期结果`)
  if (typeof item.regression !== 'boolean') fail(`${location}缺少 regression 布尔值`)
  if (!Array.isArray(item.sources) || item.sources.some((v) => typeof v !== 'string')) fail(`${location}来源记录非法`)
  if (!Array.isArray(item.history)) fail(`${location}缺少验证历史`)
  if (item.history.some((entry) => !RESULTS.has(entry.result) || !entry.testedAt || !parseVersion(entry.testedVersion) || typeof entry.evidence !== 'string' || !entry.evidence.trim())) {
    fail(`${location}验证历史不完整`)
  }
  if (item.history.some((entry) => !ISO_TIMESTAMP.test(entry.testedAt) || !Number.isFinite(Date.parse(entry.testedAt)))) {
    fail(`${location}验证历史时间必须为带时区的 ISO 8601`)
  }
  if (item.status !== 'passed' && !STATUSES.has(item.status)) fail(`${location}状态非法：${item.status}`)
  if (item.status === 'passed' && (!item.history.length || item.history.at(-1).result !== 'passed')) fail(`${location}通过状态缺少通过记录`)
}

export function validateData(data) {
  if (data?.schemaVersion !== 1 || !Array.isArray(data.pending) || !Array.isArray(data.archived)) fail('清单 schema 非法')
  const ids = new Set()
  const pairs = new Set()
  for (const [list, label] of [[data.pending, '待测'], [data.archived, '归档']]) {
    for (const item of list) {
      validateItem(item, `${label} ${item.id ?? '?'}`)
      if (ids.has(item.id)) fail(`编号重复：${item.id}`)
      ids.add(item.id)
      const pair = normalizePair(item.feature, item.testPoint)
      if (pairs.has(pair)) fail(`功能与测试点重复：${item.id}`)
      pairs.add(pair)
      if ((list === data.archived) !== (item.status === 'passed')) fail(`${item.id}所在分区与状态不一致`)
    }
  }
  return data
}

export async function loadData(path = DATA_PATH) {
  return validateData(JSON.parse(await readFile(path, 'utf8')))
}

async function atomicWrite(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, text, 'utf8')
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

async function saveData(data, path = DATA_PATH) {
  validateData(data)
  await atomicWrite(path, `${JSON.stringify(data, null, 2)}\n`)
}

async function projectVersion(root = ROOT) {
  const cargo = await readFile(join(root, 'src-tauri', 'Cargo.toml'), 'utf8')
  const section = cargo.match(/\[package\]([\s\S]*?)(?=\n\[|$)/)?.[1] ?? ''
  const version = section.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1]
  if (!parseVersion(version)) fail('无法读取 src-tauri/Cargo.toml 项目版本')
  return version
}

function defaultRuntimePath() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return join(process.env.APPDATA, 'com.argustang.ompdesktop', 'runtimes', 'com.argustang.ompdesktop.json')
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, 'com.argustang.ompdesktop', 'runtimes', 'com.argustang.ompdesktop.json')
  }
  return join(homedir(), '.omp-desktop', 'runtimes', 'com.argustang.ompdesktop.json')
}

export async function readRuntime(path = process.env.OMP_DESKTOP_RUNTIME_FILE || defaultRuntimePath()) {
  let runtime
  try {
    runtime = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (runtime.schemaVersion !== 1 || !parseVersion(runtime.version) || !parseVersion(runtime.cargoVersion) || !Number.isInteger(runtime.pid) || runtime.pid <= 0) fail('运行时版本文件内容非法')
  try {
    process.kill(runtime.pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return null
    if (error.code === 'EPERM') return { ...runtime, path }
    throw error
  }
  return { ...runtime, path }
}

export function canTestVersion(recordedVersion, testedVersion) {
  const recorded = parseVersion(recordedVersion)
  const tested = parseVersion(testedVersion)
  const isTestBuild = tested.prerelease?.length === 1 && tested.prerelease[0] === 'test'
  if (!recorded.prerelease && isTestBuild && recorded.core.every((part, index) => part === tested.core[index])) return true
  return compareVersions(recordedVersion, testedVersion) < 0
}

function eligibility(item, currentVersion) {
  if (!currentVersion) return { eligible: false, reason: '未找到实际运行版本；请在 ompDesktop 会话中执行，或显式传入 --runtime' }
  if (!canTestVersion(item.version, currentVersion)) {
    return { eligible: false, reason: `登记版本 ${item.version} 必须严格小于当前版本 ${currentVersion}；仅 X.Y.Z-test 包允许同核心版本 ${parseVersion(currentVersion).core.join('.')} 登记项` }
  }
  return { eligible: true, reason: '' }
}

export async function listCommand({ root = ROOT, runtimePath, json = false } = {}) {
  const [data, sourceVersion] = await Promise.all([loadData(join(root, 'docs', 'manual-qa.json')), projectVersion(root)])
  const runtime = await readRuntime(runtimePath)
  const currentVersion = runtime?.version ?? null
  const versionMismatch = Boolean(runtime && compareVersions(runtime.cargoVersion, sourceVersion) !== 0)
  if (versionMismatch) fail(`实际运行版本 ${runtime.version}（Cargo ${runtime.cargoVersion}）与源码版本 ${sourceVersion} 不一致，拒绝测试`)
  const pending = data.pending.map((item) => {
    const last = item.history.at(-1)
    const check = eligibility(item, currentVersion)
    const needsRetest = item.regression && Boolean(last?.testedVersion) && compareVersions(last.testedVersion, currentVersion ?? sourceVersion) < 0
    return { ...item, eligible: check.eligible, ineligibleReason: check.reason, needsRetest }
  })
  const archived = data.archived.map((item) => {
    const last = item.history.at(-1)
    return {
      ...item,
      needsRetest: item.regression && Boolean(last?.testedVersion) && compareVersions(last.testedVersion, currentVersion ?? sourceVersion) < 0,
    }
  })
  const result = {
    schemaVersion: 1,
    sourceVersion,
    currentVersion,
    runtimePath: runtime?.path ?? null,
    versionMismatch,
    productName: runtime?.productName ?? null,
    identifier: runtime?.identifier ?? null,
    buildId: runtime?.buildId ?? null,
    eligibleCount: pending.filter((item) => item.eligible).length,
    ineligibleCount: pending.filter((item) => !item.eligible).length,
    pending,
    archived,
    retestCandidates: archived.filter((item) => item.needsRetest),
  }
  if (json) return result
  const lines = [`项目版本：${sourceVersion}`, `实际运行版本：${currentVersion ?? '未知'}`, `可测：${result.eligibleCount} 项；不可测：${result.ineligibleCount} 项；核心回归复测：${result.retestCandidates.length} 项；已归档：${data.archived.length} 项`]
  for (const item of pending) {
    lines.push(`\n${item.id} [${item.eligible ? '可测' : '不可测'}] ${item.feature} — ${item.testPoint}`)
    lines.push(`  登记：${item.recordedAt} / ${item.version}；状态：${item.status}${item.needsRetest ? '；核心回归待复测' : ''}`)
    if (!item.eligible) lines.push(`  原因：${item.ineligibleReason}`)
  }
  for (const item of result.retestCandidates) {
    lines.push(`\n${item.id} [核心回归复测] ${item.feature} — ${item.testPoint}`)
    lines.push(`  上次验证：${item.history.at(-1)?.testedVersion ?? '未知'}；通过 record 重新激活`)
  }
  return lines.join('\n')
}

function renderMarkdown(data, sourceVersion) {
  const itemText = (item) => [
    `### ${item.id} · ${item.feature}`,
    '',
    `- 待测试点：${item.testPoint}`,
    `- 记录时间：${item.recordedAt}`,
    `- 版本号：${item.version}`,
    `- 状态：${item.status}`,
    `- 核心回归：${item.regression ? '是' : '否'}`,
    `- 来源：${item.sources.join('；') || '未记录'}`,
    '',
    '**前置条件**', ...item.preconditions.map((v) => `- ${v}`), '',
    '**操作步骤**', ...item.steps.map((v, i) => `${i + 1}. ${v}`), '',
    `**预期结果**：${item.expected}`, '',
    '**验证历史**',
    ...(item.history.length ? item.history.map((h) => `- ${h.testedAt} / ${h.testedVersion} / ${h.result}：${h.evidence}${h.ompVersion ? `（omp ${h.ompVersion}）` : ''}${h.environment ? `（${h.environment}）` : ''}`) : ['- 暂无']),
    '',
  ].join('\n')
  return `# 真机测试清单\n\n> 本文件由 \`pnpm test:manual:sync\` 从 \`docs/manual-qa.json\` 生成，请勿手改。\n> 项目版本：${sourceVersion}。正式版只测登记版本严格小于运行版本的项；X.Y.Z-test 包还可测登记版本为 X.Y.Z 的项，更高版本仍不可测。\n\n## 使用方式\n\n- 在提示词管理点击「真机测试」发起；agent 先读取本文件，再运行 \`pnpm test:manual -- --json\`。\n- 通过项移入已归档；失败或阻塞项保留并追加历史。\n- 核心回归项在后续版本需要复测；重复功能与测试点归并，不重复提问。\n- 原始证据默认保存在 ~/.omp/agent/manual-qa/ompdesktop/<编号>/<测试版本>/，仓库只记录结果说明或路径，不记录凭据。
- 运行版本文件由 ompDesktop 启动时写入应用数据目录的 runtimes/，会话通过 OMP_DESKTOP_RUNTIME_FILE 拿到路径。
- 文件不存在或进程已退出时停止测试；不得用源码版本冒充实际运行版本。
- 测试包（如 2.9.0-test）以 Cargo 版本 2.9.0 核对源码，以展示版本 2.9.0-test 筛选与记录，两者不能混用；记录必须保留完整 -test 后缀，登记版本本身带 -test 时不享受同版本放行。\n\n<!-- MANUAL_QA:PENDING:START -->\n## 待测试清单（${data.pending.length}）\n\n${data.pending.length ? data.pending.map(itemText).join('\n') : '暂无待测项。'}\n<!-- MANUAL_QA:PENDING:END -->\n\n<!-- MANUAL_QA:ARCHIVED:START -->\n## 已归档（${data.archived.length}）\n\n${data.archived.length ? data.archived.map(itemText).join('\n') : '暂无归档项。'}\n<!-- MANUAL_QA:ARCHIVED:END -->\n`
}

export async function renderCommand(root) {
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  const version = await projectVersion(root)
  await atomicWrite(join(root, 'docs', '15-manual-qa.md'), renderMarkdown(data, version))
  return `已生成 docs/15-manual-qa.md（待测 ${data.pending.length}，归档 ${data.archived.length}）`
}

export async function addCommand(args, root) {
  const feature = requiredText(option(args, '--feature'), '功能')
  const testPoint = requiredText(option(args, '--test-point'), '待测试点')
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  const duplicate = [...data.pending, ...data.archived].find((item) => normalizePair(item.feature, item.testPoint) === normalizePair(feature, testPoint))
  if (duplicate) fail(`重复验收项已归并到 ${duplicate.id}，未新增`)
  const id = `QA-${String(Math.max(0, ...[...data.pending, ...data.archived].map((item) => Number(item.id.slice(3)))) + 1).padStart(3, '0')}`
  const item = {
    id,
    feature,
    testPoint,
    recordedAt: new Date().toISOString(),
    version: option(args, '--version') ?? await projectVersion(root),
    regression: args.includes('--regression'),
    preconditions: repeatOption(args, '--precondition'),
    steps: repeatOption(args, '--step'),
    expected: requiredText(option(args, '--expected'), '预期结果'),
    status: 'pending',
    sources: repeatOption(args, '--source'),
    history: [],
  }
  validateItem(item, id)
  data.pending.push(item)
  await saveData(data, join(root, 'docs', 'manual-qa.json'))
  return `已登记 ${id}；运行 pnpm test:manual:sync 更新视图`
}

export async function recordCommand(args, root) {
  const id = requiredText(option(args, '--id'), '编号')
  const testedVersion = requiredText(option(args, '--version'), '实际测试版本')
  const result = requiredText(option(args, '--result'), '结果')
  const evidence = requiredText(option(args, '--evidence'), '证据')
  if (!RESULTS.has(result)) fail('结果只能是 passed / failed / blocked')
  const runtime = await readRuntime(option(args, '--runtime'))
  const sourceVersion = await projectVersion(root)
  if (!runtime) fail('记录结果必须读取实际运行版本；请在 ompDesktop 会话中执行或传 --runtime')
  if (compareVersions(runtime.cargoVersion, sourceVersion) !== 0) {
    fail(`运行版本 ${runtime.version} 的 Cargo 版本 ${runtime.cargoVersion} 与源码 ${sourceVersion} 不一致`)
  }
  if (testedVersion !== runtime.version) {
    fail(`记录版本 ${testedVersion} 必须与运行版本 ${runtime.version} 完全一致，不能省略 -test 后缀`)
  }
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  let index = data.pending.findIndex((item) => item.id === id)
  if (index < 0) {
    const archived = data.archived.find((item) => item.id === id)
    const last = archived?.history.at(-1)
    if (!archived?.regression || !last?.testedVersion || compareVersions(last.testedVersion, testedVersion) >= 0) {
      fail(`待测清单中不存在可复测的 ${id}`)
    }
    data.archived = data.archived.filter((item) => item.id !== id)
    data.pending.push(archived)
    index = data.pending.length - 1
  }
  const item = data.pending[index]
  if (!canTestVersion(item.version, testedVersion)) fail(`${id} 登记版本 ${item.version} 不可测：须严格小于 ${testedVersion}，或仅由同核心版本的 X.Y.Z-test 包验收`)
  const entry = {
    testedAt: new Date().toISOString(),
    testedVersion,
    result,
    evidence,
    ompVersion: option(args, '--omp-version') ?? '',
    environment: option(args, '--environment') ?? '',
  }
  item.history.push(entry)
  item.status = result
  if (result === 'passed') {
    data.pending.splice(index, 1)
    data.archived.push(item)
  }
  await saveData(data, join(root, 'docs', 'manual-qa.json'))
  return `已记录 ${id}：${result}${result === 'passed' ? '（已归档）' : '（继续保留待测）'}；运行 pnpm test:manual:sync 更新视图`
}

/** pnpm 会把 `pnpm run x -- args` 的分隔符 `--` 原样透传；首个参数是选项或为空时默认 list。 */
export function parseCliArgs(args) {
  const rest = args.slice()
  while (rest[0] === '--') rest.shift()
  if (!rest.length || rest[0].startsWith('-')) return { command: 'list', rest }
  return { command: rest[0], rest: rest.slice(1) }
}

async function main(args) {
  const { command, rest } = parseCliArgs(args)
  const root = resolve(option(rest, '--root') ?? ROOT)
  if (command === 'list') {
    const output = await listCommand({ root, runtimePath: option(rest, '--runtime'), json: rest.includes('--json') })
    console.log(rest.includes('--json') ? JSON.stringify(output, null, 2) : output)
    return
  }
  const messages = {
    render: () => renderCommand(root),
    add: () => addCommand(rest, root),
    record: () => recordCommand(rest, root),
  }
  if (!messages[command]) fail('用法：node scripts/manual-qa.mjs [list [--json] [--runtime 文件] | render | add ... | record ...]')
  console.log(await messages[command]())
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[manual-qa] ${error.message}`)
    process.exitCode = 1
  })
}
