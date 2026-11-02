//! 共享模型配置的加解密与合并。
//!
//! ## 为什么客户端加密
//!
//! 同步的前提是把完整 providers（含明文 API Key）送到中转服务。让 relay
//! 存明文意味着「拿到服务器硬盘 / 管理员权限」就等于拿到全部供应商密钥。
//! 客户端加密后 relay 只存一段看不懂的密文，它被攻破的后果从「密钥泄露」
//! 降级为「知道某组配置有多大、什么时候更新过」。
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
//!   因此「数据已损坏」与「密钥不对」都能被发现，不会把坏数据当合法配置写进
//!   models.yml。
//! - **格式**：`base64(salt(16) || nonce(12) || ciphertext+tag)`。
//!   salt 与 nonce 每次随机，随密文一起存放——它们不需要保密，只需要唯一。
//!   同一个口令推两次得到完全不同的密文，观察者无法判断「配置有没有变」。
//!
//! ## 为什么载荷走原始 YAML 子树而不是类型化结构
//!
//! `CustomProviderEntry` 只描述桌面端托管的那几个键（见 `models.rs` 的
//! `MANAGED_*_KEYS`），没有 flatten 兜底：`cost` / `compat` / 用户手写的
//! 任何键在读进 Rust 的那一刻就被丢掉。现有实现靠「写回时从磁盘 existing
//! 映射里过滤非托管键」保住它们（`provider_to_mapping`），而同步一旦经过
//! 类型化结构就绕过那条路径——A 机推、B 机拉之后，B 机上所有手写键会被
//! 静默抹平。
//!
//! 因此推送侧取 `read_root()` 的 `providers` 子树原样转 JSON，拉取侧解密后
//! 转回 YAML 按 id 合并，全程不碰 `CustomProviderEntry`。

use aes_gcm::aead::{generic_array::GenericArray, Aead, KeyInit};
use aes_gcm::Aes256Gcm;
use base64::Engine as _;
use rand::RngCore;
use serde_json::Value;
use serde_yaml::Value as Yaml;

use crate::models::{self, with_models_write};

/// scrypt 参数。与 relay 的 `enroll-keys.mjs` 对齐（同族同参）。
///
/// N=2^15 是「一次派生约几十毫秒」的量级：同步不频繁，用户可以等；
/// 再大一倍会让每次推送/拉取都被用户感知为卡顿。
const SCRYPT_LOG_N: u8 = 15;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;

const SALT_BYTES: usize = 16;
const NONCE_BYTES: usize = 12;
const KEY_BYTES: usize = 32;

/// 密钥不匹配或数据损坏时给用户的统一文案。
///
/// 两种原因在界面上无法区分（GCM 认证失败同时覆盖「密钥错」与「被篡改」），
/// 合成一句比拆成两句更诚实——拆开只会让用户猜该改哪一个。
pub const DECRYPT_FAILED: &str = "同步密钥不匹配或数据已损坏";

/// 口令 → 32 字节 AES 密钥。
fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; KEY_BYTES], String> {
    let params = scrypt::Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, KEY_BYTES)
        .map_err(|error| format!("scrypt 参数非法：{error}"))?;
    let mut key = [0u8; KEY_BYTES];
    scrypt::scrypt(passphrase.as_bytes(), salt, &params, &mut key)
        .map_err(|error| format!("密钥派生失败：{error}"))?;
    Ok(key)
}

fn b64_encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|error| format!("配置内容不是合法 base64：{error}"))
}

/// YAML → JSON。跨格式只在这一个方向需要一个显式转换（推送时用）。
fn to_json(node: &Yaml) -> Result<Value, String> {
    serde_json::to_value(node).map_err(|error| format!("配置转 JSON 失败：{error}"))
}

/// JSON → YAML。拉取到的密文解密后是 JSON，合并目标 `read_root()` 是 YAML，
/// 在这一步转过去，之后全程复用 `models.rs` 现成的 YAML 助手与 guard。
fn to_yaml(node: &Value) -> Result<Yaml, String> {
    serde_yaml::to_value(node).map_err(|error| format!("配置转 YAML 失败：{error}"))
}

/// 把 models.yml 的 `providers` 子树加密成一段 base64。
///
/// 取的是**磁盘真相**（调用方传 `read_root()` 的结果），不是前端缓存：
/// 缓存可能滞后于用户刚在别处做的修改，推一份旧配置上去会让别的机器回退。
pub fn encrypt_providers(root: &Yaml, passphrase: &str) -> Result<String, String> {
    let providers = root
        .get("providers")
        .ok_or_else(|| "models.yml 缺少 providers 节点".to_string())?;
    // 没有配置时推一个空对象而不是报错：新组的第一台机器可能还没配任何供应商，
    // 那也是「共享配置的当前状态」，别的机器拉到空清单即可。
    let plain = serde_json::to_vec(&to_json(providers)?)
        .map_err(|error| format!("配置序列化失败：{error}"))?;

    let mut salt = [0u8; SALT_BYTES];
    rand::thread_rng().fill_bytes(&mut salt);
    let mut nonce = [0u8; NONCE_BYTES];
    rand::thread_rng().fill_bytes(&mut nonce);

    let key = derive_key(passphrase, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    let sealed = cipher
        .encrypt(GenericArray::from_slice(&nonce), plain.as_ref())
        .map_err(|_| "配置加密失败".to_string())?;

    let mut out = Vec::with_capacity(SALT_BYTES + NONCE_BYTES + sealed.len());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(b64_encode(&out))
}

/// 解密一段 base64 → `providers` 子树（YAML 值，可直接合并）。
pub fn decrypt_providers(payload: &str, passphrase: &str) -> Result<Yaml, String> {
    let raw = b64_decode(payload)?;
    if raw.len() <= SALT_BYTES + NONCE_BYTES {
        return Err(DECRYPT_FAILED.into());
    }
    let (salt, rest) = raw.split_at(SALT_BYTES);
    let (nonce, sealed) = rest.split_at(NONCE_BYTES);

    let key = derive_key(passphrase, salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| format!("AES 密钥导入失败：{error}"))?;
    let plain = cipher
        .decrypt(GenericArray::from_slice(nonce), sealed)
        .map_err(|_| DECRYPT_FAILED.to_string())?;
    let json: Value =
        serde_json::from_slice(&plain).map_err(|error| format!("解密后的配置不是合法 JSON：{error}"))?;
    to_yaml(&json)
}

/// 把拉到的 `providers` 子树按 id 合并进本机 root。
///
/// ## 按 provider 段整体替换，而不是按模型逐个合并
///
/// 逐个合并要复刻 `provider_to_mapping` 的非托管键过滤逻辑（约 30 行），
/// 且同一 provider 内会出现「A 机的模型 + B 机的模型」混合状态，之后每次
/// 推送都把混合体推上去，越来越难推理当前共享配置到底是什么。整体替换的
/// 结果可预测：合并后该 provider 与推送方那份逐字节等价。
///
/// 代价：若本机在该 provider 下手写过 `compat` / `cost` 而推送方那份没有，
/// 替换会抹掉它。只影响「上次同步后本机又手改了该 provider」这一种情况。
fn merge_providers_into_root(root: &mut Yaml, providers: &Yaml) -> Result<usize, String> {
    let incoming = providers
        .as_mapping()
        .ok_or_else(|| "共享配置的 providers 节点不是映射".to_string())?;
    let root_map = root
        .as_mapping_mut()
        .ok_or_else(|| "models.yml 根节点不是映射".to_string())?;
    let entry = root_map
        .entry(models::key("providers"))
        .or_insert(Yaml::Mapping(Default::default()));
    let target = entry
        .as_mapping_mut()
        .ok_or_else(|| "models.yml 的 providers 节点不是映射".to_string())?;

    let mut merged = 0usize;
    for (id, node) in incoming {
        if !node.is_mapping() {
            continue;
        }
        target.insert(id.clone(), node.clone());
        merged += 1;
    }
    Ok(merged)
}

/// 对合并后的 providers 跑一遍 guard。只补缺失，不覆盖用户显式值。
///
/// 直接复用 `models.rs` 里正常写路径用的那两个函数，避免同一件事有第二套实现。
/// 推送方那份可能是老版本桌面端写的，缺 minimax 恒等 effort map 或缺 deepseek
/// 的 think 防护；不补就会把一份「结构合法但会被 omp 拒」的配置写进 models.yml。
fn heal_guards(root: &mut Yaml) {
    let Some(providers) = root
        .get_mut(models::key("providers"))
        .and_then(Yaml::as_mapping_mut)
    else {
        return;
    };
    for (provider_key, node) in providers.iter_mut() {
        let provider_id = provider_key.as_str().unwrap_or_default().to_string();
        let Some(models) = node.get_mut(models::key("models")).and_then(Yaml::as_sequence_mut) else {
            continue;
        };
        for model in models.iter_mut() {
            let Some(map) = model.as_mapping_mut() else { continue };
            let id = models::as_str(map.get(models::key("id")));
            if id.is_empty() {
                continue;
            }
            models::ensure_minimax_effort_guard(&provider_id, &id, map);
            models::ensure_dsml_think_guard(&id, map);
        }
    }
}

/// 拉取落地：解密 → 合并 → 原子写盘。
///
/// 返回实际写入的 provider 数。写盘走 `with_models_write` + `write_root`
/// （0600 原子写），与 UI 保存、导入、启动修复是同一条路径——models.yml
/// 里存着全部供应商明文 Key，不允许有第二条写入口。
pub fn apply_remote_models(payload: &str, passphrase: &str) -> Result<usize, String> {
    let providers = decrypt_providers(payload, passphrase)?;
    with_models_write(|| {
        let mut root = models::read_root()?;
        let merged = merge_providers_into_root(&mut root, &providers)?;
        heal_guards(&mut root);
        if merged > 0 {
            models::write_root(&root)?;
        }
        Ok(merged)
    })
}

/// 推送准备：读盘 → 加密。
pub fn build_push_payload(passphrase: &str) -> Result<String, String> {
    let root = models::read_root()?;
    encrypt_providers(&root, passphrase)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_yaml::from_str as yaml;

    /// 一份带手写键的 providers：`cost` 与 `compat` 都不在托管键里。
    fn sample_root() -> Yaml {
        yaml(
            r#"
providers:
  my-gateway:
    baseUrl: https://gw.example.com/v1
    apiKey: sk-secret-key
    api: openai-completions
    models:
      - id: deepseek-v4.1-flash
        alias: deepseek-v4.1-flash
        contextWindow: 131072
        maxTokens: 8192
        cost: 0.14
        compat:
          streamMarkupHealingPattern: dsml
          extraBody: keep-me
"#,
        )
        .unwrap()
    }

    /// 加解密往返：明文必须逐字节回来。
    #[test]
    fn encrypt_decrypt_round_trip() {
        let root = sample_root();
        let payload = encrypt_providers(&root, "correct horse battery staple").unwrap();
        // decrypt 返回的是 providers 子树本身，不是包着一层 {providers: …} 的 root
        let back = decrypt_providers(&payload, "correct horse battery staple").unwrap();
        assert_eq!(back, *root.get("providers").unwrap());
    }

    /// 口令错一个字符就解不开：GCM 认证失败，且文案统一。
    #[test]
    fn wrong_passphrase_is_rejected() {
        let root = sample_root();
        let payload = encrypt_providers(&root, "passphrase-a").unwrap();
        let error = decrypt_providers(&payload, "passphrase-b").unwrap_err();
        assert_eq!(error, DECRYPT_FAILED);
    }

    /// 密文里不能出现明文 apiKey 或 baseUrl。
    ///
    /// 这是本方案的安全前提：relay 只存密文，它被攻破不该等于密钥泄露。
    /// 断言走解码后的字节而不是字符串包含——base64 之后明文片段不会以
    /// 可读形式出现，但若加密形同虚设（比如只做了 base64），这里会立刻红。
    #[test]
    fn ciphertext_contains_no_plaintext_secrets() {
        let root = sample_root();
        let payload = encrypt_providers(&root, "passphrase-a").unwrap();
        assert!(!payload.contains("sk-secret-key"), "密文里出现了明文 apiKey");
        assert!(!payload.contains("gw.example.com"), "密文里出现了明文 baseUrl");
        // 解出来也不该是原文本身
        let raw = b64_decode(&payload).unwrap();
        let text = String::from_utf8_lossy(&raw);
        assert!(!text.contains("sk-secret-key"));
        assert!(!text.contains("gw.example.com"));
    }

    /// 同一个口令推两次得到不同密文：salt 与 nonce 都随机，
    /// 观察者无法判断「配置有没有变」。
    #[test]
    fn same_plaintext_yields_different_ciphertext() {
        let root = sample_root();
        let a = encrypt_providers(&root, "same-pass").unwrap();
        let b = encrypt_providers(&root, "same-pass").unwrap();
        assert_ne!(a, b, "两次加密结果相同说明 salt/nonce 没随机化");
        // 但两次都能解回同一份
        assert_eq!(
            decrypt_providers(&a, "same-pass").unwrap(),
            decrypt_providers(&b, "same-pass").unwrap()
        );
    }

    /// 被篡改一个字节就解不开：GCM 自带认证，不把坏数据当合法配置。
    #[test]
    fn tampered_ciphertext_is_rejected() {
        let root = sample_root();
        let payload = encrypt_providers(&root, "passphrase-a").unwrap();
        let mut raw = b64_decode(&payload).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xff;
        let broken = b64_encode(&raw);
        let error = decrypt_providers(&broken, "passphrase-a").unwrap_err();
        assert_eq!(error, DECRYPT_FAILED);
    }

    /// 过短 / 非 base64 的 payload 走同一条失败路径，不当成「空配置」。
    #[test]
    fn malformed_payload_is_rejected() {
        assert!(decrypt_providers("", "k").is_err());
        assert!(decrypt_providers("!!!not-base64!!!", "k").is_err());
        // 只有 salt+nonce、没有密文
        let mut raw = vec![0u8; SALT_BYTES + NONCE_BYTES];
        raw[0] = 1;
        assert!(decrypt_providers(&b64_encode(&raw), "k").is_err());
    }

    /// 按 id 整体替换：推送方那份覆盖本机同名 provider，本机独有项保留。
    #[test]
    fn merge_replaces_by_id_and_keeps_local_only() {
        let mut root = yaml(
            r#"
providers:
  shared:
    baseUrl: https://old.example.com
    apiKey: old-key
  local-only:
    baseUrl: https://local.example.com
    apiKey: local-key
"#,
        )
        .unwrap();
        let incoming = yaml(
            r#"
shared:
  baseUrl: https://new.example.com
  apiKey: new-key
  models:
    - id: m1
      alias: m1
"#,
        )
        .unwrap();
        let merged = merge_providers_into_root(&mut root, &incoming).unwrap();
        assert_eq!(merged, 1);
        let providers = root.get("providers").unwrap().as_mapping().unwrap();
        // 同名段被整体替换：不是把 models 塞进旧段
        let shared = providers.get(models::key("shared")).unwrap();
        assert_eq!(shared.get("baseUrl").and_then(Yaml::as_str), Some("https://new.example.com"));
        assert!(shared.get("models").is_some(), "替换后应带上推送方的 models");
        // 本机独有项保留：合并语义不是全量替换
        assert!(providers.get(models::key("local-only")).is_some());
    }

    /// 合并后重跑 guard：老版本桌面端推上来的缺映射配置要能被补上。
    ///
    /// 不补的后果是「结构合法但会被 omp 拒」的配置写进 models.yml——
    /// minimax 的线值 adaptive 会让 8 个模型全部 400。
    #[test]
    fn merge_heals_guards_on_pulled_config() {
        let mut root = yaml(
            r#"
providers:
  minimax:
    baseUrl: https://api.minimaxi.com/anthropic
    apiKey: k
    models:
      - id: MiniMax-M3
        alias: MiniMax-M3
"#,
        )
        .unwrap();
        heal_guards(&mut root);
        let models = root
            .get("providers")
            .unwrap()
            .get("minimax")
            .unwrap()
            .get("models")
            .unwrap()
            .as_sequence()
            .unwrap();
        let effort = models[0]
            .get("compat")
            .and_then(Yaml::as_mapping)
            .and_then(|compat| compat.get("reasoningEffortMap"))
            .and_then(Yaml::as_mapping)
            .expect("合并后应补上 minimax 恒等映射");
        assert_eq!(effort.get("high").and_then(Yaml::as_str), Some("high"));

        let mut deepseek_root = yaml(
            r#"
providers:
  gw:
    baseUrl: https://gw.example.com
    apiKey: k
    models:
      - id: deepseek-v4.1-flash
        alias: deepseek-v4.1-flash
"#,
        )
        .unwrap();
        heal_guards(&mut deepseek_root);
        let model = &deepseek_root
            .get("providers")
            .unwrap()
            .get("gw")
            .unwrap()
            .get("models")
            .unwrap()
            .as_sequence()
            .unwrap()[0];
        assert_eq!(
            model
                .get("compat")
                .and_then(Yaml::as_mapping)
                .and_then(|compat| compat.get("streamMarkupHealingPattern"))
                .and_then(Yaml::as_str),
            Some("thinking")
        );
    }

    /// 用户显式写过的映射不被 guard 覆盖：补丁只填缺失。
    #[test]
    fn heal_guards_respects_explicit_values() {
        let mut root = yaml(
            r#"
providers:
  minimax:
    baseUrl: https://api.minimaxi.com/anthropic
    apiKey: k
    models:
      - id: MiniMax-M3
        alias: MiniMax-M3
        compat:
          reasoningEffortMap:
            high: max
"#,
        )
        .unwrap();
        heal_guards(&mut root);
        let model = &root
            .get("providers")
            .unwrap()
            .get("minimax")
            .unwrap()
            .get("models")
            .unwrap()
            .as_sequence()
            .unwrap()[0];
        let effort = model
            .get("compat")
            .and_then(Yaml::as_mapping)
            .and_then(|compat| compat.get("reasoningEffortMap"))
            .and_then(Yaml::as_mapping)
            .unwrap();
        assert_eq!(effort.get("high").and_then(Yaml::as_str), Some("max"), "用户显式值不能被覆盖");
        assert!(effort.get("low").is_none(), "不该混入恒等档位");
    }

    /// 非映射的 providers 节点要被拒，而不是把坏数据写进 models.yml。
    #[test]
    fn merge_rejects_non_mapping_providers() {
        let mut root = yaml("providers: 42").unwrap();
        let incoming = yaml("shared: {}").unwrap();
        assert!(merge_providers_into_root(&mut root, &incoming).is_err());
    }
}
