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

pub fn apply(builder: reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, String> {
    let config = Configuration::from_env()?;
    if config.endpoint_configured {
        validate_configuration()?;
    }

    let builder = builder
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(!cfg!(debug_assertions));

    let Some(ca_pem) = config.ca_pem.as_deref() else {
        return if config.pins.is_empty() {
            Ok(builder)
        } else {
            build_pinned(builder, &config)
        };
    };

    if config.pins.is_empty() {
        let certificate = reqwest::Certificate::from_pem(ca_pem)
            .map_err(|error| format!("{CA_ENV}: invalid PEM certificate: {error}"))?;
        return Ok(builder.add_root_certificate(certificate));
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

    // Keep reqwest's PEM parsing at the trust boundary; reject empty/invalid bundles.
    reqwest::Certificate::from_pem(pem)
        .map_err(|error| format!("{CA_ENV}: invalid PEM certificate: {error}"))?;
    let certificates = CertificateDer::pem_reader_iter(pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("{CA_ENV}: invalid PEM certificate: {error}"))?;
    if certificates.is_empty() {
        return Err(format!("{CA_ENV}: no CA certificates found"));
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

fn build_pinned(
    builder: reqwest::ClientBuilder,
    config: &Configuration,
) -> Result<reqwest::ClientBuilder, String> {
    let certificates = config.read_ca()?.unwrap_or_default();
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for certificate in certificates {
        roots
            .add(certificate)
            .map_err(|error| format!("{CA_ENV}: invalid CA certificate: {error}"))?;
    }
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
    }
}
