import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const scriptUrl = new URL('./version-sync.mjs', import.meta.url)

async function loadVersionTools() {
  const source = await readFile(scriptUrl, 'utf8')
  for (const name of ['readVersionState', 'findVersionMismatches', 'syncVersionState']) {
    assert.match(
      source,
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`),
      `version-sync.mjs must export ${name}`,
    )
  }
  return import(scriptUrl.href)
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function createFixture({ cargo = '2.3.4', pkg = '2.3.4', tauri = '2.3.4' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-version-sync-'))
  await mkdir(join(root, 'src-tauri'), { recursive: true })
  await writeFile(
    join(root, 'src-tauri', 'Cargo.toml'),
    `[package]\nname = "ompdesktop"\nversion = "${cargo}"\n\n[dependencies]\nversioned-example = "9.9.9"\n`,
    'utf8',
  )
  await writeJson(join(root, 'package.json'), { name: 'ompdesktop', version: pkg })
  await writeJson(join(root, 'src-tauri', 'tauri.conf.json'), { version: tauri })
  return root
}

test('reads Cargo package version instead of a later dependency version', async () => {
  const { readVersionState } = await loadVersionTools()
  const root = await createFixture()

  try {
    const state = await readVersionState(root)
    assert.equal(state.cargo, '2.3.4')
    assert.equal(state.packageJson, '2.3.4')
    assert.equal(state.tauriConfig, '2.3.4')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version check reports every mismatch and leaves all files byte-for-byte unchanged', async () => {
  const { findVersionMismatches, readVersionState } = await loadVersionTools()
  const root = await createFixture({ pkg: '2.3.3', tauri: '2.3.2' })
  const packagePath = join(root, 'package.json')
  const tauriPath = join(root, 'src-tauri', 'tauri.conf.json')
  const before = {
    packageJson: await readFile(packagePath, 'utf8'),
    tauriConfig: await readFile(tauriPath, 'utf8'),
  }

  try {
    const state = await readVersionState(root)
    assert.deepEqual(findVersionMismatches(state), [
      { source: 'package.json', expected: '2.3.4', actual: '2.3.3' },
      { source: 'src-tauri/tauri.conf.json', expected: '2.3.4', actual: '2.3.2' },
    ])
    assert.equal(await readFile(packagePath, 'utf8'), before.packageJson)
    assert.equal(await readFile(tauriPath, 'utf8'), before.tauriConfig)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version check CLI exits non-zero on mismatch without writing', async () => {
  const root = await createFixture({ pkg: '2.3.3', tauri: '2.3.2' })
  const scriptDirectory = join(root, 'scripts')
  const packagePath = join(root, 'package.json')
  const tauriPath = join(root, 'src-tauri', 'tauri.conf.json')
  const before = {
    packageJson: await readFile(packagePath, 'utf8'),
    tauriConfig: await readFile(tauriPath, 'utf8'),
  }

  try {
    await mkdir(scriptDirectory)
    await copyFile(fileURLToPath(scriptUrl), join(scriptDirectory, 'version-sync.mjs'))
    const result = spawnSync(process.execPath, [join(scriptDirectory, 'version-sync.mjs'), '--check'], {
      cwd: root,
      encoding: 'utf8',
    })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /版本号不一致/)
    assert.equal(await readFile(packagePath, 'utf8'), before.packageJson)
    assert.equal(await readFile(tauriPath, 'utf8'), before.tauriConfig)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version sync writes only the two propagated manifests', async () => {
  const { readVersionState, syncVersionState } = await loadVersionTools()
  const root = await createFixture({ pkg: '2.3.3', tauri: '2.3.3' })
  const cargoPath = join(root, 'src-tauri', 'Cargo.toml')
  const beforeCargo = await readFile(cargoPath, 'utf8')

  try {
    const changed = await syncVersionState(root)
    assert.deepEqual(changed, ['package.json', 'src-tauri/tauri.conf.json'])

    const state = await readVersionState(root)
    assert.deepEqual(
      [state.cargo, state.packageJson, state.tauriConfig],
      ['2.3.4', '2.3.4', '2.3.4'],
    )
    assert.equal(await readFile(cargoPath, 'utf8'), beforeCargo)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version sync is idempotent', async () => {
  const { syncVersionState } = await loadVersionTools()
  const root = await createFixture()

  try {
    assert.deepEqual(await syncVersionState(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('test config sync writes Cargo version + -test and logs the previous value', async () => {
  const root = await createFixture({ cargo: '2.10.0' })
  const testConfPath = join(root, 'src-tauri', 'tauri.test.conf.json')
  await writeJson(testConfPath, { version: '0.0.0-test' })
  const logs = []
  const originalLog = console.log
  console.log = (...args) => logs.push(args.join(' '))

  try {
    const { syncTestVersion } = await import(new URL('./sync-test-version.mjs', import.meta.url).href)
    const result = await syncTestVersion(root)
    assert.deepEqual(result, { changed: true, previous: '0.0.0-test', version: '2.10.0-test' })
    assert.match(logs.join('\n'), /0\.0\.0-test -> 2\.10\.0-test/)
    const conf = JSON.parse(await readFile(testConfPath, 'utf8'))
    assert.equal(conf.version, '2.10.0-test')

    assert.equal((await syncTestVersion(root)).changed, false)
  } finally {
    console.log = originalLog
    await rm(root, { recursive: true, force: true })
  }
})
