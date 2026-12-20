import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildTest, parseArgs, resolveTestConfig } from './build-test.mjs'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-build-test-'))
  await mkdir(join(root, 'src-tauri'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '2.15.3' }))
  await writeFile(join(root, 'src-tauri/Cargo.toml'), '[package]\nversion = "2.15.3"\n')
  await writeFile(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version: '2.15.3' }))
  await writeFile(
    join(root, 'src-tauri/tauri.test.conf.json'),
    JSON.stringify({ productName: 'OMP Desktop Test', version: '2.11.1-test' }),
  )
  return root
}

test('解析 --config，其余参数明确拒绝', () => {
  assert.deepEqual(parseArgs([]), { configPath: undefined })
  assert.deepEqual(parseArgs(['--config', 'F:/tmp/version.json']), { configPath: 'F:/tmp/version.json' })
  assert.throws(() => parseArgs(['--config']), /缺少路径/)
  assert.throws(() => parseArgs(['--other']), /不支持的参数/)
})

test('合并测试配置与版本覆盖，不改写磁盘配置', async () => {
  const root = await fixture()
  const override = join(root, 'override.json')
  try {
    await writeFile(override, JSON.stringify({ version: '2.15.3-test' }))
    const config = await resolveTestConfig({ root, configPath: override })
    assert.equal(config.version, '2.15.3-test')
    assert.equal(config.productName, 'OMP Desktop Test')
    assert.equal(JSON.parse(await readFile(join(root, 'src-tauri/tauri.test.conf.json'), 'utf8')).version, '2.11.1-test')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('未传覆盖时使用 Cargo 当前版本 + -test', async () => {
  const root = await fixture()
  try {
    const config = await resolveTestConfig({ root })
    assert.equal(config.version, '2.15.3-test')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('构建只接收合并配置，上传命令不继承 --config', async () => {
  const root = await fixture()
  const calls = []
  try {
    const version = await buildTest({
      root,
      args: ['--config', 'F:/tmp/version.json'],
      read: async (path) => path.endsWith('version.json')
        ? JSON.stringify({ version: '2.15.3-test' })
        : await readFile(path, 'utf8'),
      run: (_command, args) => {
        calls.push(args)
        return { status: 0 }
      },
    })
    assert.equal(version, '2.15.3-test')
    assert.equal(calls.length, 2)
    assert.equal(calls[0][0], 'exec')
    assert.equal(calls[0][1], 'tauri')
    assert.equal(calls[0][2], 'build')
    assert.equal(calls[0][5], '--config')
    assert.equal(calls[0][6].includes('ompdesktop-test-build-'), true)
    assert.deepEqual(calls[1], [join(root, 'scripts/upload-sourcemaps.mjs')])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('构建失败不执行上传', async () => {
  const root = await fixture()
  const calls = []
  try {
    await assert.rejects(
      buildTest({
        root,
        args: [],
        run: (_command, args) => {
          calls.push(args)
          return { status: 1 }
        },
      }),
      /测试包构建失败/,
    )
    assert.equal(calls.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
