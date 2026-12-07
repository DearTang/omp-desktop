#!/usr/bin/env node
/**
 * 生成更新签名用的 ed25519 密钥对。
 *
 * 私钥只落发布机（默认 `~/.omp-update-key.pem`，0600），公钥打印出来由人写进
 * `src-tauri/update_pubkey.txt` —— 公钥是编译期常量，换密钥必须同时发新版客户端。
 *
 * 已存在私钥时拒绝覆盖：误覆盖等于丢掉唯一能签新版本的钥匙，老客户端再也收不到更新。
 */
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const target =
  process.env.OMP_UPDATE_SIGNING_KEY_FILE?.trim() || join(homedir(), '.omp-update-key.pem')

if (existsSync(target)) {
  console.error(`私钥已存在：${target}`)
  console.error('不覆盖。确需轮换时先备份旧私钥，再手动删除该文件。')
  process.exit(1)
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

writeFileSync(target, privateKey, { mode: 0o600 })

// SPKI DER 的 Ed25519 公钥 = 12 字节头 + 32 字节原始公钥
const rawPublicKey = publicKey.subarray(publicKey.length - 32).toString('base64')

console.log(`私钥已写入 ${target}（请勿提交，勿上传）`)
console.log('把下面一行写进 src-tauri/update_pubkey.txt：')
console.log(rawPublicKey)
