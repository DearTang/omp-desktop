/**
 * 网页版本管理的单测。
 *
 * 不起 relay 进程：这一块是纯文件操作（暂存 / 原子切换 / 回滚），
 * 起进程只会让测试变慢，而它的风险点——包名对账、zip slip、切换原子性、
 * 旧布局兼容——全都能在模块层直接验。
 *
 * 跑：node --test web-version.test.mjs
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { WebVersionStore } from './web-version.mjs'

let root

/** 造一个「网页产物」目录：version.json + index.html + 一个 asset。 */
function makeSite(dir, version) {
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'version.json'), JSON.stringify({ buildId: `${version}-t`, semver: version }))
  writeFileSync(join(dir, 'index.html'), `<!doctype html><title>${version}</title>`)
  writeFileSync(join(dir, 'assets', 'app.js'), `/* ${version} */`)
}

/** 打成发布脚本同款形态的 tar.gz（条目带 ./ 前缀）。 */
function packSite(dir, outFile) {
  execFileSync('tar', ['-czf', outFile, '-C', dir, '.'])
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'omp-web-version-'))
})

after(() => {
  rmSync(root, { recursive: true, force: true })
})

test('旧布局：没有 current/ 时按 public/ 本身托管，且拒绝版本操作', () => {
  const legacy = join(root, 'legacy')
  makeSite(legacy, '1.0.0')
  const store = new WebVersionStore(legacy)
  assert.equal(store.legacy, true)
  assert.equal(store.current().version, '1.0.0')
  assert.equal(store.staged(), null)
  assert.throws(() => store.activate(), /旧布局/)
  assert.throws(() => store.rollback(), /旧布局/)
})

test('stage：校验包名与 version.json 一致，不一致则拒绝且不留残包', () => {
  const dir = join(root, 'stage-mismatch')
  mkdirSync(join(dir, 'current'), { recursive: true })
  makeSite(join(dir, 'current'), '1.0.0')
  const store = new WebVersionStore(dir)

  // 包名说 2.0.0，包内 version.json 是 1.0.0
  const site = join(root, 'site-1.0.0')
  rmSync(site, { recursive: true, force: true })
  makeSite(site, '1.0.0')
  const bundle = join(root, 'remote-web-2.0.0.tar.gz')
  packSite(site, bundle)

  assert.throws(() => store.stage(bundle), /不一致/)
  // 拒绝后暂存目录必须是空的：留半截会让下一次 activate 上线坏包
  assert.equal(existsSync(join(dir, 'staging', 'version.json')), false)
})

test('stage：包内没有 version.json 一律拒绝', () => {
  const dir = join(root, 'stage-noversion')
  mkdirSync(join(dir, 'current'), { recursive: true })
  makeSite(join(dir, 'current'), '1.0.0')
  const store = new WebVersionStore(dir)

  const bare = join(root, 'bare-site')
  rmSync(bare, { recursive: true, force: true })
  mkdirSync(bare, { recursive: true })
  writeFileSync(join(bare, 'index.html'), '<h1>no version</h1>')
  const bundle = join(root, 'remote-web-3.0.0.tar.gz')
  packSite(bare, bundle)

  assert.throws(() => store.stage(bundle), /version\.json/)
  assert.equal(existsSync(join(dir, 'staging', 'version.json')), false)
})

test('activate：staging 上线，旧版进 previous，可回滚', () => {
  const dir = join(root, 'activate')
  mkdirSync(join(dir, 'current'), { recursive: true })
  makeSite(join(dir, 'current'), '1.0.0')
  const store = new WebVersionStore(dir)

  const site = join(root, 'site-2.0.0')
  rmSync(site, { recursive: true, force: true })
  makeSite(site, '2.0.0')
  const bundle = join(root, 'remote-web-2.0.0.tar.gz')
  packSite(site, bundle)

  const staged = store.stage(bundle)
  assert.equal(staged.version, '2.0.0')

  const activated = store.activate()
  assert.equal(activated.version, '2.0.0')
  assert.equal(store.current().version, '2.0.0')
  assert.equal(store.previous().version, '1.0.0')
  // active.json 落盘：重启后仍知道线上是哪一版
  assert.equal(existsSync(join(dir, 'active.json')), true)
  // 暂存目录已清空，不能连着上线两次同一包
  assert.equal(store.staged(), null)
  assert.throws(() => store.activate(), /没有待上线/)

  const rolled = store.rollback()
  assert.equal(rolled.version, '1.0.0')
  assert.equal(store.current().version, '1.0.0')
  assert.equal(store.previous().version, '2.0.0')
})

test('activate 之后旧版文件仍可读（正在下载旧 chunk 的请求不 404）', () => {
  const dir = join(root, 'atomic')
  mkdirSync(join(dir, 'current'), { recursive: true })
  makeSite(join(dir, 'current'), '1.0.0')
  const store = new WebVersionStore(dir)

  const site = join(root, 'site-atomic-2.0.0')
  rmSync(site, { recursive: true, force: true })
  makeSite(site, '2.0.0')
  const bundle = join(root, 'remote-web-2.0.0.tar.gz')
  packSite(site, bundle)
  store.stage(bundle)
  store.activate()

  // 旧版被移到 previous/ 而不是删掉：index.html 是 no-cache，但 assets/*.js
  // 是 immutable 一年，旧页面刷新时会继续请求旧 hash 的文件
  assert.equal(existsSync(join(dir, 'previous', 'index.html')), true)
  assert.equal(existsSync(join(dir, 'previous', 'assets', 'app.js')), true)
  assert.equal(existsSync(join(dir, 'current', 'assets', 'app.js')), true)
})

test('真实 HTTP：版本切换后旧 hash JS 返回原 JS 与 JS MIME，缺失资源不回退 HTML', async () => {
  const site = join(root, 'http-site')
  mkdirSync(join(site, 'current'), { recursive: true })
  makeSite(join(site, 'current'), '1.0.0')
  rmSync(join(site, 'current', 'assets', 'app.js'))
  writeFileSync(join(site, 'current', 'assets', 'app.11111111.js'), 'window.old = true\n')
  const store = new WebVersionStore(site)

  const nextSite = join(root, 'http-site-2.0.0')
  makeSite(nextSite, '2.0.0')
  writeFileSync(join(nextSite, 'assets', 'app.22222222.js'), 'window.new = true\n')
  const bundle = join(root, 'remote-web-2.0.0.tar.gz')
  packSite(nextSite, bundle)
  store.stage(bundle)
  store.activate()

  const relayUrl = new URL('./relay.mjs', import.meta.url)
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((done) => probe.close(done))
  const instanceId = `web-version-${process.pid}`
  const child = spawn(process.execPath, [fileURLToPath(relayUrl)], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      PUBLIC_DIR: site,
      DEVICES_FILE: join(site, 'devices.json'),
      ENROLL_KEYS_FILE: join(site, 'enroll-keys.json'),
      MODELS_CONFIG_FILE: join(site, 'models-config.json'),
      SESSION_STORE_DIR: join(site, 'session-packs'),
      INSTANCE_ID: instanceId,
      LOG_LEVEL: 'silent',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })

  try {
    const base = `http://127.0.0.1:${port}`
    let ready = false
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const response = await fetch(`${base}/healthz`)
        if (response.ok && (await response.json()).instanceId === instanceId) {
          ready = true
          break
        }
      } catch {
        /* 进程尚未监听 */
      }
      await new Promise((done) => setTimeout(done, 20))
    }
    assert.equal(ready, true, `relay 启动失败：${stderr}`)

    const oldAsset = await fetch(`${base}/assets/app.11111111.js`)
    assert.equal(oldAsset.status, 200)
    assert.equal(oldAsset.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(await oldAsset.text(), 'window.old = true\n')

    const missingAsset = await fetch(`${base}/assets/missing.js`)
    assert.equal(missingAsset.status, 404)

    const newIndex = await fetch(`${base}/r/room-2`)
    assert.equal(newIndex.status, 200)
    assert.equal(newIndex.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(await newIndex.text(), '<!doctype html><title>2.0.0</title>')

    const secretFile = join(root, 'relay-secret.txt')
    writeFileSync(secretFile, '禁止读取')
    const traversal = await fetch(`${base}/%2e%2e%2f${encodeURIComponent(basename(secretFile))}`)
    assert.notEqual(await traversal.text(), '禁止读取')
  } finally {
    child.kill()
    if (child.exitCode === null && child.signalCode === null) await exited
  }
})

test('staging 里的符号链接被拒绝（跨设备链接即逃逸）', () => {
  const dir = join(root, 'symlink')
  mkdirSync(join(dir, 'current'), { recursive: true })
  makeSite(join(dir, 'current'), '1.0.0')
  const store = new WebVersionStore(dir)

  // 直接构造一个 staging 目录（跳过 stage 的 tar 路径），里面放指向外部的软链
  const staging = join(dir, 'staging')
  mkdirSync(staging, { recursive: true })
  const site = join(root, 'site-4.0.0')
  rmSync(site, { recursive: true, force: true })
  makeSite(site, '4.0.0')
  writeFileSync(join(staging, 'version.json'), JSON.stringify({ semver: '4.0.0' }))
  // 指向 staging 外部的链接：同设备（tmpdir 下），逃逸检测按「是否在 staging 内」判
  symlinkSync(join(root, 'outside.txt'), join(staging, 'escape.js'), 'file')

  assert.throws(() => store.assertNoEscape(), /符号链接/)
})
