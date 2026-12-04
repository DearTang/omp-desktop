import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildWeb } from './build-web.mjs'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-build-web-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '2.2.1' }))
  return root
}

test('两端构建共享显式 BUILD_ID，并先桌面后移动端', async () => {
  const root = await fixture()
  const calls = []
  try {
    const id = buildWeb({
      root,
      env: { BUILD_ID: ' release-sha ' },
      exec: (command, args, options) => {
        calls.push({ command, args, buildId: options.env.BUILD_ID })
        return { status: 0 }
      },
    })
    assert.equal(id, 'release-sha')
    assert.deepEqual(calls.map((call) => call.args), [
      ['exec', 'vite', 'build'],
      ['exec', 'vite', 'build', '--config', 'vite.mobile.config.ts'],
    ])
    assert.ok(calls.every((call) => call.buildId === 'release-sha'))
    assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version, '2.2.1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('移动端构建失败时立即停止，不返回成功构建号', async () => {
  const root = await fixture()
  try {
    assert.throws(
      () => buildWeb({
        root,
        env: {},
        exec: (_command, args) => ({ status: args.includes('vite.mobile.config.ts') ? 1 : 0 }),
      }),
      /vite.mobile.config.ts.*退出码 1/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
