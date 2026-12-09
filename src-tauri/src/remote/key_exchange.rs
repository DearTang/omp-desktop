//! 远程内容密钥交换：手机生成 AES 密钥，用桌面公钥封装后经 relay 转交。
//!
//! relay 只看见 RSA 公钥与密文，不参与内容解密。私钥只落桌面凭据目录。

use base64::Engine as _;
use rsa::pkcs8::{DecodePrivateKey, EncodePrivateKey, EncodePublicKey, LineEnding};
#[cfg(test)]
use rsa::pkcs8::DecodePublicKey;
#[cfg(test)]
use rsa::PublicKey;
use rsa::{Oaep, RsaPrivateKey};
use sha2::Sha256;
use tauri::{AppHandle, Manager};

use crate::file_storage::atomic_write_credential;

const KEY_FILE: &str = "remote-e2ee-private.pem";
const KEY_BITS: usize = 2048;

pub struct RemoteKeyPair {
    private_pem: String,
    public_pem: String,
}

impl RemoteKeyPair {
    pub fn load_or_create(app: &AppHandle) -> Result<Self, String> {
        let path = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("获取应用数据目录失败：{error}"))?
            .join(KEY_FILE);
        if let Ok(pem) = std::fs::read_to_string(&path) {
            if let Ok(pair) = Self::from_private_pem(&pem) {
                return Ok(pair);
            }
            log::warn!("远程内容密钥文件损坏，重新生成");
        }
        let pair = Self::generate()?;
        let pem = pair.private_pem.clone();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("创建远程密钥目录失败：{error}"))?;
        }
        atomic_write_credential(&path, pem.as_bytes())?;
        Ok(pair)
    }

    fn generate() -> Result<Self, String> {
        let mut rng = rand::rng();
        let private = RsaPrivateKey::new(&mut rng, KEY_BITS)
            .map_err(|error| format!("生成远程 RSA 密钥失败：{error}"))?;
        let public = private.to_public_key();
        let private_pem = private
            .to_pkcs8_pem(LineEnding::LF)
            .map_err(|error| format!("序列化远程私钥失败：{error}"))?
            .to_string();
        let public_pem = public
            .to_public_key_pem(LineEnding::LF)
            .map_err(|error| format!("序列化远程公钥失败：{error}"))?
            .to_string();
        Ok(Self {
            private_pem,
            public_pem,
        })
    }

    fn from_private_pem(pem: &str) -> Result<Self, String> {
        let private = RsaPrivateKey::from_pkcs8_pem(pem)
            .map_err(|error| format!("读取远程私钥失败：{error}"))?;
        let public_pem = private
            .to_public_key()
            .to_public_key_pem(LineEnding::LF)
            .map_err(|error| format!("派生远程公钥失败：{error}"))?
            .to_string();
        Ok(Self {
            private_pem: pem.to_string(),
            public_pem,
        })
    }

    pub fn public_pem(&self) -> &str {
        &self.public_pem
    }

    /// 手机端封装 16 字节内容密钥。任何持有公钥的人都能封装，但只有本机私钥能解。
    pub fn unwrap_secret(&self, encrypted_b64: &str) -> Result<String, String> {
        let private = RsaPrivateKey::from_pkcs8_pem(&self.private_pem)
            .map_err(|error| format!("读取远程私钥失败：{error}"))?;
        let sealed = base64::engine::general_purpose::STANDARD
            .decode(encrypted_b64.trim())
            .map_err(|error| format!("内容密钥密文非法：{error}"))?;
        let raw = private
            .decrypt(Oaep::<Sha256>::new(), &sealed)
            .map_err(|_| "内容密钥解封装失败".to_string())?;
        if raw.len() != 16 {
            return Err("内容密钥长度非法".into());
        }
        Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapped_secret_round_trip() {
        let pair = RemoteKeyPair::generate().unwrap();
        let secret = [7u8; 16];
        let public = PublicKey::from_public_key_pem(pair.public_pem()).unwrap();
        let mut rng = rand::rng();
        let sealed = public
            .encrypt(&mut rng, Oaep::<Sha256>::new(), &secret)
            .unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(sealed);
        let opened = pair.unwrap_secret(&encoded).unwrap();
        assert_eq!(
            opened,
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(secret)
        );
    }

    #[test]
    fn wrong_key_cannot_unwrap() {
        let pair = RemoteKeyPair::generate().unwrap();
        let other = RemoteKeyPair::generate().unwrap();
        let public = PublicKey::from_public_key_pem(pair.public_pem()).unwrap();
        let mut rng = rand::rng();
        let sealed = public
            .encrypt(&mut rng, Oaep::<Sha256>::new(), &[1u8; 16])
            .unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(sealed);
        assert!(other.unwrap_secret(&encoded).is_err());
    }
}
