//! Hardened allowlisted HTTP relay for pStash scientific databases, Notion, Google Workspace,
//! and BYOK LLM providers.
//!
//! Security boundary:
//! - Enforces an explicit HTTPS host allowlist so the WebView can make CORS-free requests
//!   without exposing an arbitrary SSRF proxy.
//! - Rejects embedded URL credentials and non-443 HTTPS ports.
//! - Blocks HTTPS->HTTP redirect downgrades and disallowed redirect targets.
//! - Strips sensitive authentication headers on cross-origin redirects.
//! - Rejects hop-by-hop / host request headers.
//! - Caps request bodies at 16 MiB and response bodies at 64 MiB.
//! - Uses `reqwest` with rustls TLS only (no OpenSSL / native-tls).

use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tauri::State;

const MAX_PROXY_REDIRECTS: usize = 5;
const MAX_PROXY_REQUEST_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
const MAX_PROXY_RESPONSE_BYTES: usize = 64 * 1024 * 1024; // 64 MiB

const ALLOWED_HTTPS_HOSTS: &[&str] = &[
    "api.notion.com",
    "www.googleapis.com",
    "oauth2.googleapis.com",
    "sheets.googleapis.com",
    "docs.googleapis.com",
    "slides.googleapis.com",
    "api.anthropic.com",
    "api.openai.com",
    "generativelanguage.googleapis.com",
    "eutils.ncbi.nlm.nih.gov",
    "blast.ncbi.nlm.nih.gov",
    "www.addgene.org",
    "media.addgene.org",
    "rest.uniprot.org",
    "rest.ensembl.org",
    "parts.igem.org",
    "data.rcsb.org",
    "files.rcsb.org",
    "alphafold.ebi.ac.uk",
    "gggenome.dbcls.jp",
];

#[cfg(not(target_os = "ios"))]
const ALLOWED_LOOPBACK_HOSTS: &[&str] = &["127.0.0.1", "localhost", "[::1]"];
#[cfg(not(target_os = "ios"))]
const ALLOWED_LOOPBACK_PORTS: &[u16] = &[11434, 47822, 47825];

const FORBIDDEN_PROXY_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
];

const SENSITIVE_AUTH_HEADERS: &[&str] = &[
    "authorization",
    "x-api-key",
    "x-goog-api-key",
    "cookie",
    "proxy-authorization",
];

/// Managed reqwest client configured with redirects disabled so every redirect hop
/// is manually validated against the allowlist and downgrade rules.
#[derive(Clone)]
pub struct IntegrationHttpClient {
    client: reqwest::Client,
}

impl Default for IntegrationHttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl IntegrationHttpClient {
    pub fn new() -> Self {
        // Install the pure-Rust RustCrypto provider for rustls if no default provider
        // has been installed yet by the host application.
        let _ = rustls_rustcrypto::provider().install_default();

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build hardened reqwest client with redirects disabled");
        Self { client }
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }
}

pub(crate) fn redact_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }

    fn is_token_char(c: char) -> bool {
        c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '~' | '+' | '/' | '=')
    }

    fn redact_prefixed_tokens(
        text: &str,
        prefix: &str,
        min_tail_len: usize,
        keep_prefix: bool,
    ) -> String {
        let mut out = String::with_capacity(text.len());
        let bytes = text.as_bytes();
        let pbytes = prefix.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let matches_ci = if keep_prefix {
                i + pbytes.len() <= bytes.len()
                    && bytes[i..i + pbytes.len()].eq_ignore_ascii_case(pbytes)
                    && (i == 0 || !(bytes[i - 1] as char).is_ascii_alphanumeric())
            } else if prefix == "sk-" {
                i + pbytes.len() <= bytes.len()
                    && &bytes[i..i + pbytes.len()] == pbytes
                    && (i == 0 || !(bytes[i - 1] as char).is_ascii_alphanumeric())
            } else {
                i + pbytes.len() <= bytes.len() && &bytes[i..i + pbytes.len()] == pbytes
            };

            if matches_ci {
                let mut j = i + pbytes.len();
                if keep_prefix {
                    while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                        j += 1;
                    }
                }
                let tok_start = j;
                while j < bytes.len() && is_token_char(bytes[j] as char) {
                    j += 1;
                }
                if j - tok_start >= min_tail_len {
                    if keep_prefix {
                        out.push_str(&text[i..i + pbytes.len()]);
                        out.push_str(" [REDACTED]");
                    } else {
                        out.push_str("[REDACTED]");
                    }
                    i = j;
                    continue;
                }
            }
            let ch = text[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    fn redact_kv_secrets(text: &str) -> String {
        let mut out = text.to_string();
        for key in [
            "api_key",
            "apikey",
            "access_token",
            "refresh_token",
            "client_secret",
            "token",
            "key",
        ] {
            let mut rebuilt = String::with_capacity(out.len());
            let lower = out.to_ascii_lowercase();
            let needle = format!("{}=", key);
            let mut pos = 0;
            while let Some(rel) = lower[pos..].find(&needle) {
                let idx = pos + rel;
                let valid_boundary = if key == "key" || key == "token" {
                    idx > 0 && matches!(out.as_bytes()[idx - 1], b'?' | b'&')
                } else {
                    idx == 0 || !(out.as_bytes()[idx - 1] as char).is_ascii_alphanumeric()
                };
                if !valid_boundary {
                    rebuilt.push_str(&out[pos..idx + needle.len()]);
                    pos = idx + needle.len();
                    continue;
                }
                rebuilt.push_str(&out[pos..idx + needle.len()]);
                let val_start = idx + needle.len();
                let mut val_end = val_start;
                let ob = out.as_bytes();
                while val_end < ob.len()
                    && !matches!(
                        ob[val_end],
                        b'&' | b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\'' | b'<' | b'>'
                    )
                {
                    val_end += 1;
                }
                if val_end > val_start {
                    rebuilt.push_str("[REDACTED]");
                    pos = val_end;
                } else {
                    pos = val_start;
                }
            }
            rebuilt.push_str(&out[pos..]);
            out = rebuilt;
        }

        for json_key in [
            "access_token",
            "refresh_token",
            "client_secret",
            "api_key",
            "apiKey",
        ] {
            let pat = format!("\"{}\"", json_key);
            let mut rebuilt = String::with_capacity(out.len());
            let mut pos = 0;
            while let Some(rel) = out[pos..].find(&pat) {
                let idx = pos + rel;
                let after_key = idx + pat.len();
                let rest = &out[after_key..];
                let trimmed = rest.trim_start();
                if let Some(after_colon) = trimmed.strip_prefix(':') {
                    let after_colon_ws = after_colon.trim_start();
                    if let Some(after_open_quote) = after_colon_ws.strip_prefix('"') {
                        if let Some(close_rel) = after_open_quote.find('"') {
                            let prefix_len = out.len() - after_open_quote.len();
                            rebuilt.push_str(&out[pos..prefix_len]);
                            rebuilt.push_str("[REDACTED]\"");
                            pos = prefix_len + close_rel + 1;
                            continue;
                        }
                    }
                }
                rebuilt.push_str(&out[pos..after_key]);
                pos = after_key;
            }
            rebuilt.push_str(&out[pos..]);
            out = rebuilt;
        }

        out
    }

    let mut s = input.to_string();
    s = redact_prefixed_tokens(&s, "Bearer", 6, true);
    s = redact_prefixed_tokens(&s, "Basic", 6, true);
    s = redact_prefixed_tokens(&s, "sk-ant-", 8, false);
    s = redact_prefixed_tokens(&s, "sk-", 12, false);
    s = redact_prefixed_tokens(&s, "AIza", 16, false);
    s = redact_prefixed_tokens(&s, "ntn_", 8, false);
    s = redact_prefixed_tokens(&s, "secret_", 8, false);
    s = redact_prefixed_tokens(&s, "ya29.", 8, false);
    s = redact_prefixed_tokens(&s, "1//", 16, false);
    s = redact_kv_secrets(&s);
    s
}

pub(crate) fn is_allowed_proxy_url(raw_url: &str) -> Result<url::Url, String> {
    let trimmed = raw_url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|e| {
        format!(
            "Invalid proxy URL '{}': {}",
            redact_secrets(trimmed),
            redact_secrets(&e.to_string())
        )
    })?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Proxy URL must not contain embedded credentials".to_string());
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| "Proxy URL is missing a host".to_string())?
        .to_ascii_lowercase();

    match parsed.scheme() {
        "https" => {
            if !ALLOWED_HTTPS_HOSTS.contains(&host.as_str()) {
                return Err(format!(
                    "Host '{}' is not on the pStash integration allowlist",
                    host
                ));
            }
            match parsed.port() {
                None | Some(443) => Ok(parsed),
                Some(port) => Err(format!(
                    "HTTPS proxy port {} is not permitted (only default 443 is allowed)",
                    port
                )),
            }
        }
        "http" => {
            #[cfg(target_os = "ios")]
            {
                let _ = host;
                Err("Plain HTTP proxy is disabled on iOS".to_string())
            }
            #[cfg(not(target_os = "ios"))]
            {
                if !ALLOWED_LOOPBACK_HOSTS.contains(&host.as_str()) {
                    return Err(
                        "Plain HTTP proxy is restricted to localhost / 127.0.0.1 / [::1]"
                            .to_string(),
                    );
                }
                match parsed.port() {
                    Some(port) if ALLOWED_LOOPBACK_PORTS.contains(&port) => Ok(parsed),
                    Some(port) => Err(format!(
                        "Plain HTTP loopback port {} is not allowed (permitted: 11434, 47822, 47825)",
                        port
                    )),
                    None => Err(
                        "Plain HTTP loopback proxy requires an explicit allowed port (11434, 47822, or 47825)"
                            .to_string(),
                    ),
                }
            }
        }
        scheme => Err(format!("Unsupported URL scheme '{}'", scheme)),
    }
}

pub(crate) fn validate_redirect_hop(current: &url::Url, next: &url::Url) -> Result<bool, String> {
    if current.scheme() == "https" && next.scheme() != "https" {
        return Err(format!(
            "Blocked insecure HTTPS-to-{} redirect downgrade to '{}'",
            next.scheme(),
            next
        ));
    }

    is_allowed_proxy_url(next.as_str())
        .map_err(|reason| format!("Blocked disallowed redirect target: {}", reason))?;

    let same_origin = current.scheme() == next.scheme()
        && current.host_str().map(|h| h.to_ascii_lowercase())
            == next.host_str().map(|h| h.to_ascii_lowercase())
        && current.port_or_known_default() == next.port_or_known_default();

    Ok(same_origin)
}

pub(crate) fn validate_and_collect_headers(
    headers: Option<HashMap<String, String>>,
) -> Result<Vec<(HeaderName, HeaderValue)>, String> {
    let mut out = Vec::new();
    let Some(map) = headers else {
        return Ok(out);
    };
    for (k, v) in map {
        let lower = k.trim().to_ascii_lowercase();
        if FORBIDDEN_PROXY_HEADERS.contains(&lower.as_str()) {
            return Err(format!(
                "Forbidden or hop-by-hop request header '{}' is not permitted",
                k
            ));
        }
        let name = HeaderName::from_bytes(k.trim().as_bytes())
            .map_err(|_| format!("Invalid request header name '{}'", k))?;
        let value = HeaderValue::from_str(&v)
            .map_err(|_| format!("Invalid request header value for '{}'", k))?;
        out.push((name, value));
    }
    Ok(out)
}

fn is_text_like_content_type(content_type: Option<&str>) -> bool {
    let Some(ct) = content_type else {
        return false;
    };
    let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    mime.starts_with("text/")
        || mime == "application/json"
        || mime == "application/javascript"
        || mime == "application/xml"
        || mime == "application/x-www-form-urlencoded"
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiProxyRequest {
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    #[serde(default)]
    pub body_base64: Option<String>,
}

pub(crate) fn decode_proxy_request_body(
    body: Option<&str>,
    body_base64: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    if body.is_some() && body_base64.is_some() {
        return Err("ApiProxyRequest cannot specify both 'body' and 'bodyBase64'".to_string());
    }
    if let Some(b64) = body_base64 {
        let trimmed = b64.trim();
        let max_encoded_len = MAX_PROXY_REQUEST_BYTES.div_ceil(3) * 4;
        if trimmed.len() > max_encoded_len {
            return Err(format!(
                "Proxy base64 request body exceeds {} byte decoded cap",
                MAX_PROXY_REQUEST_BYTES
            ));
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(trimmed)
            .map_err(|e| format!("Invalid bodyBase64 payload: {}", e))?;
        if decoded.len() > MAX_PROXY_REQUEST_BYTES {
            return Err(format!(
                "Decoded proxy request body ({} bytes) exceeds {} byte cap",
                decoded.len(),
                MAX_PROXY_REQUEST_BYTES
            ));
        }
        return Ok(Some(decoded));
    }
    if let Some(text) = body {
        if text.len() > MAX_PROXY_REQUEST_BYTES {
            return Err(format!(
                "Proxy text request body ({} bytes) exceeds {} byte cap",
                text.len(),
                MAX_PROXY_REQUEST_BYTES
            ));
        }
        return Ok(Some(text.as_bytes().to_vec()));
    }
    Ok(None)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiProxyResponse {
    pub status: u16,
    pub ok: bool,
    pub text: String,
    pub headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,
}

/// Allowlisted CORS-free HTTP relay for scientific APIs, Notion, Google Workspace, and BYOK LLMs.
#[tauri::command]
pub async fn api_proxy_request(
    http_state: State<'_, IntegrationHttpClient>,
    req: ApiProxyRequest,
) -> Result<ApiProxyResponse, String> {
    let mut current_url = is_allowed_proxy_url(&req.url)?;
    let mut current_method =
        reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| format!("Invalid HTTP method '{}'", req.method))?;
    let mut current_headers = validate_and_collect_headers(req.headers)?;
    let mut current_body =
        decode_proxy_request_body(req.body.as_deref(), req.body_base64.as_deref())?;

    let client = http_state.client();
    let mut resp = None;

    for hop in 0..=MAX_PROXY_REDIRECTS {
        let mut header_map = HeaderMap::new();
        for (name, val) in &current_headers {
            header_map.insert(name.clone(), val.clone());
        }

        let mut builder = client.request(current_method.clone(), current_url.as_str());
        builder = builder.headers(header_map);
        if let Some(ref raw_bytes) = current_body {
            builder = builder.body(raw_bytes.clone());
        }

        let candidate = builder
            .send()
            .await
            .map_err(|e| {
                format!(
                    "Integration request failed: {}",
                    redact_secrets(&e.to_string())
                )
            })?;

        let status = candidate.status();
        if status.is_redirection() {
            if hop >= MAX_PROXY_REDIRECTS {
                return Err(format!(
                    "Too many redirects (maximum {} allowed)",
                    MAX_PROXY_REDIRECTS
                ));
            }
            let Some(loc_header) = candidate.headers().get(reqwest::header::LOCATION) else {
                resp = Some(candidate);
                break;
            };
            let loc_str = loc_header
                .to_str()
                .map_err(|_| "Redirect Location header is not valid ASCII".to_string())?;
            let next_url = current_url.join(loc_str).map_err(|e| {
                format!(
                    "Invalid redirect Location '{}': {}",
                    redact_secrets(loc_str),
                    redact_secrets(&e.to_string())
                )
            })?;
            let same_origin = validate_redirect_hop(&current_url, &next_url)?;

            if !same_origin {
                current_headers.retain(|(name, _)| !SENSITIVE_AUTH_HEADERS.contains(&name.as_str()));
            }

            if matches!(status.as_u16(), 301 | 302 | 303)
                && current_method != reqwest::Method::GET
                && current_method != reqwest::Method::HEAD
            {
                current_method = reqwest::Method::GET;
                current_body = None;
                current_headers.retain(|(name, _)| name.as_str() != "content-type");
            }

            current_url = next_url;
            continue;
        }

        resp = Some(candidate);
        break;
    }

    let mut resp = resp.ok_or_else(|| "Integration request produced no response".to_string())?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();

    if let Some(cl) = resp.content_length() {
        if cl > MAX_PROXY_RESPONSE_BYTES as u64 {
            return Err(format!(
                "Response size ({} bytes) exceeds {} byte proxy cap",
                cl, MAX_PROXY_RESPONSE_BYTES
            ));
        }
    }

    let mut resp_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val_str) = v.to_str() {
            resp_headers.insert(k.as_str().to_ascii_lowercase(), val_str.to_string());
        }
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading response body: {}", redact_secrets(&e.to_string())))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_PROXY_RESPONSE_BYTES {
            return Err(format!(
                "Response stream exceeded {} byte proxy cap",
                MAX_PROXY_RESPONSE_BYTES
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    let content_type = resp_headers.get("content-type").map(|s| s.as_str());
    let text_like = is_text_like_content_type(content_type);
    let utf8_res = std::str::from_utf8(&bytes);
    let bytes_base64 = if !text_like || utf8_res.is_err() {
        Some(base64::engine::general_purpose::STANDARD.encode(&bytes))
    } else {
        None
    };
    let text = match utf8_res {
        Ok(s) => s.to_string(),
        Err(_) => String::from_utf8_lossy(&bytes).into_owned(),
    };

    Ok(ApiProxyResponse {
        status,
        ok,
        text,
        headers: resp_headers,
        bytes_base64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_expected_scientific_and_integration_https_hosts() {
        let allowed = [
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=nuccore&id=NC_000913",
            "https://blast.ncbi.nlm.nih.gov/blast/Blast.cgi",
            "https://www.addgene.org/12345/",
            "https://media.addgene.org/data/plasmids/12/12345/sequence.gbk",
            "https://rest.uniprot.org/uniprotkb/P04637.json",
            "https://rest.ensembl.org/sequence/id/ENSG00000141510",
            "https://parts.igem.org/xml/part.BBa_E0040",
            "https://data.rcsb.org/rest/v1/core/entry/4HHB",
            "https://files.rcsb.org/download/4HHB.cif",
            "https://alphafold.ebi.ac.uk/api/prediction/P04637",
            "https://gggenome.dbcls.jp/hg38/2/GAGTCCGAGCAGAAGAAGAA.json",
            "https://api.notion.com/v1/pages",
            "https://www.googleapis.com/drive/v3/files",
            "https://api.anthropic.com/v1/messages",
            "https://api.openai.com/v1/responses",
            "https://generativelanguage.googleapis.com/v1beta/models",
        ];

        for u in allowed {
            assert!(
                is_allowed_proxy_url(u).is_ok(),
                "expected URL to be allowed: {}",
                u
            );
        }
    }

    #[test]
    fn rejects_arbitrary_ssrf_hosts_and_non_standard_https_ports() {
        let blocked = [
            "https://evil.example.com/exfiltrate",
            "https://169.254.169.254/latest/meta-data/",
            "https://127.0.0.1/admin",
            "http://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi",
            "https://api.openai.com:8443/v1/models",
            "file:///etc/passwd",
            "ftp://files.rcsb.org/pub/pdb/",
        ];

        for u in blocked {
            assert!(
                is_allowed_proxy_url(u).is_err(),
                "expected URL to be rejected: {}",
                u
            );
        }
    }

    #[test]
    fn rejects_embedded_credentials_in_url() {
        let err = is_allowed_proxy_url("https://user:secret@rest.uniprot.org/uniprotkb/P04637")
            .unwrap_err();
        assert!(err.contains("embedded credentials"), "unexpected error: {}", err);

        let err_user_only =
            is_allowed_proxy_url("https://token@api.notion.com/v1/users").unwrap_err();
        assert!(
            err_user_only.contains("embedded credentials"),
            "unexpected error: {}",
            err_user_only
        );
    }

    #[test]
    fn blocks_https_to_http_redirect_downgrade_and_tracks_origin() {
        let https_url = url::Url::parse("https://www.addgene.org/12345/").unwrap();
        let http_downgrade = url::Url::parse("http://127.0.0.1:11434/api/tags").unwrap();
        let err = validate_redirect_hop(&https_url, &http_downgrade).unwrap_err();
        assert!(
            err.contains("downgrade"),
            "expected downgrade error, got: {}",
            err
        );

        let same_origin_target = url::Url::parse("https://www.addgene.org/sequences/").unwrap();
        assert_eq!(
            validate_redirect_hop(&https_url, &same_origin_target).unwrap(),
            true
        );

        let cross_origin_target =
            url::Url::parse("https://media.addgene.org/data/plasmids/12345.gbk").unwrap();
        assert_eq!(
            validate_redirect_hop(&https_url, &cross_origin_target).unwrap(),
            false
        );

        let disallowed_redirect = url::Url::parse("https://attacker.invalid/steal").unwrap();
        assert!(validate_redirect_hop(&https_url, &disallowed_redirect).is_err());
    }

    #[test]
    fn rejects_forbidden_hop_by_hop_headers() {
        for forbidden in ["Host", "content-length", "Transfer-Encoding", "Proxy-Authorization", "Connection"] {
            let mut map = HashMap::new();
            map.insert(forbidden.to_string(), "value".to_string());
            let err = validate_and_collect_headers(Some(map)).unwrap_err();
            assert!(
                err.contains("Forbidden"),
                "expected forbidden header error for '{}', got: {}",
                forbidden,
                err
            );
        }

        let mut ok_map = HashMap::new();
        ok_map.insert("Accept".to_string(), "application/json".to_string());
        ok_map.insert("X-Custom-Header".to_string(), "pstash".to_string());
        let collected = validate_and_collect_headers(Some(ok_map)).unwrap();
        assert_eq!(collected.len(), 2);
    }

    #[test]
    fn decodes_body_base64_and_enforces_mutual_exclusion() {
        let raw = b"\x00\x01\x02pstash-binary\xff";
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        let decoded = decode_proxy_request_body(None, Some(&encoded))
            .unwrap()
            .expect("decoded bytes");
        assert_eq!(decoded, raw);

        // Text body works when base64 is None
        let text = decode_proxy_request_body(Some("{\"ok\":true}"), None)
            .unwrap()
            .expect("text bytes");
        assert_eq!(text, b"{\"ok\":true}");

        // Invalid base64 fails
        assert!(decode_proxy_request_body(None, Some("not!valid!base64")).is_err());

        // Specifying both body and bodyBase64 fails
        assert!(decode_proxy_request_body(Some("hi"), Some(&encoded)).is_err());
    }

    #[test]
    fn builds_hardened_rustls_client_without_panicking() {
        let http = IntegrationHttpClient::new();
        let _client = http.client();
    }

    #[test]
    fn redacts_query_api_keys_and_bearer_tokens_in_proxy_errors() {
        let bad_url = "not a url ?key=AIzaSyMOBILEQUERYSECRET123456789&api_key=ncbi_secret_987654&token=tok_xyz999";
        let err = is_allowed_proxy_url(bad_url).expect_err("invalid url");
        assert!(!err.contains("AIzaSyMOBILEQUERYSECRET"));
        assert!(!err.contains("ncbi_secret_987654"));
        assert!(!err.contains("tok_xyz999"));
        assert!(err.contains("[REDACTED]"));

        let bearer_msg = "Authorization: Bearer ntn_SECRETNOTION987654321 failed with sk-ant-api03-ANTHROPIC99999";
        let cleaned = redact_secrets(bearer_msg);
        assert!(!cleaned.contains("ntn_SECRETNOTION"));
        assert!(!cleaned.contains("ANTHROPIC99999"));
    }
}
