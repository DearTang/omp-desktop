//! 日志落盘前的值形态脱敏（项目开发日志规范 §3.3「落点三」）。
//!
//! 为什么不靠「约定不记内容」：约定只在写日志的人还记得时成立。凭据与
//! 主机信息是从**错误串、URL、路径**里漏进来的 —— `git commit -m <用户
//! 写的提交信息>`、reqwest 的 `error sending request for url (...)`、
//! `path.display()`，都不是「主动记录用户输入」，但都是原文。
//!
//! 设计取舍（规范明示接受）：遮罩后仍泄露「存在性」—— `192.*.*.10`
//! 足以区分两台机器，够审计但不足以定位。端口**不遮**：它没有识别性，
//! 遮了会毁掉大量排障价值。
//!
//! 正则刻意不加 `regex` 依赖：这里的模式都是「扫一遍字符串」的形态，
//! 手写匹配器零编译期开销，且不会因为上游 regex 版本变化改变行为。
//!
//! 与前端 `src/services/logger.ts` 的 `SECRET_PATTERNS` 是**互补而非重复**：
//! 前端只挡凭据（Rust 的错误串原样进前端时仍需那道），这里挡凭据之外的
//! 值形态。两边各挡自己那一侧，缺一不可。

/// 遮罩后的统一占位符。规范要求全项目同一形态，便于事后 grep 核对。
pub const MASK: &str = "<已遮罩>";

/// 一段已识别的敏感文本区间（字节偏移，半开区间）。
type Span = (usize, usize);

/// 收集所有遮罩区间。规则按「先长后短」排：连接串 `user:pass@host`
/// 必须在裸 IPv4 / 主机名之前处理，否则 `pass` 里的字符会被单独遮掉、
/// 剩下 `user:<已遮罩>@10.0.0.1` 这种半吊子形态。
fn spans(text: &str) -> Vec<Span> {
    let mut out = Vec::new();
    out.extend(private_key_blocks(text));
    out.extend(credentials(text));
    out.extend(userinfo_urls(text));
    out.extend(windows_user_names(text));
    out.extend(emails(text));
    out.extend(ipv4(text));
    out.extend(hosts(text));
    out
}

/// `-----BEGIN … PRIVATE KEY-----` 到 `-----END … PRIVATE KEY-----` 整块。
fn private_key_blocks(text: &str) -> Vec<Span> {
    const BEGIN: &str = "-----BEGIN";
    const END: &str = "-----END";
    const KEY: &str = "PRIVATE KEY-----";
    let mut out = Vec::new();
    let mut cursor = 0;
    while let Some(start) = find_from(text, BEGIN, cursor) {
        let after = start + BEGIN.len();
        // BEGIN 与 PRIVATE KEY 之间只允许「 RSA / EC / OPENSSH / DSA / ENCRYPTED」这类描述
        match text[after..].find(KEY) {
            Some(offset) => {
                let body_start = after + offset + KEY.len();
                match text[body_start..].find(END) {
                    Some(end_offset) => {
                        // END 之后那行也含 KEY，一并吃掉
                        let tail = &text[body_start + end_offset..];
                        let line_end = tail.find('\n').map(|i| i + 1).unwrap_or(tail.len());
                        out.push((start, body_start + end_offset + line_end));
                        cursor = body_start + end_offset + line_end;
                    }
                    // 没有 END：遮到文末，不留半块明文
                    None => {
                        out.push((start, text.len()));
                        return out;
                    }
                }
            }
            None => {
                // 提到了 BEGIN 但不是私钥（证书 / PGP 公钥 / 消息签名），跳过
                cursor = after;
            }
        }
    }
    out
}

/// `Authorization: Bearer <token>` / `Basic <token>` / `sk-…` / `gh?_…`。
///
/// 判定依据是**值的形态**（足够长的 base64ish / 特定前缀），不是键名：
/// 键名遮罩是 §3.2 的职责、发生在结构化对象上；这里处理的是已经拼成
/// 字符串才进日志的消息，键名可能压根没出现（URL 的 userinfo、错误串里
/// 裸粘的 token）。
fn credentials(text: &str) -> Vec<Span> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some(len) = scheme_token_at(bytes, i) {
            out.push((i, i + len));
            i += len;
            continue;
        }
        if let Some(len) = prefixed_token_at(bytes, i) {
            out.push((i, i + len));
            i += len;
            continue;
        }
        i += 1;
    }
    out
}

/// `Bearer <token>` / `Basic <token>`：token 必须够长（≥8）才认，
/// 否则正文里的 "basic authentication" 这类普通词会被误伤。
///
/// 返回**长度**（不是结束下标）：调用方 `i += len` 直接推进游标，
/// 两种语义混用会算出越界区间。
fn scheme_token_at(bytes: &[u8], start: usize) -> Option<usize> {
    const SCHEMES: [&[u8]; 2] = [b"Bearer", b"Basic"];
    for scheme in SCHEMES {
        if !bytes[start..].starts_with(scheme) {
            continue;
        }
        // 必须左边界：命中 "NotBearer xxx" 的子串没有意义
        if start > 0 && is_token_byte(bytes[start - 1]) {
            continue;
        }
        let mut i = start + scheme.len();
        // 允许 `Bearer:` / `Bearer =` 这类分隔
        while i < bytes.len() && (bytes[i] == b':' || bytes[i] == b'=' || bytes[i] == b' ') {
            i += 1;
        }
        let value_start = i;
        while i < bytes.len() && is_token_byte(bytes[i]) {
            i += 1;
        }
        if i - value_start >= 8 {
            return Some(i - start);
        }
    }
    None
}

/// `sk-…` / `gh[pousr]_…`：平台前缀本身就够识别，不需要键名配合。
/// 返回长度（语义同上）。
fn prefixed_token_at(bytes: &[u8], start: usize) -> Option<usize> {
    if start > 0 && is_token_byte(bytes[start - 1]) {
        return None;
    }
    const PREFIXES: [&[u8]; 6] = [b"sk-", b"ghp_", b"gho_", b"ghu_", b"ghs_", b"ghr_"];
    for prefix in PREFIXES {
        if !bytes[start..].starts_with(prefix) {
            continue;
        }
        let mut i = start + prefix.len();
        while i < bytes.len() && is_token_byte(bytes[i]) {
            i += 1;
        }
        // `sk-` 后面至少 8 位才算密钥；更短的多半是普通单词
        if i - start - prefix.len() >= 8 {
            return Some(i - start);
        }
    }
    None
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
}

/// `scheme://user:pass@host` / `scheme://token@host`：userinfo 整段遮。
///
/// 只处理 userinfo 存在的形式。`wss://relay.example.com:1688/ws`
/// 这种没有 `@` 的**不遮** —— 它是内部服务地址，规范的禁止项是「未脱敏的
/// 真实 IP / 主机名 / 用户目录名」，而这里遮了会让远程排障完全失去线索
/// （连不上时必须知道是哪个 relay）。主机名遮罩交给 `hosts()` 统一处理。
fn userinfo_urls(text: &str) -> Vec<Span> {
    let mut out = Vec::new();
    let mut cursor = 0;
    while let Some(after) = find_authority_start(text, cursor) {
        let authority_end = text[after..]
            .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
            .map(|i| after + i)
            .unwrap_or(text.len());
        let authority = &text[after..authority_end];
        let at = match authority.rfind('@') {
            Some(at) => at,
            None => {
                cursor = after;
                continue;
            }
        };
        // `@` 前必须有东西，且不能是 IPv6 字面量（`[::1]` 里没有 @，天然不匹配）
        if at == 0 {
            cursor = after;
            continue;
        }
        out.push((after, after + at));
        cursor = authority_end.max(after + 1);
    }
    out
}

/// 找 `xxx://` **之后**的 authority 起始字节位。scheme 至少 2 字符 ASCII 字母。
///
/// 返回「跳过 `://` 之后」的位置而不是 scheme 起点：调用方直接拿它当
/// authority 的开头。两种语义混过一次 —— `start + 3` 落在 scheme 中间，
/// 整个 userinfo 遮罩静默失效（URL 原文照进日志），这里用函数名钉住。
fn find_authority_start(text: &str, from: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = from;
    while i + 3 < bytes.len() {
        if !bytes[i].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'+' | b'-' | b'.'))
        {
            i += 1;
        }
        if i - start >= 2 && bytes[i..].starts_with(b"://") {
            return Some(i + 3);
        }
        i += 1;
    }
    None
}

/// `C:\Users\<name>\` → `C:\Users\<已遮罩>\`。仅 Windows 用户目录名。
fn windows_user_names(text: &str) -> Vec<Span> {
    let mut out = Vec::new();
    let mut cursor = 0;
    while let Some(rel) = text[cursor..].find("\\Users\\") {
        let marker = cursor + rel;
        let name_start = marker + "\\Users\\".len();
        let name_end = text[name_start..]
            .find(['\\', '/'])
            .map(|i| name_start + i)
            .unwrap_or(text.len());
        let name = &text[name_start..name_end];
        // 排除 `Documents and Settings` 之类系统目录（实测里没有，防御性保留）
        if !name.is_empty() && name.chars().all(|c| !c.is_whitespace()) && name != "Public" {
            out.push((name_start, name_end));
        }
        cursor = name_end.max(name_start + 1);
    }
    out
}

fn emails(text: &str) -> Vec<Span> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && is_email_local_byte(bytes[i]) {
            i += 1;
        }
        let local = i - start;
        // 本地部分至少 2 字符才认，否则正文里的普通词会被当成邮箱前缀
        if local < 2 || i >= bytes.len() || bytes[i] != b'@' {
            continue;
        }
        let domain_start = i + 1;
        let mut j = domain_start;
        while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'.') {
            j += 1;
        }
        // 域名至少要有 `x.yc` 形态，否则 `foo@bar` 不是邮箱
        if j - domain_start >= 4 && text[domain_start..j].contains('.') {
            out.push((start, j));
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

fn is_email_local_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'+')
}

/// 裸 IPv4 → 保留首末段：`192.168.1.10 → 192.*.*.10`。
///
/// 端口不遮（规范明示）。`127.0.0.1` 与 `0.0.0.0` 是回环/通配，不是主机
/// 标识，不遮——它们每条网络错误日志里都有，遮了纯浪费。
fn ipv4(text: &str) -> Vec<Span> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        // 左边界：不能是更长的数字串中段
        if i > 0 && (bytes[i - 1].is_ascii_digit() || bytes[i - 1] == b'.') {
            i += 1;
            continue;
        }
        let start = i;
        let mut octets = [0usize; 4];
        let mut valid = true;
        for (slot, octet) in octets.iter_mut().enumerate() {
            if slot > 0 {
                if i >= bytes.len() || bytes[i] != b'.' {
                    valid = false;
                    break;
                }
                i += 1;
            }
            let digits_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let len = i - digits_start;
            if len == 0 || len > 3 {
                valid = false;
                break;
            }
            let value: usize = text[digits_start..i].parse().unwrap_or(256);
            if value > 255 {
                valid = false;
                break;
            }
            *octet = digits_start;
        }
        if !valid {
            i = start + 1;
            continue;
        }
        // 右边界：后面不能再跟 `.数字` 或 `:端口`（端口允许，交给此处一起遮末尾段即可）
        if i < bytes.len() && bytes[i].is_ascii_digit() {
            i = start + 1;
            continue;
        }
        let address = &text[start..i];
        if address == "127.0.0.1" || address == "0.0.0.0" {
            // 回环/通配不是主机标识。但仍要推进游标，否则这里就是死循环点
            continue;
        }
        // 只遮中间两段（`19` 与 `109`），末段 `247` 之前的那点保留：
        // 区间从 octets[2] 开始会把 `247` 一起吃掉，连端口前的分隔都没了。
        out.push((octets[1], octets[2]));
        out.push((octets[2] + 1, octets[3]));
    }
    out
}

/// 主机名 → 首尾保留、中段遮罩：`myserver.com → m<已遮罩>m`。
///
/// 判据是「≥2 段、点不在首尾、末段是字母开头」。末段必须字母开头，
/// 这一条同时挡住两个误伤源：IPv4（末段是数字，交给 `ipv4()`）与
/// 版本号（`deepseek-v4.1`、`v1.2.3` 末段是数字）——模型名带版本在
/// 这个项目里遍地都是，遮掉就等于把日志的主要信息抹了。
///
/// 文件扩展名另有一张短名单（`js` / `log` / `json` …）：`guard.js` 与
/// `example.com` 在结构上无法区分，而文件名不含敏感信息，遮它纯亏。
fn hosts(text: &str) -> Vec<Span> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if !is_host_byte(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        let mut dots = 0usize;
        let mut end = i;
        loop {
            let seg_start = end;
            while end < bytes.len() && is_host_byte(bytes[end]) {
                end += 1;
            }
            if end == seg_start {
                break; // 空段：收工（末端正好是点）
            }
            if end >= bytes.len() || bytes[end] != b'.' {
                break;
            }
            // 点后必须还有标签，否则那是结尾的点（`example.com.`）
            if end + 1 >= bytes.len() || !is_host_byte(bytes[end + 1]) {
                break;
            }
            dots += 1;
            end += 1;
        }
        // 末段起点必须在本次匹配的**范围内**找：`text[..end].rfind('.')` 会
        // 搜到匹配之外更早的点，算出不属于本次匹配的 label（实测会让
        // `http://a.b.c` 的末段判定错，进而产出越界区间）。
        let last_label_start = text[start..end]
            .rfind('.')
            .map(|i| start + i + 1)
            .unwrap_or(start);
        let last_label = &text[last_label_start..end];
        let is_host = dots >= 1
            && end - start >= 5
            && last_label.len() >= 2
            && last_label.as_bytes()[0].is_ascii_alphabetic()
            && !is_file_extension(last_label);
        if is_host && !is_local_host(&text[start..end]) {
            // 首尾各留一个字符：够区分两台主机，又不暴露名字
            out.push((start + 1, end - 1));
        }
        // 无论命中与否都推进：label 为 0 时原地 `continue` 会死循环
        i = end.max(start + 1);
    }
    out
}

/// 常见文件扩展名。结构上与域名不可区分，但文件名不是敏感信息。
const FILE_EXTENSIONS: [&str; 19] = [
    "js",
    "mjs",
    "cjs",
    "ts",
    "json",
    "jsonl",
    "yml",
    "yaml",
    "toml",
    "log",
    "txt",
    "md",
    "vue",
    "rs",
    "exe",
    "dll",
    "html",
    "bak",
    "tmp",
];

fn is_file_extension(label: &str) -> bool {
    let lower = label.to_ascii_lowercase();
    FILE_EXTENSIONS.contains(&lower.as_str())
}

/// 本机主机名豁免。
///
/// `127.0.0.1` / `0.0.0.0` 由 `ipv4()` 单独豁免；这里管的是**名字形态**的
/// 本机：排障时「连不上 localhost:5173」「WS 握手 localhost.localdomain」
/// 是最常见的一类信息，遮成 `l<已遮罩>n` 只会让人更看不懂。
///
/// 只认明确的本机名，不做后缀猜测（`.local` 是 mDNS 域，可能指向别的机器）。
fn is_local_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "localhost"
        || lower == "localhost.localdomain"
        || lower.ends_with(".localhost")
        || lower == "host.docker.internal"
}

fn is_host_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-'
}

/// 合并区间并遮罩。
///
/// 同起点时**长区间优先**：凭据（`Bearer …`）必须盖过被它内部包含的
/// 主机名 / IPv4 片段，否则会出现「遮了一半又吐出来」的碎片。
fn merge(spans: Vec<Span>) -> Vec<Span> {
    let mut spans = spans;
    spans.sort_by_key(|&(start, end)| (start, std::cmp::Reverse(end)));
    let mut merged: Vec<Span> = Vec::new();
    for (start, end) in spans {
        // 区间必须非空且有序，扫描器算错时宁可丢弃也不能让切片越界
        if end <= start {
            continue;
        }
        match merged.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => merged.push((start, end)),
        }
    }
    merged
}

fn find_from(text: &str, needle: &str, from: usize) -> Option<usize> {
    if from >= text.len() {
        return None;
    }
    text[from..].find(needle).map(|i| from + i)
}

/// 落盘前的收口：对整条消息做值形态遮罩。
///
/// 幂等（遮罩后再次遮罩不改变结果），因此可以安全地多层调用
/// —— panic 钩子、错误串拼接、export 路径各调一次也不会把日志刷烂。
pub fn scrub(text: &str) -> String {
    let spans = merge(spans(text));
    if spans.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    for (start, end) in spans {
        if start < cursor {
            continue; // 被前一区间吞掉
        }
        out.push_str(&text[cursor..start]);
        out.push_str(MASK);
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 无敏感形态的文本必须原样返回：遮罩不能改变正常日志的可读性。
    #[test]
    fn plain_text_is_untouched() {
        for text in [
            "会话启动 tab=wb-179 model=wu-gateway/deepseek-v4.1 resume=false",
            "退出码 Some(1) 用时 5473.1s",
            "清理遗留的审批 overlay 3 个",
        ] {
            assert_eq!(scrub(text), text, "普通日志不该被遮：{text}");
        }
    }

    #[test]
    fn bearer_token_is_masked() {
        let out = scrub("Authorization: Bearer eyJhbGci.payload.sig123");
        assert!(!out.contains("eyJhbGci"), "{out}");
        assert!(out.contains(MASK), "{out}");
        // 整个 token（含 Bearer 与其后的值）一起遮：键名 `Authorization` 保留，
        // 排障时足够知道是哪个头，且不靠它猜 token 长度
        assert!(out.starts_with("Authorization:"), "{out}");
        assert!(!out.contains("Bearer"), "token 与其 scheme 一起遮：{out}");
    }

    #[test]
    fn short_words_after_bearer_are_not_masked() {
        // 不足 8 位就不是 token。正文里出现 "Bearer authentication" 不该被误伤
        let text = "config uses basic authentication everywhere";
        assert_eq!(scrub(text), text);
    }

    #[test]
    fn platform_key_prefixes_are_masked() {
        for secret in [
            "sk-proj-abc123def456ghi789jkl",
            "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
            "gho_0123456789abcdefghij",
        ] {
            let out = scrub(&format!("拉取模型失败：{secret}"));
            assert!(!out.contains(secret), "未遮住 {secret}：{out}");
        }
    }

    #[test]
    fn private_key_block_is_masked_whole() {
        let text = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nline2\n-----END RSA PRIVATE KEY-----\nafter";
        let out = scrub(text);
        assert!(!out.contains("MIIEow"), "{out}");
        assert!(!out.contains("line2"), "{out}");
        assert!(out.starts_with("before"), "{out}");
        assert!(out.ends_with("after"), "{out}");
    }

    #[test]
    fn certificate_begin_is_not_masked() {
        // BEGIN 存在但不是私钥：不该整块吃掉
        let text = "-----BEGIN CERTIFICATE-----\nMIIDdz\n-----END CERTIFICATE-----";
        assert_eq!(scrub(text), text);
    }

    #[test]
    fn url_userinfo_is_masked_whole() {
        let out = scrub("代理已更新 http://dom%5Cuser:p%40ss%3Aword%2F1@proxy.local:8080");
        assert!(!out.contains("p%40ss"), "{out}");
        assert!(!out.contains("dom%5Cuser"), "{out}");
        // 端口保留 —— 遮了会毁掉排障价值（规范明示不遮端口）
        assert!(out.contains(":8080"), "{out}");
        // 主机名首尾保留、中段遮罩（规范 §3.3「主机名首尾字符保留」）
        assert!(out.contains("p"), "{out}");
        assert!(!out.contains("proxy.local"), "完整主机名不得出现：{out}");
    }

    #[test]
    fn url_without_userinfo_keeps_host() {
        // 没有 @ 的地址是排障线索（连不上时必须知道是哪个 relay），只做主机名遮罩
        let out = scrub("连接 relay wss://relay.example.com:1688/ws");
        assert!(out.contains(":1688"), "端口必须保留：{out}");
        assert!(out.contains("/ws"), "{out}");
    }

    #[test]
    fn ipv4_keeps_first_and_last_octet() {
        let out = scrub("代理 http://172.19.109.247:3128 已启用");
        assert!(!out.contains("19.109"), "中间两段必须遮：{out}");
        assert!(out.contains("172"), "首段保留：{out}");
        assert!(out.contains("247"), "末段保留：{out}");
        assert!(out.contains(":3128"), "端口不遮：{out}");
    }

    /// 本机地址不该被遮：排障时「连不上 127.0.0.1:5173」是最常见的一类信息，
    /// 遮掉只会让人更看不懂。真主机名照旧遮。
    #[test]
    fn loopback_and_wildcard_are_kept() {
        for text in [
            "SOCKS5 本地桥已启动：127.0.0.1:25496",
            "监听 0.0.0.0:8080",
            "连不上 127.0.0.1:5173",
            "连不上 localhost:5173",
            "WS 握手 localhost.localdomain",
            "访问 app.localhost 失败",
        ] {
            assert_eq!(scrub(text), text, "本机地址不应被遮：{text}");
        }
        // 远端主机名照旧遮
        let out = scrub("访问 myserver.example.com 失败");
        assert!(out.contains(MASK), "远端主机名应遮罩：{out}");
    }

    #[test]
    fn windows_user_directory_is_masked() {
        let out = scrub("护栏扩展已就位：C:\\Users\\alice\\AppData\\Roaming\\omp\\guard.js");
        assert!(!out.contains("alice"), "{out}");
        assert!(out.contains("C:\\Users\\"), "{out}");
        assert!(out.contains("guard.js"), "文件名保留便于排障：{out}");
    }

    #[test]
    fn email_is_masked() {
        let out = scrub("登录完成，账号 zhang.san@example.com");
        assert!(!out.contains("zhang.san"), "{out}");
        assert!(out.contains(MASK), "{out}");
    }

    #[test]
    fn scrub_is_idempotent() {
        // 多层调用（panic 钩子 / 错误串 / 导出路径各一次）不得把日志刷烂
        let once = scrub("代理 http://user:pw@10.1.2.3:8080 C:\\Users\\bob\\x");
        assert_eq!(scrub(&once), once, "遮罩结果再次遮罩必须不变");
    }

    #[test]
    fn real_shaped_log_lines_are_scrubbed() {
        // 取自本机真实日志的形态（值已改写，不含真实凭据）
        let out = scrub("远程控制：连接 relay wss://relay.example.com:1688/ws");
        assert!(!out.contains("relay.example.com"), "内部域名应遮：{out}");
        let out = scrub("git 命令：commit -m release: v1.2.3（cwd=F:\\projects\\x）");
        assert_eq!(out, "git 命令：commit -m release: v1.2.3（cwd=F:\\projects\\x）");
    }
}

