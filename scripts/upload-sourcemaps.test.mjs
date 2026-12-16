import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  collectSourcemapFiles,
  persistentEnvVar,
  readFrontendBuildId,
  uploadSourcemaps,
  validateBuildId,
} from './upload-sourcemaps.mjs'

async function fixture(buildId = '2.12.0-1797400000') {
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-sourcemap-upload-'))
  for (const dir of ['dist', 'dist-mobile']) {
    mkdirSync(join(root, dir), { recursive: true })
    await writeFile(join(root, dir, 'version.json'), JSON.stringify({ buildId }))
  }
  for (const target of ['desktop', 'mobile']) {
    const assets = join(root, '.sourcemaps', buildId, target, 'assets')
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, `app-${target}.js.map`), JSON.stringify({ version: 3, sources: [], mappings: '' }))
  }
  return root
}

function withEnv(url, token, fn) {
  const previous = { url: process.env.OMNIDO_SOURCEMAP_URL, token: process.env.OMNIDO_SOURCEMAP_TOKEN }
  if (url === undefined) delete process.env.OMNIDO_SOURCEMAP_URL
  else process.env.OMNIDO_SOURCEMAP_URL = url
  if (token === undefined) delete process.env.OMNIDO_SOURCEMAP_TOKEN
  else process.env.OMNIDO_SOURCEMAP_TOKEN = token
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (previous.url === undefined) delete process.env.OMNIDO_SOURCEMAP_URL
      else process.env.OMNIDO_SOURCEMAP_URL = previous.url
      if (previous.token === undefined) delete process.env.OMNIDO_SOURCEMAP_TOKEN
      else process.env.OMNIDO_SOURCEMAP_TOKEN = previous.token
    })
}

test('读取双端 buildId，不一致时拒绝', async () => {
  const root = await fixture('2.12.0-123')
  try {
    assert.equal(readFrontendBuildId(root), '2.12.0-123')
    await writeFile(join(root, 'dist-mobile', 'version.json'), JSON.stringify({ buildId: '2.12.0-999' }))
    assert.throws(() => readFrontendBuildId(root), /buildId 不一致/)
    assert.throws(() => validateBuildId('../evil'), /非法 buildId/)
    assert.throws(() => validateBuildId('a/b'), /非法 buildId/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('上传双端 SourceMap 到私有归档端点，包含 token/buildId/target/asset/map', async () => {
  const root = await fixture('2.12.0-test-123')
  try {
    const required = collectSourcemapFiles({ root, buildId: '2.12.0-test-123' })
    assert.equal(required.length, 2)
    const sent = []
    await withEnv('https://example.invalid/collect/sourcemaps', 'secret-token', async () => {
      const result = await uploadSourcemaps({
        root,
        includeMobile: true,
        fetchImpl: async (url, init) => {
          sent.push({ url, body: JSON.parse(init.body) })
          return { ok: true, status: 200, text: async () => JSON.stringify({ success: true }) }
        },
      })
      assert.deepEqual({ buildId: result.buildId, uploaded: result.uploaded }, { buildId: '2.12.0-test-123', uploaded: 2 })
    })
    assert.equal(sent.length, 2, '每个 target 一批')
    assert.ok(sent.every((item) => item.url === 'https://example.invalid/collect/sourcemaps'))
    assert.ok(sent.every((item) => item.body.token === 'secret-token' && item.body.buildId === '2.12.0-test-123'))
    assert.deepEqual(
      sent.map((item) => `${item.body.target}/${item.body.files.map((file) => file.asset).join(',')}`).sort(),
      ['desktop/app-desktop.js.map', 'mobile/app-mobile.js.map'],
    )
    assert.ok(sent.every((item) => item.body.files.every((file) => typeof file.map === 'string' && file.map.includes('"version":3'))))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Windows 用户级环境变量回退', () => {
  delete process.env.OMNIDO_TEST_PERSISTED_TOKEN
  const fakeRun = (command, args) => {
    assert.equal(command, 'reg')
    assert.deepEqual(args, ['query', 'HKCU\\Environment', '/v', 'OMNIDO_TEST_PERSISTED_TOKEN'])
    return { status: 0, stdout: '\r\nHKEY_CURRENT_USER\\Environment\r\n    OMNIDO_TEST_PERSISTED_TOKEN    REG_SZ    abc123\r\n' }
  }
  assert.equal(persistentEnvVar('OMNIDO_TEST_PERSISTED_TOKEN', { platform: 'win32', run: fakeRun }), 'abc123')
  assert.equal(persistentEnvVar('OMNIDO_TEST_PERSISTED_TOKEN', { platform: 'linux', run: fakeRun }), undefined)
  assert.equal(
    persistentEnvVar('OMNIDO_TEST_PERSISTED_TOKEN', { platform: 'win32', run: () => ({ status: 1, stdout: '' }) }),
    undefined,
  )
})

test('缺配置或服务端拒绝时上传失败（发布闸门）', async () => {
  const root = await fixture()
  const envOnly = (name) => process.env[name]?.trim()
  try {
    await withEnv(undefined, 't', async () => {
      await assert.rejects(
        () => uploadSourcemaps({ root, fetchImpl: async () => { throw new Error('不应发请求') }, envReader: envOnly }),
        /OMNIDO_SOURCEMAP_URL/,
      )
    })
    await withEnv('https://example.invalid/collect/sourcemaps', undefined, async () => {
      await assert.rejects(
        () => uploadSourcemaps({ root, fetchImpl: async () => { throw new Error('不应发请求') }, envReader: envOnly }),
        /OMNIDO_SOURCEMAP_TOKEN/,
      )
    })
    await withEnv('https://example.invalid/collect/sourcemaps', 't', async () => {
      await assert.rejects(
        () =>
          uploadSourcemaps({
            root,
            fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ success: false, message: 'token 错误' }) }),
          }),
        /token 错误/,
      )
    })
    await rm(join(root, '.sourcemaps', readFrontendBuildId(root), 'mobile'), { recursive: true, force: true })
    await withEnv('https://example.invalid/collect/sourcemaps', 't', async () => {
      await assert.rejects(() => uploadSourcemaps({ root, fetchImpl: async () => { throw new Error('不应发请求') } }), /缺少.*mobile/)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
