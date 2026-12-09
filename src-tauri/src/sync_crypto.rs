//! 跨设备同步载荷的客户端加解密（模型配置同步与会话同步共用）。
//!
//! ## 为什么客户端加密
//!
//! 同步的前提是把明文送到中转服务。让 relay 存明文意味着「拿到服务器硬盘 /
//! 管理员权限」就等于拿到全部内容。客户端加密后 relay 只存一段看不懂的密文，
//! 它被攻破的后果从「内容泄露」降级为「知道某组数据有多大、什么时候更新过」。
//!
//! 代价是口令：丢了它桶内密文永久解不开，只能删桶重推。这是显式的取舍——
//! 两三台自己的电脑之间，共享口令比引入非对称加密与密钥交换简单一个量级，
//! 而后者要额外处理「新电脑怎么拿到私钥」这个更难的问题。
//!
//! ## 算法
//!
//! - **KDF**：scrypt（N=2^15, r=8, p=1）把口令派生为 32 字节。
//!   与 relay 侧 `enroll-keys.mjs` 的 `scryptSync` 同族同参数——两边对
//!   「口令该用多慢的 KDF」有同一个答案，不会出现一侧能秒破、另一侧破不动。
//! - **AEAD**：AES-256-GCM。自带认证 tag，密文被改一个字节就解不开，
//!   因此「数据已损坏」与「密钥不对」都能被发现，不会把坏数据当合法内容落地。
//! - **格式**：`base64(salt(16) || nonce(12) || ciphertext+tag)`。
//!   salt 与 nonce 每次随机，随密文一起存放——它们不需要保密，只需要唯一。
//!   同一个口令推两次得到完全不同的密文，观察者无法判断「内容有没有变」。

use aes_gcm::aead::{generic_array::GenericArray, Aead, KeyInit};
use aes_gcm::Aes256Gcm;
use base64::Engine as _;
use rand::Rng;

/// scrypt 参数。与 relay 的 `enroll-keys.mjs` 对齐（同族同参）。
///
/// N=2^15 是「一次派生约几十毫秒」的量级：同步不频繁，用户可以等；
/// 再大一倍会让每次推送/拉取都被用户感知为卡顿。
const SCRYPT_LOG_N: u8 = 15;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;

pub(crate) const SALT_BYTES: usize = 16;
pub(crate) const NONCE_BYTES: usize = 12;
const KEY_BYTES: usize = 32;

/// 远程会话帧的计数器前缀。取 Unix 微秒，应用重启后仍严格递增。
pub(crate) const FRAME_COUNTER_BYTES: usize = 8;

/// 密钥不匹配或数据损坏时给用户的统一文案。
///
/// 两种原因在界面上无法区分（GCM 认证失败同时覆盖「密钥错」与「被篡改」），
/// 合成一句比拆成两句更诚实——拆开只会让用户猜该改哪一个。
pub const DECRYPT_FAILED: &str = "同步密钥不匹配或数据已损坏";

/// 口令 → 32 字节 AES 密钥。
pub(crate) fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; KEY_BYTES], String> {
    let params = scrypt::Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, KEY_BYTES)
        .map_err(|error| format!("scrypt 参数非法：{error}"))?;
    let mut key = [0u8; KEY_BYTES];
    scrypt::scrypt(passphrase.as_bytes(), salt, &params, &mut key)
        .map_err(|error| format!("密钥派生失败：{error}"))?;
    Ok(key)
}

pub(crate) fn b64_encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub(crate) fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|error| format!("内容不是合法 base64：{error}"))
}

/// 任意字节 → 一段自包含的 base64 密文。
pub fn encrypt_bytes(plain: &[u8], passphrase: &str) -> Result<String, String> {
    let mut salt = [0u8; SALT_BYTES];
    rand::rng().fill_bytes(&mut salt);
    let mut nonce = [0u8; NONCE_BYTES];
    rand::rng().fill_bytes(&mut nonce);

    let key = derive_key(passphrase, &salt)?;
    let cipher =
        Aes256Gcm::new_from_slice(&key).map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    let sealed = cipher
        .encrypt(GenericArray::from_slice(&nonce), plain)
        .map_err(|_| "加密失败".to_string())?;

    let mut out = Vec::with_capacity(SALT_BYTES + NONCE_BYTES + sealed.len());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(b64_encode(&out))
}

/// 一段 base64 密文 → 原始字节。
pub fn decrypt_bytes(payload: &str, passphrase: &str) -> Result<Vec<u8>, String> {
    let raw = b64_decode(payload)?;
    if raw.len() <= SALT_BYTES + NONCE_BYTES {
        return Err(DECRYPT_FAILED.into());
    }
    let (salt, rest) = raw.split_at(SALT_BYTES);
    let (nonce, sealed) = rest.split_at(NONCE_BYTES);

    let key = derive_key(passphrase, salt)?;
    let cipher =
        Aes256Gcm::new_from_slice(&key).map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    cipher
        .decrypt(GenericArray::from_slice(nonce), sealed)
        .map_err(|_| DECRYPT_FAILED.to_string())
}

/// 远程 data 帧的 AEAD 密文：base64(counter(8) || nonce(12) || ciphertext+tag)。
///
/// 内容密钥直接从 16 字节随机 room secret 解码得到，不再每帧跑 scrypt。
/// 计数器参与 GCM 认证，重放与换序都会导致认证失败。
pub fn encrypt_remote_frame(plain: &[u8], secret: &str) -> Result<String, String> {
    let key = remote_key(secret)?;
    let counter = remote_counter();
    let mut nonce = [0u8; NONCE_BYTES];
    rand::rng().fill_bytes(&mut nonce);
    seal_remote_frame(plain, &key, &counter, &nonce)
}

/// 与 [`encrypt_remote_frame`] 配对；验证失败的帧不得进入会话 stdin。
pub fn decrypt_remote_frame(payload: &str, secret: &str) -> Result<Vec<u8>, String> {
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim())
        .map_err(|error| format!("内容不是合法 base64url：{error}"))?;
    if raw.len() < FRAME_COUNTER_BYTES + NONCE_BYTES + 16 {
        return Err(DECRYPT_FAILED.into());
    }
    let (counter, rest) = raw.split_at(FRAME_COUNTER_BYTES);
    let (nonce, sealed) = rest.split_at(NONCE_BYTES);
    open_remote_frame(sealed, &remote_key(secret)?, counter, nonce)
}

/// 密文前缀的计数器，用于接收端拒绝重放与乱序。
pub fn remote_frame_counter(payload: &str) -> Result<u64, String> {
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim())
        .map_err(|error| format!("远程密文非法：{error}"))?;
    if raw.len() < FRAME_COUNTER_BYTES + NONCE_BYTES + 16 {
        return Err(DECRYPT_FAILED.into());
    }
    let mut counter = [0u8; FRAME_COUNTER_BYTES];
    counter.copy_from_slice(&raw[..FRAME_COUNTER_BYTES]);
    Ok(u64::from_be_bytes(counter))
}

pub(crate) fn remote_counter() -> [u8; FRAME_COUNTER_BYTES] {
    static LAST: std::sync::Mutex<u64> = std::sync::Mutex::new(0);
    let micros = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64;
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *last = (*last).max(micros) + 1;
    last.to_be_bytes()
}

pub(crate) fn remote_key(secret: &str) -> Result<[u8; KEY_BYTES], String> {
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(secret.trim())
        .map_err(|error| format!("远程内容密钥非法：{error}"))?;
    if raw.len() != KEY_BYTES / 2 {
        return Err("远程内容密钥必须是 16 字节随机值".into());
    }
    let mut key = [0u8; KEY_BYTES];
    key[..16].copy_from_slice(&raw);
    key[16..].copy_from_slice(&raw);
    Ok(key)
}

pub(crate) fn seal_remote_frame(
    plain: &[u8],
    key: &[u8; KEY_BYTES],
    counter: &[u8],
    nonce: &[u8],
) -> Result<String, String> {
    if counter.len() != FRAME_COUNTER_BYTES || nonce.len() != NONCE_BYTES {
        return Err("远程帧计数器或 nonce 长度非法".into());
    }
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    let sealed = <Aes256Gcm as aes_gcm::aead::Aead>::encrypt(
        &cipher,
        GenericArray::from_slice(nonce),
        aes_gcm::aead::Payload {
            msg: plain,
            aad: counter,
        },
    )
    .map_err(|_| "远程帧加密失败".to_string())?;
    let mut out = Vec::with_capacity(FRAME_COUNTER_BYTES + NONCE_BYTES + sealed.len());
    out.extend_from_slice(counter);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&sealed);
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&out))
}

pub(crate) fn open_remote_frame(
    sealed: &[u8],
    key: &[u8; KEY_BYTES],
    counter: &[u8],
    nonce: &[u8],
) -> Result<Vec<u8>, String> {
    if counter.len() != FRAME_COUNTER_BYTES || nonce.len() != NONCE_BYTES {
        return Err(DECRYPT_FAILED.into());
    }
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    <Aes256Gcm as aes_gcm::aead::Aead>::decrypt(
        &cipher,
        GenericArray::from_slice(nonce),
        aes_gcm::aead::Payload {
            msg: sealed,
            aad: counter,
        },
    )
    .map_err(|_| DECRYPT_FAILED.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<u8> {
        b"{\"providers\":{\"gw\":{\"apiKey\":\"sk-secret\"}}}".to_vec()
    }

    #[test]
    fn round_trip_is_byte_exact() {
        let plain = sample();
        let payload = encrypt_bytes(&plain, "correct horse battery staple").unwrap();
        assert_eq!(
            decrypt_bytes(&payload, "correct horse battery staple").unwrap(),
            plain
        );
    }

    #[test]
    fn wrong_passphrase_is_rejected() {
        let payload = encrypt_bytes(&sample(), "passphrase-a").unwrap();
        assert_eq!(
            decrypt_bytes(&payload, "passphrase-b").unwrap_err(),
            DECRYPT_FAILED
        );
    }

    #[test]
    fn ciphertext_contains_no_plaintext() {
        let payload = encrypt_bytes(&sample(), "k").unwrap();
        assert!(!payload.contains("sk-secret"));
        assert!(!String::from_utf8_lossy(&b64_decode(&payload).unwrap()).contains("sk-secret"));
    }

    #[test]
    fn same_plaintext_yields_different_ciphertext() {
        let a = encrypt_bytes(&sample(), "same").unwrap();
        let b = encrypt_bytes(&sample(), "same").unwrap();
        assert_ne!(a, b, "两次加密结果相同说明 salt/nonce 没随机化");
        assert_eq!(
            decrypt_bytes(&a, "same").unwrap(),
            decrypt_bytes(&b, "same").unwrap()
        );
    }

    #[test]
    fn tampered_ciphertext_is_rejected() {
        let payload = encrypt_bytes(&sample(), "k").unwrap();
        let mut raw = b64_decode(&payload).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xff;
        assert_eq!(
            decrypt_bytes(&b64_encode(&raw), "k").unwrap_err(),
            DECRYPT_FAILED
        );
    }

    #[test]
    fn malformed_payload_is_rejected() {
        assert!(decrypt_bytes("", "k").is_err());
        assert!(decrypt_bytes("!!!not-base64!!!", "k").is_err());
        let mut raw = vec![0u8; SALT_BYTES + NONCE_BYTES];
        raw[0] = 1;
        assert!(decrypt_bytes(&b64_encode(&raw), "k").is_err());
    }

    #[test]
    fn remote_frame_matches_browser_fixture() {
        // 由浏览器 WebCrypto 对同一明文、密钥、计数器与 nonce 生成。
        let payload = "AAAAAAAAACoBAgMEBQYHCAkKCwxGZqNbVxxWsKEw0yuI4xP7u-J-2JjYVUwmEqbi4Ju6rBDFTRovFofKwOBknzZROKQqS6JPwrrNt-oBez7LjtmosA81";
        let plain = decrypt_remote_frame(payload, "AAAAAAAAAAAAAAAAAAAAAA").unwrap();
        assert_eq!(
            String::from_utf8(plain).unwrap(),
            "{\"type\":\"message_update\",\"data\":{\"delta\":\"你好\"}}"
        );
    }

    #[test]
    fn remote_frame_round_trip_is_byte_exact() {
        let secret = "AAAAAAAAAAAAAAAAAAAAAA";
        let plain = b"{\"type\":\"message_update\",\"data\":{\"delta\":\"hi\"}}";
        let payload = encrypt_remote_frame(plain, secret).unwrap();
        assert_eq!(decrypt_remote_frame(&payload, secret).unwrap(), plain);
        assert!(!payload.contains("message_update"));
    }

    #[test]
    fn remote_frame_rejects_tampering_and_wrong_secret() {
        let secret = "AAAAAAAAAAAAAAAAAAAAAA";
        let payload = encrypt_remote_frame(b"secret", secret).unwrap();
        let mut raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&payload)
            .unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xff;
        let tampered = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        assert!(decrypt_remote_frame(&tampered, secret).is_err());
        assert!(decrypt_remote_frame(&payload, "BBBBBBBBBBBBBBBBBBBBBB").is_err());
    }

    #[test]
    fn remote_frame_counter_is_authenticated() {
        let secret = "AAAAAAAAAAAAAAAAAAAAAA";
        let key = remote_key(secret).unwrap();
        let counter = [1u8; FRAME_COUNTER_BYTES];
        let nonce = [2u8; NONCE_BYTES];
        let payload = seal_remote_frame(b"hello", &key, &counter, &nonce).unwrap();
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&payload)
            .unwrap();
        assert_eq!(
            open_remote_frame(&raw[20..], &key, &raw[..8], &nonce).unwrap(),
            b"hello"
        );
        let changed = [3u8; FRAME_COUNTER_BYTES];
        assert!(open_remote_frame(&raw[20..], &key, &changed, &nonce).is_err());
    }
}
