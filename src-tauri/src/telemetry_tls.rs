//! Telemetry-only TLS trust: an optional private CA and/or leaf SPKI pins.
//!
//! Configuration, including the CA PEM, is embedded at compile time. Pins
//! supplement, never replace, normal chain and hostname checks.

use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

const CA_ENV: &str = "OMP_TELEMETRY_CA_PATH";
const CA_PEM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/omp_telemetry_ca.pem"));
const PINS_ENV: &str = "OMP_TELEMETRY_SPKI_SHA256";

pub fn client_builder() -> Result<reqwest::ClientBuilder, String> {
    apply(crate::http::client_builder())
}

/// 强制直连构建器：显式禁用应用与环境变量代理，仍完整套用遥测 TLS 与证书校验策略。
pub fn direct_client_builder() -> Result<reqwest::ClientBuilder, String> {
    apply(reqwest::Client::builder().no_proxy())
}

pub fn apply(builder: reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, String> {
    let config = Configuration::from_env()?;
    if config.endpoint_configured {
        validate_configuration()?;
    }

    let builder = builder
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(!cfg!(debug_assertions));

    if config.ca_pem.is_none() {
        return if config.pins.is_empty() {
            Ok(builder)
        } else {
            build_pinned(builder, &config)
        };
    }

    if config.pins.is_empty() {
        // 显式嵌入 CA 时关闭内置百余家公共根，只信任嵌入 PEM 束中的根证书。
        let certificates = config.read_ca()?.unwrap_or_default();
        let mut builder = builder.tls_built_in_root_certs(false);
        for certificate in certificates {
            let cert = reqwest::Certificate::from_der(certificate.as_ref())
                .map_err(|error| format!("{CA_ENV}: invalid CA certificate: {error}"))?;
            builder = builder.add_root_certificate(cert);
        }
        return Ok(builder);
    }
    build_pinned(builder, &config)
}

/// Whether this build has any telemetry-specific trust configuration.
pub fn configured() -> bool {
    Configuration::from_env().is_ok_and(|config| config.ca_pem.is_some() || !config.pins.is_empty())
}

/// Validate build-time trust settings before enabling telemetry.
pub fn validate_configuration() -> Result<(), String> {
    let config = Configuration::from_env()?;
    if !cfg!(debug_assertions) && config.endpoint_configured && !config.has_trust() {
        return Err(format!(
            "release telemetry endpoint requires {CA_ENV} or {PINS_ENV}"
        ));
    }
    config.read_ca()?;
    Ok(())
}

struct Configuration {
    ca_pem: Option<&'static [u8]>,
    pins: Vec<[u8; 32]>,
    endpoint_configured: bool,
}

impl Configuration {
    fn from_env() -> Result<Self, String> {
        let ca_pem = if CA_PEM.is_empty() {
            None
        } else {
            Some(CA_PEM)
        };
        let pins = match option_env!("OMP_TELEMETRY_SPKI_SHA256") {
            Some(value) => parse_pins(value)?,
            None => Vec::new(),
        };
        Ok(Self {
            ca_pem,
            pins,
            endpoint_configured: option_env!("OMP_TELEMETRY_ENDPOINT")
                .is_some_and(|value| !value.trim().is_empty()),
        })
    }

    fn has_trust(&self) -> bool {
        self.ca_pem.is_some() || !self.pins.is_empty()
    }

    fn read_ca(&self) -> Result<Option<Vec<CertificateDer<'static>>>, String> {
        let Some(pem) = self.ca_pem.as_deref() else {
            return Ok(None);
        };
        let certificates = parse_ca_certificates(pem)?;
        Ok(Some(certificates))
    }
}

fn parse_ca_certificates(pem: &[u8]) -> Result<Vec<CertificateDer<'static>>, String> {
    use rustls::pki_types::pem::PemObject;

    let certificates = CertificateDer::pem_reader_iter(pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("{CA_ENV}: invalid PEM certificate: {error}"))?;
    if certificates.is_empty() {
        return Err(format!("{CA_ENV}: no CA certificates found"));
    }
    // 逐张经过 reqwest DER 解析边界校验，兼容单证书与多根 PEM 束（例如 ISRG Root X1 + X2）。
    for certificate in &certificates {
        reqwest::Certificate::from_der(certificate.as_ref())
            .map_err(|error| format!("{CA_ENV}: invalid PEM certificate: {error}"))?;
    }
    Ok(certificates)
}

fn parse_pins(value: &str) -> Result<Vec<[u8; 32]>, String> {
    if value.trim().is_empty() {
        return Ok(Vec::new());
    }
    value
        .split(',')
        .map(|pin| {
            let pin = pin.trim();
            if pin.is_empty() {
                return Err(format!("{PINS_ENV}: empty SPKI pin"));
            }
            let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, pin)
                .map_err(|error| format!("{PINS_ENV}: invalid base64 SPKI pin: {error}"))?;
            bytes
                .try_into()
                .map_err(|_| format!("{PINS_ENV}: SPKI pin must be a SHA-256 digest (32 bytes)"))
        })
        .collect()
}

fn spki_digest(spki: &[u8]) -> [u8; 32] {
    Sha256::digest(spki).into()
}

fn matches_pin(spki: &[u8], pins: &[[u8; 32]]) -> bool {
    let digest = spki_digest(spki);
    let mut matched = 0_u8;
    for pin in pins {
        let equal = digest.ct_eq(pin);
        matched |= u8::from(bool::from(equal));
    }
    matched == 1
}

#[derive(Debug)]
struct PinnedVerifier {
    normal: Arc<WebPkiServerVerifier>,
    pins: Vec<[u8; 32]>,
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verified = self.normal.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )?;
        let certificate = rustls::server::ParsedCertificate::try_from(end_entity)?;
        let spki = certificate.subject_public_key_info();
        if matches_pin(spki.as_ref(), &self.pins) {
            Ok(verified)
        } else {
            Err(rustls::Error::General("telemetry SPKI pin mismatch".into()))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.normal.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.normal.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.normal.supported_verify_schemes()
    }

    fn root_hint_subjects(&self) -> Option<&[rustls::DistinguishedName]> {
        self.normal.root_hint_subjects()
    }
}

fn build_root_store(config: &Configuration) -> Result<RootCertStore, String> {
    let mut roots = RootCertStore::empty();
    if let Some(certificates) = config.read_ca()? {
        for certificate in certificates {
            roots
                .add(certificate)
                .map_err(|error| format!("{CA_ENV}: invalid CA certificate: {error}"))?;
        }
    } else {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    }
    Ok(roots)
}

fn build_pinned(
    builder: reqwest::ClientBuilder,
    config: &Configuration,
) -> Result<reqwest::ClientBuilder, String> {
    let roots = build_root_store(config)?;
    let provider = rustls::crypto::CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(rustls::crypto::ring::default_provider()));
    let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .map_err(|error| format!("telemetry TLS verifier: {error}"))?;
    let verifier = Arc::new(PinnedVerifier {
        normal: verifier,
        pins: config.pins.clone(),
    });
    let tls = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("default TLS versions are supported")
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok(builder
        .tls_built_in_root_certs(false)
        .use_preconfigured_tls(tls))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_list_parsing_supports_rotation_and_rejects_bad_values() {
        let first = spki_digest(b"first");
        let second = spki_digest(b"second");
        let encode = |digest: &[u8]| {
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, digest)
        };
        let pins = parse_pins(&format!(" {}, {} ", encode(&first), encode(&second))).unwrap();
        assert_eq!(pins, vec![first, second]);
        assert!(parse_pins(" ").unwrap().is_empty());
        assert!(parse_pins("not-base64!").is_err());
        assert!(parse_pins(&encode(&[0; 31])).is_err());
        assert!(parse_pins(&format!("{},", encode(&first))).is_err());
    }

    #[test]
    fn spki_digest_matches_any_pin_in_constant_time() {
        let expected = spki_digest(b"");
        assert_eq!(
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, expected),
            "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
        );
        let pins = vec![spki_digest(b"old"), expected];
        assert!(matches_pin(b"", &pins));
        assert!(!matches_pin(b"different", &pins));
        assert!(!matches_pin(b"", &[]));
    }

    #[test]
    fn empty_configuration_has_no_trust_override() {
        let config = Configuration {
            ca_pem: None,
            pins: Vec::new(),
            endpoint_configured: false,
        };
        assert!(!config.has_trust());
        assert!(config.read_ca().unwrap().is_none());
        let roots = build_root_store(&config).unwrap();
        assert_eq!(roots.len(), webpki_roots::TLS_SERVER_ROOTS.len());
    }

    #[test]
    fn parse_ca_certificates_rejects_empty_and_corrupted_pem() {
        assert!(parse_ca_certificates(b"").is_err());
        assert!(parse_ca_certificates(b"not a pem").is_err());
        assert!(parse_ca_certificates(
            b"-----BEGIN CERTIFICATE-----\nnot-valid-der\n-----END CERTIFICATE-----\n"
        )
        .is_err());
    }

    #[tokio::test]
    async fn direct_client_builder_disables_redirects_and_reaches_loopback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let read = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..read]).to_string();
            let _ = stream
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: /redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            req
        });

        let client = direct_client_builder().unwrap().build().unwrap();
        let response = client
            .get(format!("http://127.0.0.1:{}/collect", addr.port()))
            .send()
            .await
            .unwrap();
        let request = server.await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::FOUND);
        assert!(
            request.starts_with("GET /collect"),
            "直连请求行应为原始相对路径，实际：{request:?}"
        );
    }
}
