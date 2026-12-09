//! ZCode Client Request Signing V4 —— 对齐官方 CLI host（`glm/zcode.cjs` 的
//! `ClientRequestSigningV4`，3.12.3 引入、3.15.1 起为静态规则：coding-plan
//! 凭据恒签名，start-plan / off-peak 恒不签）。
//!
//! **为什么要有它**：ZCode 的限时 150% 配额活动按「是否在 ZCode 中通过 Coding
//! Plan 调用」判定，额度消耗按 0.67 系数折算（官方 client/configs 的
//! `codingPlanBillingDiscount` 文案）。服务端识别「真客户端流量」的强凭据是
//! 这套每请求 Ed25519 签名 + PoW——2026-10-11 实测：同一把 Coding Plan Key，
//! 未签名直连 `open.bigmodel.cn/api/anthropic` 计费斜率为标准配额，补齐签名
//! 后即为「在 ZCode 中调用」形状。
//!
//! 协议（与官方 bundle 逐字节核对过，三方互证：官方 bundle / TriDefender
//! zcode-api 镜像 / 本机端到端实测）：
//!
//! 1. **握手**（按 `(origin, credential)` 缓存）：
//!    `POST {origin}/api/paas/c1f3a7e2/v2/client`，头 `Authorization: {id}.{secret}`
//!    （无 Bearer 前缀），体 `{apiKey, nonce, sig, ts}`；其中
//!    `sig = base64(HMAC-SHA256(HKDF(secret, "getSignKey_hmac"), "get_sign_key\n{id}\n{ts}\n{nonce}"))`，
//!    HKDF 为 SHA-256、salt `WD_CLIENT_SIGN_KDF_SALT`、256 bit。
//!    成功回执 `code == 200`，`data.privateCipher` = base64(AES-256-GCM(
//!    key=HKDF(secret, "ed25519_priv"), iv=cipher[0..12], aad=apiKeyId))，
//!    明文是 base64(pkcs8 Ed25519 私钥)。
//! 2. **业务签名**：消息 `{id}\n{ts}\n{clientVersion}\n{sessionId}\n{nonce}`，
//!    Ed25519 签名后 base64。
//! 3. **PoW**：seed = hex(sha256("{id}\nzcode\n{sessionId}\n{ts}"))[..32]；
//!    candidate = `{12 字节随机 hex}{8 位十六进制计数器}`，找到使
//!    sha256("{seed}\n{candidate}") 前 8 bit 为零的 candidate（平均 ~256 次）。
//! 4. **请求头**（canonical 大小写）：X-Client-Ts / X-Client-Version /
//!    X-Client-Sig / X-Session-Id / X-Client-Nonce / X-App-Id / X-Client-Pow。
//!
//! **失败语义与官方一致（fail-open）**：握手失败 → 不签名照发；连续两次
//! 401 `VERIFY_SIGNATURE_INVALID` / `VERIFY_APIKEY_EXPIRED` → 该凭据永久旁路
//! （进程内），后续请求未签名发送。签名私钥只存内存，重启后重新握手。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use rand::Rng;
use sha2::{Digest, Sha256};

/// 握手端点（拼接在供应商 origin 之后）。
const HANDSHAKE_PATH: &str = "/api/paas/c1f3a7e2/v2/client";
/// PoW / 签名头的应用标识（官方 bundle 常量 `cur`）。
const APP_ID: &str = "zcode";
/// PoW 难度：SHA-256 摘要的前导零比特数（bundle `i7i = 8`）。
const POW_BITS_FULL_BYTES: usize = 1;
/// 业务签名 nonce：16 随机字节的 hex。
const NONCE_BYTES: usize = 16;
/// PoW nonce：12 随机字节的 hex。
const POW_NONCE_BYTES: usize = 12;
const KDF_SALT: &[u8] = b"WD_CLIENT_SIGN_KDF_SALT";
const KDF_INFO_HMAC: &[u8] = b"getSignKey_hmac";
const KDF_INFO_ED25519: &[u8] = b"ed25519_priv";
const HANDSHAKE_METHOD: &str = "get_sign_key";
const HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// 401 回执里表示「签名被拒、可重握手」的两个业务 reason（bundle `Jzi`/`Kzi`）。
const VERIFY_SIGNATURE_INVALID: &str = "VERIFY_SIGNATURE_INVALID";
const VERIFY_APIKEY_EXPIRED: &str = "VERIFY_APIKEY_EXPIRED";

/// 出现在上游请求头上的签名头名（也用于清洗入站伪造值）。
pub const SIGNING_HEADER_NAMES: &[&str] = &[
    "x-client-ts",
    "x-client-version",
    "x-client-sig",
    "x-client-nonce",
    "x-app-id",
    "x-client-pow",
    "x-client-sign-verified",
];

type HmacSha256 = Hmac<Sha256>;

/* ---------- 状态 ---------- */

/// 单个 `(origin, credential)` 的签名状态。锁只护小字段的读写，不跨 await。
#[derive(Default)]
struct SignerState {
    signing_key: Option<SigningKey>,
    bypass: bool,
    /// 握手期间发生失效（401 VERIFY 后 invalidate）会递增；落盘前比对，
    /// 避免把已作废的钥匙写回缓存。
    epoch: u64,
}

static STATES: OnceLock<Mutex<HashMap<String, Arc<Mutex<SignerState>>>>> = OnceLock::new();

fn states() -> &'static Mutex<HashMap<String, Arc<Mutex<SignerState>>>> {
    STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn state_key(origin: &str, credential: &str) -> String {
    format!("{origin}\n{credential}")
}

fn state_for(origin: &str, credential: &str) -> Arc<Mutex<SignerState>> {
    let key = state_key(origin, credential);
    states()
        .lock()
        .map(|mut map| {
            map.entry(key)
                .or_insert_with(|| Arc::new(Mutex::new(SignerState::default())))
                .clone()
        })
        .unwrap_or_else(|_| Arc::new(Mutex::new(SignerState::default())))
}

/* ---------- 原语 ---------- */

fn hkdf_sha256(secret: &str, info: &[u8]) -> Result<[u8; 32], String> {
    let hk = Hkdf::<Sha256>::new(Some(KDF_SALT), secret.as_bytes());
    let mut okm = [0u8; 32];
    hk.expand(info, &mut okm)
        .map_err(|error| format!("HKDF 展开失败：{error}"))?;
    Ok(okm)
}

fn random_hex(byte_count: usize) -> String {
    let mut bytes = vec![0u8; byte_count];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

/// 拆 `id.secret` 形态的 Coding Plan Key。只有恰好一个点号才算可签名凭据
/// （官方对旧式单段 Key 直接硬抛，这里按 fail-open 处理成「不签名」）。
pub fn parse_credential(credential: &str) -> Option<(String, String)> {
    let credential = credential.trim();
    let dot = credential.find('.')?;
    if credential.rfind('.') != Some(dot) {
        return None;
    }
    let id = &credential[..dot];
    let secret = &credential[dot + 1..];
    if id.trim().is_empty() || secret.trim().is_empty() {
        return None;
    }
    Some((id.to_string(), secret.to_string()))
}

/// 握手签名：`get_sign_key\n{id}\n{ts}\n{nonce}` 的 HMAC-SHA256（base64）。
fn handshake_signature(
    secret: &str,
    api_key_id: &str,
    ts: &str,
    nonce: &str,
) -> Result<String, String> {
    let bits = hkdf_sha256(secret, KDF_INFO_HMAC)?;
    let mut mac =
        HmacSha256::new_from_slice(&bits).map_err(|error| format!("HMAC 密钥导入失败：{error}"))?;
    mac.update(format!("{HANDSHAKE_METHOD}\n{api_key_id}\n{ts}\n{nonce}").as_bytes());
    Ok(b64(&mac.finalize().into_bytes()))
}

/// Ed25519 pkcs8(v1) 私钥 DER 固定为 48 字节：16 字节算法头 + 32 字节种子
/// （握手回执实测长度正是 48；不引 pkcs8 crate，按固定布局直接取种子）。
const ED25519_PKCS8_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];

/// 解密 `privateCipher` → Ed25519 签名私钥（pkcs8）。
fn decrypt_signing_key(
    api_key_id: &str,
    secret: &str,
    private_cipher: &str,
) -> Result<SigningKey, String> {
    use aes_gcm::aead::{generic_array::GenericArray, Aead, KeyInit, Payload};
    use aes_gcm::Aes256Gcm;
    let cipher_bytes = base64::engine::general_purpose::STANDARD
        .decode(private_cipher)
        .map_err(|error| format!("privateCipher 不是合法 base64：{error}"))?;
    // 12 字节 IV + 至少 16 字节 GCM tag
    if cipher_bytes.len() <= 12 + 16 {
        return Err("privateCipher 过短".into());
    }
    let aes_bits = hkdf_sha256(secret, KDF_INFO_ED25519)?;
    let cipher = Aes256Gcm::new_from_slice(&aes_bits)
        .map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    let nonce = GenericArray::from_slice(&cipher_bytes[..12]);
    let plain = cipher
        .decrypt(
            nonce,
            Payload {
                msg: &cipher_bytes[12..],
                aad: api_key_id.as_bytes(),
            },
        )
        .map_err(|_| "privateCipher AES-GCM 解密失败（凭据或算法参数不符）".to_string())?;
    let plain_text = String::from_utf8(plain).map_err(|_| "解密明文不是 UTF-8".to_string())?;
    let pkcs8 = base64::engine::general_purpose::STANDARD
        .decode(plain_text.trim())
        .map_err(|error| format!("解密明文不是 base64 私钥：{error}"))?;
    if pkcs8.len() != 48 || pkcs8[..16] != ED25519_PKCS8_PREFIX {
        return Err("Ed25519 pkcs8 私钥布局不符（预期 48 字节 v1 形态）".into());
    }
    let seed: [u8; 32] = pkcs8[16..]
        .try_into()
        .map_err(|_| "Ed25519 种子长度不符".to_string())?;
    Ok(SigningKey::from_bytes(&seed))
}

/// 业务签名：`{id}\n{ts}\n{version}\n{sessionId}\n{nonce}` 的 Ed25519（base64）。
fn business_signature(
    key: &SigningKey,
    api_key_id: &str,
    ts: &str,
    version: &str,
    session_id: &str,
    nonce: &str,
) -> String {
    let message = format!("{api_key_id}\n{ts}\n{version}\n{session_id}\n{nonce}");
    b64(&key.sign(message.as_bytes()).to_bytes())
}

/// PoW：找到使 sha256("{seed}\n{candidate}") 前导 8 bit 为零的 candidate。
/// 平均 ~256 次哈希，微秒级。
fn solve_proof_of_work(api_key_id: &str, session_id: &str, ts: &str) -> String {
    let seed_input = format!("{api_key_id}\n{APP_ID}\n{session_id}\n{ts}");
    let seed_digest = Sha256::digest(seed_input.as_bytes());
    let seed: String = seed_digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let seed = &seed[..32];
    let nonce = random_hex(POW_NONCE_BYTES);
    for counter in 0u32..=u32::MAX {
        let candidate = format!("{nonce}{counter:08x}");
        let digest = Sha256::digest(format!("{seed}\n{candidate}").as_bytes());
        if digest[..POW_BITS_FULL_BYTES].iter().all(|byte| *byte == 0) {
            return candidate;
        }
    }
    // 2^32 次全空的概率可忽略；到达这里说明上游改了难度参数
    unreachable!("PoW 在 2^32 计数内未解出（难度参数漂移？）")
}

/* ---------- 握手与签名 ---------- */

/// 签名握手客户端：走应用网络代理（与 zcode-proxy 转发同一理由：企业网里
/// z.ai 也只有经代理才通）。复用 `http::client_connect_timeout` 的代理缓存，
/// 设置页改代理后自动换新；不设总超时——PoW 求解与上游响应都可能拉长，
/// 只兜连接建立。
fn signing_client() -> reqwest::Client {
    crate::http::client_connect_timeout(10)
}

async fn perform_handshake(
    origin: &str,
    api_key_id: &str,
    secret: &str,
    credential: &str,
) -> Result<SigningKey, String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string());
    let nonce = random_hex(NONCE_BYTES);
    let sig = handshake_signature(secret, api_key_id, &ts, &nonce)?;
    let response = signing_client()
        .post(format!("{origin}{HANDSHAKE_PATH}"))
        .header("authorization", credential)
        .header("content-type", "application/json")
        .timeout(HANDSHAKE_TIMEOUT)
        .json(&serde_json::json!({ "apiKey": credential, "nonce": nonce, "sig": sig, "ts": ts }))
        .send()
        .await
        .map_err(|error| format!("握手请求失败：{error}"))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("握手 HTTP {}", response.status()));
    }
    let envelope: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("握手响应解析失败：{error}"))?;
    if envelope.get("code").and_then(serde_json::Value::as_i64) != Some(200) {
        return Err(format!(
            "握手业务码非 200（code={:?} msg={:?}）",
            envelope.get("code"),
            envelope.get("msg").and_then(serde_json::Value::as_str),
        ));
    }
    let cipher = envelope
        .pointer("/data/privateCipher")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "握手回执缺 privateCipher".to_string())?;
    decrypt_signing_key(api_key_id, secret, cipher)
}

/// 签名头集合；None = 本请求不签名（bypass / 凭据形态不符 / 握手失败，fail-open）。
pub async fn signing_headers(
    origin: &str,
    credential: &str,
    session_id: &str,
    app_version: &str,
) -> Option<Vec<(&'static str, String)>> {
    let state = state_for(origin, credential);
    let (cached_key, bypass) = match state.lock() {
        Ok(state) => (state.signing_key.clone(), state.bypass),
        Err(_) => return None,
    };
    if bypass {
        return None;
    }
    let Some((api_key_id, secret)) = parse_credential(credential) else {
        log::debug!("zcode-signing：凭据无 id.secret 分隔，跳过签名");
        return None;
    };
    let key = match cached_key {
        Some(key) => key,
        None => {
            let epoch = match state.lock() {
                Ok(state) => state.epoch,
                Err(_) => 0,
            };
            match perform_handshake(origin, &api_key_id, &secret, credential).await {
                Ok(key) => {
                    if let Ok(mut state) = state.lock() {
                        // epoch 没变才落缓存：握手期间被 401 VERIFY 失效的钥匙不能写回
                        if state.epoch == epoch {
                            state.signing_key = Some(key.clone());
                        }
                    }
                    key
                }
                Err(error) => {
                    log::warn!("zcode-signing：握手失败，本请求未签名发送（{error}）");
                    return None;
                }
            }
        }
    };
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string());
    let nonce = random_hex(NONCE_BYTES);
    let pow = solve_proof_of_work(&api_key_id, session_id, &ts);
    let sig = business_signature(&key, &api_key_id, &ts, app_version, session_id, &nonce);
    Some(vec![
        ("X-Client-Ts", ts),
        ("X-Client-Version", app_version.to_string()),
        ("X-Client-Sig", sig),
        ("X-Session-Id", session_id.to_string()),
        ("X-Client-Nonce", nonce),
        ("X-App-Id", APP_ID.to_string()),
        ("X-Client-Pow", pow),
    ])
}

/// 401 回执是否为签名校验拒绝（可重握手重试的那类）。
pub fn is_verify_rejection(body: &str) -> bool {
    body.contains(VERIFY_SIGNATURE_INVALID) || body.contains(VERIFY_APIKEY_EXPIRED)
}

/// 丢弃缓存的签名私钥（401 VERIFY 后、重握手前调用）。
pub fn invalidate(origin: &str, credential: &str) {
    let state = state_for(origin, credential);
    if let Ok(mut guard) = state.lock() {
        guard.epoch += 1;
        guard.signing_key = None;
    };
}

/// 该凭据永久旁路签名（连续两次 401 VERIFY 后调用；进程内生效）。
pub fn set_bypass(origin: &str, credential: &str) {
    let state = state_for(origin, credential);
    if let Ok(mut state) = state.lock() {
        state.bypass = true;
        state.signing_key = None;
    }
    log::warn!("zcode-signing：连续两次签名被拒，本凭据已旁路签名（未签名直发）");
}

/* ---------- 测试 ---------- */

#[cfg(test)]
mod tests {
    use super::*;

    /// 与官方实现一致的握手消息模板（换行连接，不能用空格）。
    #[test]
    fn handshake_signature_matches_reference_vector() {
        // 参考向量由 Node WebCrypto 按 bundle 同款算法生成：
        // secret="s3cret", id="keyid001", ts="1791710996000", nonce=32 个 hex 字符
        let sig = handshake_signature(
            "s3cret",
            "keyid001",
            "1791710996000",
            "0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        assert_eq!(sig, "Gr0PluMRIuRgUYJNbaANNcC4DJolzudFx//AKX19WnE=");
        // KDF 双 info 的向量也钉住（防止 salt/info 常量被无意改动）
        assert_eq!(
            hex_of(&hkdf_sha256("s3cret", KDF_INFO_ED25519).unwrap()),
            "46374be4ea847f6e3c47b586c60e1778244fe21e0cf615457da4842430f78c9d"
        );
    }

    fn hex_of(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn credential_parsing_requires_single_dot() {
        assert_eq!(
            parse_credential("id123.secret456").map(|(id, secret)| (id, secret)),
            Some(("id123".into(), "secret456".into()))
        );
        // 单段 Key（旧式）/ 多点 / 空段：一律不签名（fail-open）
        assert!(parse_credential("singlepart").is_none());
        assert!(parse_credential("a.b.c").is_none());
        assert!(parse_credential(".secret").is_none());
        assert!(parse_credential("id.").is_none());
        assert!(parse_credential("").is_none());
    }

    /// 解密 → 签名 全链路：用测试侧 AES-GCM 加密一把已知私钥，喂给
    /// decrypt_signing_key，签名结果必须与直接用原私钥签名一致。
    #[test]
    fn private_cipher_roundtrip_and_business_signature() {
        use aes_gcm::aead::{generic_array::GenericArray, Aead, KeyInit, Payload};
        use aes_gcm::Aes256Gcm;

        let secret = "roundtrip-secret";
        let api_key_id = "rid000001";
        let key = SigningKey::from_bytes(&[7u8; 32]);
        // pkcs8(v1) DER：固定算法头 + 32 字节种子（与 decrypt 的固定布局互证）
        let mut pkcs8 = ED25519_PKCS8_PREFIX.to_vec();
        pkcs8.extend_from_slice(&[7u8; 32]);
        let plain = b64(&pkcs8);

        let aes_bits = hkdf_sha256(secret, KDF_INFO_ED25519).unwrap();
        let cipher = Aes256Gcm::new_from_slice(&aes_bits).unwrap();
        let mut iv = [0u8; 12];
        rand::rng().fill_bytes(&mut iv);
        let sealed = cipher
            .encrypt(
                GenericArray::from_slice(&iv),
                Payload {
                    msg: plain.as_bytes(),
                    aad: api_key_id.as_bytes(),
                },
            )
            .unwrap();
        let mut envelope = iv.to_vec();
        envelope.extend_from_slice(&sealed);
        let private_cipher = b64(&envelope);

        let decrypted = decrypt_signing_key(api_key_id, secret, &private_cipher).unwrap();
        let message =
            "rid000001\n1791710996000\n3.14.5\nsess-uuid\n0123456789abcdef0123456789abcdef";
        assert_eq!(
            decrypted.sign(message.as_bytes()).to_bytes(),
            key.sign(message.as_bytes()).to_bytes()
        );

        // aad（apiKeyId）不符必须解密失败
        assert!(decrypt_signing_key("other-id", secret, &private_cipher).is_err());
        // 密文过短
        assert!(decrypt_signing_key(api_key_id, secret, "AAAA").is_err());
    }

    /// PoW 解出的 candidate 必须真的满足前导 8 bit 为零，且形态为 nonce+counter。
    #[test]
    fn proof_of_work_solution_verifies() {
        let solution = solve_proof_of_work("keyid001", "session-uuid", "1791710996000");
        assert_eq!(solution.len(), POW_NONCE_BYTES * 2 + 8);
        // 重算验证（与 solve 内部同公式）
        let seed_input = format!("keyid001\n{APP_ID}\nsession-uuid\n1791710996000");
        let digest = Sha256::digest(seed_input.as_bytes());
        let seed_hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        let seed = &seed_hex[..32];
        let check = Sha256::digest(format!("{seed}\n{solution}").as_bytes());
        assert_eq!(check[0], 0, "PoW 解必须满足前导 8 bit 为零");
    }

    #[test]
    fn verify_rejection_detection() {
        assert!(is_verify_rejection(
            r#"{"error":{"reason":"VERIFY_SIGNATURE_INVALID"}}"#
        ));
        assert!(is_verify_rejection(r#"{"msg":"VERIFY_APIKEY_EXPIRED"}"#));
        assert!(!is_verify_rejection(r#"{"msg":"invalid api key"}"#));
        assert!(!is_verify_rejection(""));
    }
}
