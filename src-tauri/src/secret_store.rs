//! 敏感字段的落盘加密（Windows DPAPI）。
//!
//! # 为什么用 DPAPI
//!
//! `quota-sources.json` 落在用户目录里，会被备份软件、网盘同步、以及批量偷
//! 配置文件的恶意软件整体带走。API Key / 密码这类凭据明文躺在里面等于把
//! 钥匙放在门口。DPAPI（`CryptProtectData`）把加密密钥绑到**当前 Windows
//! 用户账户**：文件被单独复制走后离线解不开——解密需要该用户的 master key，
//! 而它要用户登录态才存在。Chrome、VS Code 存本机密码都是这条路。
//!
//! # 威胁边界（明说）
//!
//! - 防住：配置文件**被单独盗走**后的离线利用。
//! - 防不住：攻击者已在本机以同一用户身份运行代码（可以直接调
//!   `CryptUnprotectData`，或干脆读应用内存 / 挂键盘钩子）。那是端侧恶意
//!   软件的通用威胁，任何本机静态存储方案都防不住，只能靠系统加固。
//!
//! # 存储格式
//!
//! 值写成 `dpapi:v1:<base64>`。前缀带版本号，将来换算法（如迁移到
//! `CryptProtectData` 之外的方案）时按前缀分发、平滑过渡，不会出现
//! 「新旧密文混在一份数据里分不清」。
//!
//! 非 Windows 平台**保持明文**：产品主力发 Windows 包，Linux/macOS 没有
//! 等价的零交互用户级密钥库（keyring 要起 agent，口令派生要用户每次输），
//! 为次要平台引入交互成本不值。`protect` 在非 Windows 上原样返回，调用方
//! 无需分平台写两套逻辑。

use base64::Engine as _;

/// 落盘值的算法标记前缀。
const PREFIX: &str = "dpapi:v1:";

/// 加密一段明文，返回带前缀的落盘形态。
///
/// 空串原样返回（「没设密码」不该产出一个密文占位符，否则前端回显时
/// 会把空密码显示成一串乱码）。已是密文形态的值也原样返回——调用方
/// （`save_sources`）在整表读-改-写时可能把解密前的旧值又写回来，
/// 这里幂等，避免二次加密。
pub fn protect(plain: &str) -> String {
    if plain.is_empty() || is_protected(plain) {
        return plain.to_string();
    }
    match dpapi_protect(plain.as_bytes()) {
        Some(cipher) => format!(
            "{PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode(cipher)
        ),
        // DPAPI 失败不拦保存：把保存整个拦下会让用户「改不了任何配置」，
        // 比密码落明文更糟。留日志供排障。
        None => {
            log::warn!("DPAPI 加密失败，该字段将以明文落盘");
            plain.to_string()
        }
    }
}

/// 解密带前缀的落盘值。
///
/// **无前缀 = 明文**，原样返回（兼容迁移前的旧配置与加密失败回落值）。
/// 带前缀但解不开（换机器 / 重装系统导致 master key 不在）返回 `Err`：
/// 调用方置空让用户重填——把密文当密码发出去，登录必然失败且报
/// 「密码错误」，用户会去改一个本来没错的密码。
pub fn unprotect(stored: &str) -> Result<String, String> {
    let Some(cipher_b64) = stored.strip_prefix(PREFIX) else {
        return Ok(stored.to_string());
    };
    let cipher = base64::engine::general_purpose::STANDARD
        .decode(cipher_b64)
        .map_err(|error| format!("密文 base64 损坏：{error}"))?;
    let plain = dpapi_unprotect(&cipher)
        .ok_or_else(|| "解密失败（密文可能是在别的机器或系统上加密的）".to_string())?;
    String::from_utf8(plain).map_err(|_| "解密结果不是合法 UTF-8".to_string())
}

/// 这个平台能不能真正加密（决定明文迁移要不要落盘）。
pub fn supports_encryption() -> bool {
    cfg!(windows)
}

/// 这个值是不是已经加密过的形态。
pub fn is_protected(value: &str) -> bool {
    value.starts_with(PREFIX)
}

/* ---------- 平台实现 ---------- */

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    // 输入 blob 指向调用方的缓冲；输出 blob 由系统分配、调用方 LocalFree。
    // 不用 LocalAlloc 造输入：绕开一次分配与释放。
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(), // 描述串：不落（会进密文头，无用处）
            std::ptr::null(), // 附加熵：不设（跨版本稳定优先于加盐）
            std::ptr::null(),
            std::ptr::null(), // 提示结构：服务进程里也不能弹 UI
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return None;
    }
    // SAFETY: ok != 0 时系统保证 pbData 指向 cbData 字节的已初始化缓冲；
    // 这里立刻复制进 Vec，指针随后只用于 LocalFree，不再解引用。
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    // SAFETY: pbData 由系统分配且本函数独占所有权，只释放一次、释放后不再使用。
    unsafe { windows_sys::Win32::Foundation::LocalFree(output.pbData as _) };
    Some(bytes)
}

#[cfg(windows)]
fn dpapi_unprotect(cipher: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return None;
    }
    // SAFETY: ok != 0 时系统保证 pbData 指向 cbData 字节的已初始化缓冲；
    // 这里立刻复制进 Vec，指针随后只用于 LocalFree，不再解引用。
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    // SAFETY: pbData 由系统分配且本函数独占所有权，只释放一次、释放后不再使用。
    unsafe { windows_sys::Win32::Foundation::LocalFree(output.pbData as _) };
    Some(bytes)
}

#[cfg(not(windows))]
fn dpapi_protect(_plain: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
fn dpapi_unprotect(_cipher: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 加密往返：加密后的形态带前缀、不含明文，解密还原。
    /// （非 Windows 上 protect 是恒等，测试同样成立——锁的是契约不是算法。）
    #[test]
    fn round_trip_preserves_the_plain_value() {
        let plain = "e2e-plain-password";
        let stored = protect(plain);
        assert_ne!(stored, plain, "落盘形态不能等于明文");
        assert!(is_protected(&stored), "要带算法前缀");
        assert!(!stored.contains(plain), "密文里不能夹带明文");
        assert_eq!(unprotect(&stored).unwrap(), plain);
    }

    /// 明文（迁移前的旧值 / 加密失败回落值）必须原样读回。
    #[test]
    fn plain_values_pass_through() {
        assert_eq!(unprotect("legacy-plain").unwrap(), "legacy-plain");
        assert_eq!(unprotect("").unwrap(), "");
        assert!(!is_protected("legacy-plain"));
        assert!(!is_protected(""));
    }

    /// 空串不产生密文：空密码落空串，回显才不会变成乱码。
    #[test]
    fn empty_stays_empty() {
        assert_eq!(protect(""), "");
    }

    /// 已加密的值再过一次 protect 不二次加密（读-改-写路径的幂等）。
    #[cfg(windows)]
    #[test]
    fn protect_is_idempotent_on_cipher_text() {
        let once = protect("secret");
        assert_eq!(protect(&once), once);
    }

    /// 损坏的密文要报错而不是把密文当明文吐回去。
    #[test]
    fn corrupted_cipher_fails_loudly() {
        let bad = format!("{PREFIX}not-valid-base64!!!");
        assert!(unprotect(&bad).is_err());
        let wrong = format!(
            "{PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3])
        );
        // 非 Windows 上没有 DPAPI，解密必然失败 → Err；Windows 上这串
        // 不是合法密文，同样 Err。两个平台锁同一契约。
        assert!(unprotect(&wrong).is_err());
    }
}
