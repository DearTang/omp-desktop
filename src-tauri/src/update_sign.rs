//! 更新包完整性校验：release 附带的 `SHA256SUMS` + ed25519 签名。
//!
//! 为什么需要：`app_update` 原来只校验 https、主机白名单与产物后缀。这三条挡得住
//! 前端被注入恶意链接，挡不住「发布账号被接管后往同一个 release 上传恶意安装包」——
//! 主机白名单放行的正是攻击者要用的那个主机。
//!
//! 信任锚是编进二进制的公钥 `update_pubkey.txt`：签名私钥只存在于发布机（或发布
//! CI 的 secret），仓库与 release 里都没有。篡改安装包就必须同时伪造签名，而
//! ed25519 在没有私钥的前提下做不到。
//!
//! 校验顺序固定为「先验签名，再比哈希」：签名无效时清单本身不可信，拿它比对哈希
//! 毫无意义（攻击者可以连同清单一起替换）。
//!
//! fail-closed：任何一步失败都不返回安装器路径，调用方删除已下载的临时文件。
//! 唯一例外是 debug 构建里清单抓取失败（404）——开发机对旧 release 调试更新流程
//! 时不该被锁死；release 构建没有这个降级。

use base64::Engine as _;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};

/// 发布公钥（base64，32 字节 raw ed25519）。换密钥必须同时发新版客户端。
const UPDATE_PUBLIC_KEY_B64: &str = include_str!("../update_pubkey.txt");

/// 校验清单签名。`signature_b64` 是对 **清单原始字节** 的 ed25519 签名。
pub(crate) fn verify_manifest_signature(manifest: &str, signature_b64: &str) -> Result<(), String> {
    verify_signature_with_key(UPDATE_PUBLIC_KEY_B64.trim(), manifest, signature_b64)
}

/// 校验安装包哈希与清单条目一致。
///
/// `asset_name` 取下载 URL 的最后一段（已 percent-decode）。清单里同一个文件名
/// 可能出现多次，取第一条；名字对不上时按「本平台后缀唯一项」兜底——Gitee 上的
/// 资产名可能被重命名过（空格/下划线），而清单是发布时生成的。
pub(crate) fn verify_asset_hash(
    asset_name: &str,
    actual_hex: &str,
    manifest: &str,
) -> Result<(), String> {
    let entries = parse_manifest(manifest);
    if entries.is_empty() {
        return Err("更新清单为空或格式不可识别，本次更新已中止".to_string());
    }
    let expected = entries
        .iter()
        .find(|entry| entry.1 == asset_name)
        .map(|entry| entry.0.as_str())
        .or_else(|| unique_suffix_match(&entries, asset_name))
        .ok_or_else(|| format!("更新清单里没有 {asset_name} 的摘要，本次更新已中止"))?;

    if !expected.eq_ignore_ascii_case(actual_hex.trim()) {
        return Err(format!(
            "更新包哈希与清单不符（清单 {}，实际 {}），本次更新已中止",
            expected, actual_hex
        ));
    }
    Ok(())
}

/// 安装包 SHA-256（十六进制小写）。生产路径用流式 `Sha256`，这里只服务测试。
#[cfg(test)]
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 独立的签名校验（测试与组合校验共用）。
pub(crate) fn verify_signature_with_key(
    public_key_b64: &str,
    manifest: &str,
    signature_b64: &str,
) -> Result<(), String> {
    let key_bytes = base64::engine::general_purpose::STANDARD
        .decode(public_key_b64.trim())
        .map_err(|_| "内置更新公钥不是合法 base64".to_string())?;
    let key_array: [u8; 32] = key_bytes
        .try_into()
        .map_err(|_| "内置更新公钥长度不是 32 字节".to_string())?;
    let key = VerifyingKey::from_bytes(&key_array)
        .map_err(|error| format!("内置更新公钥无效：{error}"))?;

    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(signature_b64.trim())
        .map_err(|_| "更新清单签名不是合法 base64，本次更新已中止".to_string())?;
    let signature = Signature::from_slice(&sig_bytes)
        .map_err(|_| "更新清单签名长度不是 64 字节，本次更新已中止".to_string())?;

    key.verify(manifest.as_bytes(), &signature)
        .map_err(|_| "更新清单签名无效，本次更新已中止".to_string())
}

/// 解析 `sha256sum` 格式：`<64 位十六进制><空白><文件名>`，忽略空行与 `#` 注释。
///
/// 不能按空白切分两段：文件名里允许空格（Gitee 资产名形如
/// `OMP Desktop_2.3.1_x64-setup.exe`），切分会把名字截成第一段。
fn parse_manifest(manifest: &str) -> Vec<(String, String)> {
    manifest
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                return None;
            }
            let hash = trimmed.get(..64)?;
            if !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            let name = trimmed[64..]
                .trim_start_matches(char::is_whitespace)
                .trim_start_matches('*');
            if name.is_empty() {
                return None;
            }
            Some((hash.to_ascii_lowercase(), name.to_string()))
        })
        .collect()
}

/// 名字对不上时的兜底：清单里**唯一**一个与本平台产物同名分支/后缀的条目。
///
/// 返回 None 表示「零个或多个」，两种情况都不该猜——宁可拒绝更新。
fn unique_suffix_match<'a>(entries: &'a [(String, String)], asset_name: &str) -> Option<&'a str> {
    let lower = asset_name.to_ascii_lowercase();
    let suffix = if lower.ends_with(".exe") {
        ".exe"
    } else if lower.ends_with(".deb") {
        ".deb"
    } else {
        return None;
    };
    let matched: Vec<&(String, String)> = entries
        .iter()
        .filter(|entry| entry.1.to_ascii_lowercase().ends_with(suffix))
        .collect();
    if matched.len() == 1 {
        Some(matched[0].0.as_str())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    const TEST_SEED: [u8; 32] = [7u8; 32];

    fn sign(manifest: &str) -> (String, String) {
        let signing_key = SigningKey::from_bytes(&TEST_SEED);
        let public_key = base64::engine::general_purpose::STANDARD
            .encode(signing_key.verifying_key().to_bytes());
        let signature = base64::engine::general_purpose::STANDARD
            .encode(signing_key.sign(manifest.as_bytes()).to_bytes());
        (public_key, signature)
    }

    fn manifest_for(name: &str, bytes: &[u8]) -> String {
        format!("{}  {}\n", sha256_hex(bytes), name)
    }

    #[test]
    fn accepts_matching_signature_and_hash() {
        let payload = b"installer-bytes";
        let manifest = manifest_for("OMP Desktop_2.3.1_x64-setup.exe", payload);
        let (public_key, signature) = sign(&manifest);

        verify_signature_with_key(&public_key, &manifest, &signature).expect("签名应通过");
        verify_asset_hash(
            "OMP Desktop_2.3.1_x64-setup.exe",
            &sha256_hex(payload),
            &manifest,
        )
        .expect("哈希应通过");
    }

    #[test]
    fn rejects_tampered_payload() {
        let manifest = manifest_for("OMP Desktop_2.3.1_x64-setup.exe", b"good");
        verify_asset_hash(
            "OMP Desktop_2.3.1_x64-setup.exe",
            &sha256_hex(b"evil"),
            &manifest,
        )
        .expect_err("被篡改的安装包必须拒绝");
    }

    #[test]
    fn rejects_tampered_manifest() {
        let manifest = manifest_for("OMP Desktop_2.3.1_x64-setup.exe", b"good");
        let (public_key, signature) = sign(&manifest);
        let tampered = manifest.replace(&sha256_hex(b"good"), &sha256_hex(b"evil"));

        verify_signature_with_key(&public_key, &tampered, &signature)
            .expect_err("清单被改后签名必须失效");
    }

    #[test]
    fn rejects_missing_entry() {
        // 清单里只有另一个平台的产物：本平台后缀没有候选，不能猜
        let manifest = manifest_for("some-package_2.3.1_amd64.deb", b"good");
        verify_asset_hash("other-setup.exe", &sha256_hex(b"good"), &manifest)
            .expect_err("清单没有本平台条目时必须拒绝");
    }

    #[test]
    fn suffix_fallback_needs_unique_match() {
        let payload = b"installer";
        let manifest = format!(
            "{}  renamed-a.exe\n{}  renamed-b.exe\n",
            sha256_hex(b"a"),
            sha256_hex(b"b")
        );
        assert!(unique_suffix_match(&parse_manifest(&manifest), "unknown.exe").is_none());
        let single = format!("{}  renamed.exe\n", sha256_hex(payload));
        let expected = sha256_hex(payload);
        assert_eq!(
            unique_suffix_match(&parse_manifest(&single), "unknown.exe"),
            Some(expected.as_str())
        );
    }
}
