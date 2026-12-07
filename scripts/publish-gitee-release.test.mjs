import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import test from 'node:test'

const scriptUrl = new URL('./publish-gitee-release.mjs', import.meta.url)

async function loadPublishTools() {
  const source = await readFile(scriptUrl, 'utf8')
  for (const name of [
    'normalizeVersion',
    'assertVersionedInstallerName',
    'assertInstallerSize',
    'validateBuildMetadata',
    'resolveAsset',
    'buildWebBundle',
    'uploadAttachment',
    'buildChecksums',
    'buildChecksumEntries',
    'mergeChecksumEntries',
    'signingPublicKeyB64',
    'signChecksums',
    'publishChecksums',
  ]) {
    assert.match(
      source,
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`),
      `publish-gitee-release.mjs must export ${name}`,
    )
  }
  return import(scriptUrl.href)
}

async function createReleaseFixture() {
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-release-'))
  const nsisDir = join(root, 'target', 'release', 'bundle', 'nsis')
  const debDir = join(root, 'target', 'release', 'bundle', 'deb')
  const distDir = join(root, 'dist')
  await Promise.all([
    mkdir(nsisDir, { recursive: true }),
    mkdir(debDir, { recursive: true }),
    mkdir(distDir, { recursive: true }),
  ])
  return { root, nsisDir, debDir, distDir }
}

/** 与发布脚本的 MIN_INSTALLER_BYTES 对齐：fixture 必须够大才能过体积下限 */
const FIXTURE_INSTALLER_BYTES = 1024 * 1024 + 1024

async function writeInstaller(path, mtimeSeconds = 1_000, size = FIXTURE_INSTALLER_BYTES) {
  await writeFile(path, Buffer.alloc(size, 0x61), 'utf8')
  const seconds = new Date(mtimeSeconds * 1000)
  await utimes(path, seconds, seconds)
}

test('normalizes an optional v prefix and rejects empty versions', async () => {
  const { normalizeVersion } = await loadPublishTools()

  assert.equal(normalizeVersion(' v1.10.0 '), '1.10.0')
  assert.throws(() => normalizeVersion('v'), /版本号/)
})

test('matches the exact installer version rather than a version substring', async () => {
  const { assertVersionedInstallerName } = await loadPublishTools()

  assert.doesNotThrow(() => {
    assertVersionedInstallerName('OMP Desktop_1.10.0_x64-setup.exe', '1.10.0')
  })
  assert.throws(
    () => assertVersionedInstallerName('OMP Desktop_1.1.0_x64-setup.exe', '1.10.0'),
    /版本号 1\.10\.0/,
  )
  assert.throws(
    () => assertVersionedInstallerName('OMP Desktop_1.10.0.exe', '1.10.0'),
    /受支持的发布产物/,
  )
  // Linux deb 渠道：同一套版本号边界规则
  assert.doesNotThrow(() => {
    assertVersionedInstallerName('OMP Desktop_1.10.0_amd64.deb', '1.10.0')
  })
  assert.throws(
    () => assertVersionedInstallerName('OMP Desktop_1.1.0_amd64.deb', '1.10.0'),
    /版本号 1\.10\.0/,
  )
  // 第三种打包格式（rpm 等）不在白名单里
  assert.throws(
    () => assertVersionedInstallerName('OMP Desktop_1.10.0_x86_64.rpm', '1.10.0'),
    /受支持的发布产物/,
  )
})

test('rejects a truncated or zero-byte installer before it can be published', async () => {
  const { assertInstallerSize, resolveAsset } = await loadPublishTools()
  const { nsisDir } = await createReleaseFixture()
  const truncated = join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe')
  await writeInstaller(truncated, 1_000, 0)

  try {
    // 构建中断 / 磁盘写满 / 被安全软件隔离都会留下这种产物：
    // 文件名版本号与 mtime 都对，只有体积能识破
    assert.throws(() => assertInstallerSize('setup.exe', 0), /体积异常/)
    await assert.rejects(
      () => resolveAsset({ version: '1.10.0', assetPath: truncated, nsisDir }),
      /体积异常/,
    )
    assert.doesNotThrow(() => assertInstallerSize('setup.exe', FIXTURE_INSTALLER_BYTES))
  } finally {
    await rm(nsisDir, { recursive: true, force: true })
  }
})

test('explicit installer path is validated instead of accepted by existence alone', async () => {
  const { resolveAsset } = await loadPublishTools()
  const { root, nsisDir } = await createReleaseFixture()
  const installer = join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe')
  await writeInstaller(installer)

  try {
    assert.equal(
      await resolveAsset({ version: '1.10.0', assetPath: installer, nsisDir }),
      installer,
    )
    await assert.rejects(
      resolveAsset({ version: '1.10.0', assetPath: join(nsisDir, 'missing.exe'), nsisDir }),
      /指定的安装器路径不存在/,
    )
    await assert.rejects(
      resolveAsset({ version: '1.9.0', assetPath: installer, nsisDir }),
      /不包含精确版本号 1\.9\.0/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('legacy invocation selects the sole exact-version installer without using mtime', async () => {
  const { resolveAsset } = await loadPublishTools()
  const { root, nsisDir } = await createReleaseFixture()
  const oldInstaller = join(nsisDir, 'OMP Desktop_1.9.0_x64-setup.exe')
  const targetInstaller = join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe')
  await writeInstaller(oldInstaller, 9_999_999_999)
  await writeInstaller(targetInstaller, 1_000)

  try {
    assert.equal(
      await resolveAsset({ version: '1.10.0', nsisDir }),
      targetInstaller,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('linux channel selects the deb when only the deb dir has a candidate', async () => {
  const { resolveAsset } = await loadPublishTools()
  const { root } = await createReleaseFixture()
  const debDir = join(root, 'target', 'release', 'bundle', 'deb')
  const deb = join(debDir, 'OMP Desktop_1.10.0_amd64.deb')
  await writeInstaller(deb)

  try {
    // nsis 目录不存在（Linux 本机就没构建 Windows 产物）不是错误
    assert.equal(
      await resolveAsset({ version: '1.10.0', nsisDir: join(root, 'no', 'nsis'), debDir }),
      deb,
    )
    // 旧版本 deb 与目标版本共存时仍按版本号精确过滤
    await writeInstaller(join(debDir, 'OMP Desktop_1.9.0_amd64.deb'), 9_999_999_999)
    assert.equal(await resolveAsset({ version: '1.10.0', debDir }), deb)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('both channels present with one candidate each fails closed', async () => {
  const { resolveAsset } = await loadPublishTools()
  const { root, nsisDir } = await createReleaseFixture()
  const debDir = join(root, 'target', 'release', 'bundle', 'deb')
  await writeInstaller(join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe'))
  await writeInstaller(join(debDir, 'OMP Desktop_1.10.0_amd64.deb'))

  try {
    // 两端都构建了（罕见）：无法替用户决定发哪端，要求显式传入
    await assert.rejects(
      resolveAsset({ version: '1.10.0', nsisDir, debDir }),
      /找到多个.*请显式传入安装包路径/s,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ambiguous legacy candidates fail closed and require an explicit path', async () => {
  const { resolveAsset } = await loadPublishTools()
  const { root, nsisDir } = await createReleaseFixture()
  await writeInstaller(join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe'), 1_000)
  await writeInstaller(join(nsisDir, 'OMP Desktop_1.10.0_i386-setup.exe'), 2_000)

  try {
    await assert.rejects(
      resolveAsset({ version: '1.10.0', nsisDir }),
      /找到多个.*请显式传入安装包路径/s,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('validates dist metadata version, buildId, buildTime, and installer freshness', async () => {
  const { validateBuildMetadata } = await loadPublishTools()
  const { root, distDir, nsisDir } = await createReleaseFixture()
  const version = '1.10.0'
  const buildTime = '2026-09-25T05:18:58.922Z'
  const metadataPath = join(distDir, 'version.json')
  const installer = join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe')
  await writeFile(metadataPath, JSON.stringify({ buildId: `${version}-${buildTime}`, semver: version, buildTime }))
  await writeInstaller(installer, 2_000)
  const metadataTime = new Date(1_500 * 1000)
  await utimes(metadataPath, metadataTime, metadataTime)

  try {
    assert.deepEqual(
      await validateBuildMetadata({ root, version, installerPath: installer }),
      { buildId: `${version}-${buildTime}`, semver: version, buildTime },
    )

    const staleInstaller = join(nsisDir, 'OMP Desktop_1.10.0_x64-setup.exe')
    await utimes(staleInstaller, new Date(1_000 * 1000), new Date(1_000 * 1000))
    await assert.rejects(
      validateBuildMetadata({ root, version, installerPath: staleInstaller }),
      /早于 dist\/version\.json/,
    )

    await writeFile(metadataPath, JSON.stringify({ buildId: 'release-sha', semver: '1.9.0', buildTime }))
    await assert.rejects(
      validateBuildMetadata({ root, version, installerPath: installer }),
      /semver.*1\.10\.0/,
    )

    await writeFile(metadataPath, JSON.stringify({ semver: version, buildTime }))
    await assert.rejects(
      validateBuildMetadata({ root, version, installerPath: installer }),
      /buildId/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function writeWebFixture(root, { version = '1.10.0', buildId = 'same-build' } = {}) {
  const desktopDistDir = join(root, 'dist')
  const distDir = join(root, 'dist-mobile')
  await mkdir(join(distDir, 'assets'), { recursive: true })
  const metadata = JSON.stringify({ semver: version, buildId })
  await writeFile(join(desktopDistDir, 'version.json'), metadata)
  await writeFile(join(distDir, 'version.json'), metadata)
  await writeFile(join(distDir, 'index.html'), `<!doctype html><title>${version}</title>`)
  await writeFile(join(distDir, 'assets', 'app.js'), `/* ${version} */`)
  return { desktopDistDir, distDir }
}

test('buildWebBundle：拒绝旧 buildId，正常同源产物可打包', async () => {
  const { buildWebBundle } = await loadPublishTools()
  const { root } = await createReleaseFixture()
  const { desktopDistDir, distDir } = await writeWebFixture(root)

  try {
    await writeFile(join(distDir, 'version.json'), JSON.stringify({ semver: '1.10.0', buildId: 'old-build' }))
    await assert.rejects(
      buildWebBundle('1.10.0', { distDir, desktopDistDir, exec: () => assert.fail('校验失败时不应打包') }),
      /buildId.*same-build/,
    )
    await writeFile(join(distDir, 'version.json'), JSON.stringify({ semver: '1.10.0', buildId: 'same-build' }))
    const bundlePath = await buildWebBundle('1.10.0', { distDir, desktopDistDir })
    assert.equal(bundlePath, join(root, 'remote-web-1.10.0.tar.gz'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildWebBundle：拒绝两端 semver 不匹配', async () => {
  const { buildWebBundle } = await loadPublishTools()
  const { root } = await createReleaseFixture()
  const { desktopDistDir, distDir } = await writeWebFixture(root, { version: '1.9.0' })

  try {
    await assert.rejects(
      buildWebBundle('1.10.0', { distDir, desktopDistDir, exec: () => assert.fail('校验失败时不应打包') }),
      /网页产物版本 1\.9\.0.*1\.10\.0/,
    )
    await writeFile(join(distDir, 'version.json'), JSON.stringify({ semver: '1.10.0', buildId: 'same-build' }))
    await assert.rejects(
      buildWebBundle('1.10.0', { distDir, desktopDistDir, exec: () => assert.fail('校验失败时不应打包') }),
      /semver 1\.10\.0.*1\.9\.0/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildWebBundle：缺少产物默认拒绝，只有显式 desktopOnly 才返回 null', async () => {
  const { buildWebBundle } = await loadPublishTools()
  const { root } = await createReleaseFixture()
  const desktopDistDir = join(root, 'dist')
  const distDir = join(root, 'dist-mobile')

  try {
    await assert.rejects(buildWebBundle('1.10.0', { distDir, desktopDistDir }), /缺少网页产物目录/)
    assert.equal(await buildWebBundle('1.10.0', { distDir, desktopDistDir, desktopOnly: true }), null)
    await mkdir(distDir)
    await assert.rejects(buildWebBundle('1.10.0', { distDir, desktopDistDir, desktopOnly: true }), /缺少 version\.json/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('上传确认分支：同名小体积附件响应丢失后必须重试，不能误判成功', async () => {
  const { uploadAttachment } = await loadPublishTools()
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-attachment-'))
  const fileName = 'remote-web-1.10.0.tar.gz'
  const filePath = join(root, fileName)
  await writeFile(filePath, Buffer.alloc(64, 0x61))
  const originalFetch = globalThis.fetch
  let attachmentPosts = 0
  let failFirstAttachmentPost = true
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    if (method === 'GET') {
      return Response.json([{ name: fileName, size: 16 }])
    }
    assert.equal(method, 'POST')
    assert.ok(url.endsWith('/attach_files'))
    attachmentPosts += 1
    if (failFirstAttachmentPost) {
      failFirstAttachmentPost = false
      throw new TypeError('fetch failed')
    }
    return Response.json({ id: 1 })
  }

  try {
    await uploadAttachment('test-token', 1, filePath)
    assert.equal(attachmentPosts, 2)
  } finally {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  }
})

test('更新清单：同 release 补传另一平台时保留旧平台条目', async () => {
  const { buildChecksumEntries, mergeChecksumEntries } = await loadPublishTools()
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-checksums-merge-'))
  const exe = join(root, 'OMP Desktop_1.10.0_x64-setup.exe')
  const deb = join(root, 'OMP Desktop_1.10.0_amd64.deb')
  const web = join(root, 'remote-web-1.10.0.tar.gz')
  await writeFile(exe, 'exe')
  await writeFile(deb, 'deb')
  await writeFile(web, 'web')

  try {
    const oldManifest = buildChecksumEntries([exe, web])
      .map(([hash, name]) => `${hash}  ${name}`)
      .join('\n') + '\n'
    const merged = mergeChecksumEntries(oldManifest, [deb], new Set(['OMP Desktop_1.10.0_x64-setup.exe', 'OMP Desktop_1.10.0_amd64.deb', 'remote-web-1.10.0.tar.gz']))
    assert.deepEqual(merged.map(([, name]) => name), [
      'OMP Desktop_1.10.0_amd64.deb',
      'OMP Desktop_1.10.0_x64-setup.exe',
      'remote-web-1.10.0.tar.gz',
    ])
    // 已从 release 删除的附件不能再被旧清单复活
    assert.equal(mergeChecksumEntries(oldManifest, [deb], new Set(['OMP Desktop_1.10.0_amd64.deb'])).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('清单与签名必须显式替换，不能因同名同体积跳过', async () => {
  const { uploadAttachment } = await loadPublishTools()
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-attachment-replace-'))
  const fileName = 'SHA256SUMS'
  const filePath = join(root, fileName)
  await writeFile(filePath, 'same-size-content')
  const originalFetch = globalThis.fetch
  let deleted = 0
  let posted = 0
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    if (method === 'GET') {
      return Response.json([{ id: 9, name: fileName, size: 17, browser_download_url: 'https://example.test/SHA256SUMS' }])
    }
    if (method === 'DELETE') {
      assert.ok(url.endsWith('/attach_files/9'))
      deleted += 1
      return new Response(null, { status: 204 })
    }
    assert.equal(method, 'POST')
    assert.ok(url.endsWith('/attach_files'))
    posted += 1
    return Response.json({ id: 10 })
  }

  try {
    await uploadAttachment('test-token', 1, filePath, { replace: true })
    assert.equal(deleted, 1)
    assert.equal(posted, 1)
  } finally {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  }
})

test('更新清单：哈希与 sha256sum 一致，ed25519 签名可被公钥验证', async () => {
  const { buildChecksums, signChecksums } = await loadPublishTools()
  const { generateKeyPairSync, verify } = await import('node:crypto')
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-checksums-'))
  const assetName = 'OMP Desktop_1.10.0_x64-setup.exe'
  const assetPath = join(root, assetName)
  const payload = Buffer.from('installer-bytes')
  await writeFile(assetPath, payload)

  try {
    const manifest = buildChecksums([assetPath])
    assert.match(manifest, /^[0-9a-f]{64}  OMP Desktop_1\.10\.0_x64-setup\.exe\n$/)

    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const signature = signChecksums(manifest, privateKey)
    assert.equal(
      verify(null, Buffer.from(manifest, 'utf8'), publicKey, Buffer.from(signature, 'base64')),
      true,
    )
    assert.equal(
      verify(null, Buffer.from(`${manifest}x`, 'utf8'), publicKey, Buffer.from(signature, 'base64')),
      false,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('release source does not retain newest-mtime selection', async () => {
  const source = await readFile(scriptUrl, 'utf8')
  assert.doesNotMatch(source, /newestMtime|newest|按最新/)
  assert.match(source, /\[installer-path\]/)
  assert.equal(basename(scriptUrl.pathname), 'publish-gitee-release.mjs')
  assert.ok((await stat(scriptUrl)).isFile())
})
