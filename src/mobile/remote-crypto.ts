/**
 * 远程 data 帧的 AEAD 实现，与 Rust `sync_crypto::encrypt_remote_frame` 对齐。
 * 格式：base64url(counter(8) || nonce(12) || ciphertext+tag(16))。
 * counter 作为 GCM AAD，重放与换序都会认证失败。
 */

const COUNTER_BYTES = 8
const NONCE_BYTES = 12
let lastEncryptCounter = 0n

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function decodeBase64url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('远程密文不是合法 base64url')
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  const raw = atob(base64)
  const out = new Uint8Array(raw.length)
  for (let index = 0; index < raw.length; index += 1) out[index] = raw.charCodeAt(index)
  return out
}

function encodeBase64url(bytes: Uint8Array): string {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function contentKey(secret: string): Promise<CryptoKey> {
  const raw = decodeBase64url(secret)
  if (raw.length !== 16) throw new Error('远程内容密钥必须是 16 字节')
  const keyBytes = concat(raw, raw)
  return crypto.subtle.importKey('raw', keyBytes.slice().buffer, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export function generateContentSecret(): string {
  return encodeBase64url(crypto.getRandomValues(new Uint8Array(16)))
}

/** 用桌面 RSA 公钥封装内容密钥；relay 只能转交密文。 */
export async function wrapContentSecret(secret: string, publicKeyPem: string): Promise<string> {
  const pem = publicKeyPem.replace(/-----[^-]+-----|\s+/g, '')
  const der = Uint8Array.from(atob(pem), (char) => char.charCodeAt(0))
  const key = await crypto.subtle.importKey(
    'spki',
    der.slice().buffer,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  )
  const raw = decodeBase64url(secret)
  const sealed = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, raw.slice().buffer)
  const bytes = new Uint8Array(sealed)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export async function encryptRemoteFrame(plain: string, secret: string): Promise<string> {
  const counter = new Uint8Array(COUNTER_BYTES)
  const next = BigInt(Date.now()) * 1000n > lastEncryptCounter ? BigInt(Date.now()) * 1000n : lastEncryptCounter + 1n
  lastEncryptCounter = next
  new DataView(counter.buffer).setBigUint64(0, next, false)
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: counter, tagLength: 128 },
    await contentKey(secret),
    new TextEncoder().encode(plain),
  )
  return encodeBase64url(concat(counter, nonce, new Uint8Array(sealed)))
}

export function remoteFrameCounter(payload: string): bigint {
  const raw = decodeBase64url(payload)
  if (raw.length < COUNTER_BYTES + NONCE_BYTES + 16) throw new Error('远程密文长度非法')
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, false)
}

export async function decryptRemoteFrame(payload: string, secret: string): Promise<string> {
  const raw = decodeBase64url(payload)
  if (raw.length < COUNTER_BYTES + NONCE_BYTES + 16) throw new Error('远程密文长度非法')
  const counter = raw.subarray(0, COUNTER_BYTES)
  const nonce = raw.subarray(COUNTER_BYTES, COUNTER_BYTES + NONCE_BYTES)
  const sealed = raw.subarray(COUNTER_BYTES + NONCE_BYTES)
  const opened = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: counter, tagLength: 128 },
    await contentKey(secret),
    sealed,
  )
  return new TextDecoder().decode(opened)
}
