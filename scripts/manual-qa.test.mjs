import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  addCommand,
  canTestVersion,
  compareVersions,
  listCommand,
  loadData,
  normalizePair,
  parseCliArgs,
  recordCommand,
  renderCommand,
  validateData,
} from './manual-qa.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'manual-qa-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'docs'))
  await mkdir(join(root, 'src-tauri'))
  await writeFile(join(root, 'src-tauri', 'Cargo.toml'), '[package]\nname = "fixture"\nversion = "1.1.0"\n')
  const item = {
    id: 'QA-001',
    feature: '跨项目会话',
    testPoint: '模型继承',
    recordedAt: '2026-12-14T08:30:20.640Z',
    version: '1.0.0',
    regression: true,
    preconditions: ['两个项目'],
    steps: ['启动目标会话'],
    expected: '模型一致',
    status: 'pending',
    sources: ['fixture'],
    history: [],
  }
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify({ schemaVersion: 1, pending: [item], archived: [] }))
  const runtimePath = join(root, 'runtime.json')
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.1.0', cargoVersion: '1.1.0', pid: process.pid }))
  return { root, runtimePath, item }
}

const recordArgs = (root, runtimePath, result = 'passed', version = '1.1.0') => [
  'record', '--root', root, '--runtime', runtimePath, '--id', 'QA-001', '--version', version,
  '--result', result, '--evidence', 'get_state 实测值一致', '--omp-version', '19.6.0', '--environment', 'Windows 测试包',
]

test('语义化版本比较支持预发布与测试包', () => {
  assert.equal(compareVersions('v1.10.0', '1.9.9'), 1)
  assert.equal(compareVersions('1.1.0-test', '1.1.0'), -1)
  assert.equal(compareVersions('1.1.0', '1.1.0+build'), 0)
  assert.equal(compareVersions('1.1.0-beta.2', '1.1.0-beta.10'), -1)
  assert.throws(() => compareVersions('latest', '1.1.0'), /版本号无效/)
})

test('可测版本规则接受更早登记版本与 test 包同核心版本', () => {
  assert.equal(canTestVersion('1.0.0', '1.1.0'), true)
  assert.equal(canTestVersion('1.1.0', '1.1.0'), false)
  assert.equal(canTestVersion('1.1.0', '1.1.0-test'), true)
  assert.equal(canTestVersion('1.1.1', '1.1.0-test'), false)
  assert.equal(canTestVersion('1.1.0-test', '1.1.0-test'), false)
  assert.equal(canTestVersion('1.1.0', '1.1.0-beta'), false)
  assert.equal(canTestVersion('1.1.0', '1.1.0-test.1'), false)
})
test('重复功能与测试点归并，新增拒绝重复编号与重复内容', async (t) => {
  const { root, item } = await fixture(t)
  const args = [
    '--root', root, '--feature', ' 跨项目  会话 ', '--test-point', '模型继承',
    '--precondition', '两个项目', '--step', '启动', '--expected', '一致',
  ]
  await assert.rejects(addCommand(args, root), /已归并到 QA-001/)
  assert.equal((await loadData(join(root, 'docs', 'manual-qa.json'))).pending.length, 1)
  const duplicateId = { ...(await loadData(join(root, 'docs', 'manual-qa.json'))).pending[0], id: 'QA-002' }
  assert.throws(() => validateData({ schemaVersion: 1, pending: [duplicateId, item], archived: [] }), /重复/)
})

test('清单校验拒绝缺字段、非法时间与无证据历史', async (t) => {
  const { root, item } = await fixture(t)
  const { version: _version, ...missing } = item
  assert.throws(() => validateData({ schemaVersion: 1, pending: [missing], archived: [] }), /缺少 version/)
  assert.throws(() => validateData({ schemaVersion: 1, pending: [{ ...item, recordedAt: '2026-12-14' }], archived: [] }), /ISO 8601/)
  assert.throws(() => validateData({
    schemaVersion: 1,
    pending: [{ ...item, status: 'passed', history: [{ result: 'passed', testedAt: item.recordedAt, testedVersion: '1.1.0', evidence: ' ' }] }],
    archived: [],
  }), /验证历史不完整/)
  assert.throws(() => validateData({
    schemaVersion: 1,
    pending: [{ ...item, status: 'passed', history: [{ result: 'passed', testedAt: '2026-12-14', testedVersion: '1.1.0', evidence: '实测一致' }] }],
    archived: [],
  }), /ISO 8601/)
})

test('测试包版本规则：同核心版本放行，更高版本与带后缀登记项拒绝', async (t) => {
  const { root, runtimePath, item } = await fixture(t)
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.1.0-test', cargoVersion: '1.1.0', pid: process.pid }))
  const result = await listCommand({ root, runtimePath, json: true })
  assert.equal(result.eligibleCount, 1)
  assert.equal(result.currentVersion, '1.1.0-test')
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  data.pending[0].version = '1.1.0'
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  const same = await listCommand({ root, runtimePath, json: true })
  assert.equal(same.eligibleCount, 1)
  data.pending[0].version = '1.1.1'
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  const newer = await listCommand({ root, runtimePath, json: true })
  assert.equal(newer.eligibleCount, 0)
  assert.match(newer.pending[0].ineligibleReason, /严格小于/)
  await assert.rejects(recordCommand(recordArgs(root, runtimePath, 'passed', '1.1.0-test'), root), /不可测/)
  data.pending[0].version = '1.1.0-test'
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  assert.equal((await listCommand({ root, runtimePath, json: true })).eligibleCount, 0)
  await assert.rejects(recordCommand(recordArgs(root, runtimePath, 'passed', '1.1.0-test'), root), /不可测/)
  data.pending[0].version = '1.1.0'
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.1.0', cargoVersion: '1.1.0', pid: process.pid }))
  assert.equal((await listCommand({ root, runtimePath, json: true })).eligibleCount, 0)
  await assert.rejects(recordCommand(recordArgs(root, runtimePath), root), /不可测/)
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '2.0.0', cargoVersion: '2.0.0', pid: process.pid }))
  await assert.rejects(listCommand({ root, runtimePath, json: true }), /不一致/)
})

test('测试包可记录同核心版本登记项并保留完整测试后缀', async (t) => {
  const { root, runtimePath } = await fixture(t)
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.1.0-test', cargoVersion: '1.1.0', pid: process.pid }))
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  data.pending[0].version = '1.1.0'
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  await recordCommand(recordArgs(root, runtimePath, 'passed', '1.1.0-test'), root)
  const saved = await loadData(join(root, 'docs', 'manual-qa.json'))
  assert.equal(saved.pending.length, 0)
  assert.equal(saved.archived[0].history[0].testedVersion, '1.1.0-test')
})

test('测试包用展示版本筛选与记录，省略 -test 后缀被拒绝', async (t) => {
  const { root, runtimePath } = await fixture(t)
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.1.0-test', cargoVersion: '1.1.0', pid: process.pid }))
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  data.pending[0].version = '1.1.0'
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  assert.equal((await listCommand({ root, runtimePath, json: true })).eligibleCount, 1)
  await assert.rejects(recordCommand(recordArgs(root, runtimePath, 'passed', '1.1.0'), root), /完全一致/)
  await recordCommand(recordArgs(root, runtimePath, 'passed', '1.1.0-test'), root)
  assert.equal((await loadData(join(root, 'docs', 'manual-qa.json'))).archived[0].history[0].testedVersion, '1.1.0-test')
})

test('运行版本进程已退出时拒绝列表与记录', async (t) => {
  const { root, runtimePath } = await fixture(t)
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.1.0', cargoVersion: '1.1.0', pid: 2147483647 }))
  const result = await listCommand({ root, runtimePath, json: true })
  assert.equal(result.currentVersion, null)
  assert.equal(result.eligibleCount, 0)
  await assert.rejects(recordCommand(recordArgs(root, runtimePath), root), /必须读取实际运行版本/)
})

test('通过项归档且历史保留，失败项留在待测，记录强制运行版本一致', async (t) => {
  const { root, runtimePath } = await fixture(t)
  await recordCommand(recordArgs(root, runtimePath), root)
  let data = await loadData(join(root, 'docs', 'manual-qa.json'))
  assert.equal(data.pending.length, 0)
  assert.equal(data.archived.length, 1)
  assert.equal(data.archived[0].history[0].evidence, 'get_state 实测值一致')
  await assert.rejects(recordCommand(recordArgs(root, runtimePath, 'failed', '1.2.0'), root), /完全一致/)

  data.pending.push({ ...data.archived[0], status: 'pending' })
  data.archived = []
  await writeFile(join(root, 'docs', 'manual-qa.json'), JSON.stringify(data))
  await recordCommand(recordArgs(root, runtimePath, 'failed'), root)
  data = await loadData(join(root, 'docs', 'manual-qa.json'))
  assert.equal(data.pending.length, 1)
  assert.equal(data.archived.length, 0)
  assert.equal(data.pending[0].status, 'failed')
})

test('核心回归项可在新版本通过 record 重新激活并归档', async (t) => {
  const { root, runtimePath } = await fixture(t)
  await recordCommand(recordArgs(root, runtimePath), root)
  await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, version: '1.2.0', cargoVersion: '1.2.0', pid: process.pid }))
  await writeFile(join(root, 'src-tauri', 'Cargo.toml'), '[package]\nname = "fixture"\nversion = "1.2.0"\n')
  await assert.rejects(recordCommand(recordArgs(root, runtimePath, 'passed', '1.1.0'), root), /完全一致/)
  assert.equal((await listCommand({ root, runtimePath, json: true })).retestCandidates.length, 1)
  await recordCommand(recordArgs(root, runtimePath, 'passed', '1.2.0'), root)
  const data = await loadData(join(root, 'docs', 'manual-qa.json'))
  assert.equal(data.archived[0].history.length, 2)
  assert.equal(data.pending.length, 0)
})

test('Markdown 由 JSON 生成，包含四个登记字段与归档历史', async (t) => {
  const { root, runtimePath } = await fixture(t)
  await recordCommand(recordArgs(root, runtimePath), root)
  await renderCommand(root)
  const markdown = await readFile(join(root, 'docs', '15-manual-qa.md'), 'utf8')
  assert.match(markdown, /待测试点：模型继承/)
  assert.match(markdown, /记录时间：2026-12-14T08:30:20.640Z/)
  assert.match(markdown, /版本号：1.0.0/)
  assert.match(markdown, /## 已归档（1）/)
  assert.match(markdown, /get_state 实测值一致/)
  assert.match(markdown, /正式版只测登记版本严格小于运行版本的项/)
  assert.match(markdown, /记录必须保留完整 -test 后缀/)
  assert.ok(normalizePair(' A  B ', 'C') === normalizePair('a b', ' c '))
})

test('pnpm 透传的前导 -- 不改变命令路由，纯选项参数默认 list', () => {
  assert.deepEqual(parseCliArgs(['--', 'record', '--id', 'QA-001']), { command: 'record', rest: ['--id', 'QA-001'] })
  assert.deepEqual(parseCliArgs(['--', '--json']), { command: 'list', rest: ['--json'] })
  assert.deepEqual(parseCliArgs(['--runtime', 'r.json']), { command: 'list', rest: ['--runtime', 'r.json'] })
  assert.deepEqual(parseCliArgs([]), { command: 'list', rest: [] })
  assert.deepEqual(parseCliArgs(['--', 'foo']), { command: 'foo', rest: [] })
})
