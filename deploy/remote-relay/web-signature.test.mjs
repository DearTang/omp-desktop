/**
 * 网页包验签的单测：用临时生成的密钥对把「通过 / 篡改 / 缺失」各走一遍。
 *
 * 跑：node --test web-signature.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  decodePublicKey,
  loadUpdatePublicKey,
  parseManifest,
  verifyManifestSignature,
  verifyWebBundle,
} from './web-signature.mjs'

const HERE = new URL('.', import.meta.url)

/** 生成一对 ed25519 密钥，公钥导出成仓库同款的 base64 raw 形态。 */
function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyB64 = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
  return { privateKey, publicKeyB64 }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

const bundle = Buffer.from('fake tar.gz bytes')
const ASSET = 'remote-web-2.0.0.tar.gz'

/** 按发布脚本的同款格式生成清单并用 `key` 签名。 */
function signedManifest(key, files = [[ASSET, bundle]]) {
  const manifest = files.map(([name, bytes]) => `${sha256(bytes)}  ${name}`).join('\n') + '\n'
  return { manifest, signatureB64: sign(null, Buffer.from(manifest, 'utf8'), key.privateKey).toString('base64') }
}

test('签名有效且哈希一致：放行', () => {
  const key = makeKey()
  const { manifest, signatureB64 } = signedManifest(key)
  const verdict = verifyWebBundle({ bundle, assetName: ASSET, manifest, signatureB64, publicKeyB64: key.publicKeyB64 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.hash, sha256(bundle))
})

test('fail-closed：缺清单 / 缺签名 / 签名无效 / 哈希不符，一律拒绝', () => {
  const key = makeKey()
  const { manifest, signatureB64 } = signedManifest(key)
  const base = { assetName: ASSET, publicKeyB64: key.publicKeyB64 }
  assert.match(verifyWebBundle({ ...base, bundle, manifest: null, signatureB64 }).reason, /没有 SHA256SUMS/)
  assert.match(verifyWebBundle({ ...base, bundle, manifest, signatureB64: '' }).reason, /没有 SHA256SUMS\.sig/)
  const garbage = verifyWebBundle({ ...base, bundle, manifest, signatureB64: Buffer.alloc(64).toString('base64') })
  assert.match(garbage.reason, /签名无效/)
  // 包被替换、签名没换：签名本身有效，卡在哈希比对
  const tampered = verifyWebBundle({ ...base, bundle: Buffer.from('tampered'), manifest, signatureB64 })
  assert.match(tampered.reason, /哈希/)
})

test('签名必须出自我们的密钥：别的密钥签的清单同样算无效', () => {
  const ours = makeKey()
  const { manifest, signatureB64 } = signedManifest(makeKey())
  const verdict = verifyWebBundle({ bundle, assetName: ASSET, manifest, signatureB64, publicKeyB64: ours.publicKeyB64 })
  assert.equal(verdict.ok, false)
})

test('清单被改写一个字节，原签名即失效', () => {
  const key = makeKey()
  const { manifest, signatureB64 } = signedManifest(key)
  const forged = manifest.replace(sha256(bundle), '0'.repeat(64))
  assert.equal(verifyManifestSignature(forged, signatureB64, key.publicKeyB64), false)
})

test('附件名被托管方改写：按清单里唯一的 .tar.gz 条目兜底，多个候选时不猜', () => {
  const key = makeKey()
  const renamed = signedManifest(key, [
    ['OMP Desktop_2.0.0_x64-setup.exe', Buffer.from('setup.exe')],
    ['remote-web_2.0.0.tar.gz', bundle],
  ])
  const verdict = verifyWebBundle({ bundle, assetName: ASSET, ...renamed, publicKeyB64: key.publicKeyB64 })
  assert.equal(verdict.ok, true)

  const twin = signedManifest(key, [
    ['a.tar.gz', bundle],
    ['b.tar.gz', bundle],
  ])
  assert.match(verifyWebBundle({ bundle, assetName: ASSET, ...twin, publicKeyB64: key.publicKeyB64 }).reason, /没有/)
})

test('清单解析：空行、注释、带空格与星号前缀的文件名', () => {
  const manifest = [
    ` ${'a'.repeat(64)}  OMP Desktop_2.0.0_x64-setup.exe`,
    '',
    '# comment',
    `${'b'.repeat(64)} *remote-web-2.0.0.tar.gz`,
  ].join('\n')
  assert.deepEqual(parseManifest(manifest), [
    ['a'.repeat(64), 'OMP Desktop_2.0.0_x64-setup.exe'],
    ['b'.repeat(64), 'remote-web-2.0.0.tar.gz'],
  ])
})

test('两份发布公钥必须一致', () => {
  const relay = loadUpdatePublicKey()
  const desktop = readFileSync(new URL('../../src-tauri/update_pubkey.txt', HERE), 'utf8').trim()
  assert.equal(relay, desktop, 'deploy/remote-relay/update-pubkey.txt 与 src-tauri/update_pubkey.txt 不一致')
})

test('公钥长度不对：加载时就抛错，不等到上线校验', () => {
  assert.throws(() => decodePublicKey(Buffer.from('short').toString('base64')), /32 字节/)
})
