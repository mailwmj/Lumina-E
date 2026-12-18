use super::{screenshot, FeedbackDraft, FeedbackError};
use regex::Regex;
use serde_json::json;
use std::time::Duration;
use url::Url;

pub(super) fn destination(dsn: Option<&str>) -> Result<Url, FeedbackError> {
    use FeedbackError::NotConfigured;
    let pattern = Regex::new(
        r"^https://([a-zA-Z0-9]{16,64})@(o[0-9]+\.ingest(?:\.[a-z0-9-]+)?\.sentry\.io)/([0-9]+)/?$",
    )
    .unwrap();
    let parts = pattern
        .captures(dsn.ok_or(NotConfigured)?.trim())
        .ok_or(NotConfigured)?;
    Url::parse(&format!(
        "https://{}/api/{}/envelope/?sentry_key={}&sentry_version=7",
        &parts[2], &parts[3], &parts[1]
    ))
    .map_err(|_| NotConfigured)
}

pub(super) struct Report {
    id: String,
    body: Vec<u8>,
}

fn attach(body: &mut Vec<u8>, filename: &str, mime: &str, data: &[u8]) {
    let header =
        json!({"type":"attachment", "length":data.len(), "filename":filename, "content_type":mime});
    body.extend_from_slice(format!("\n{header}\n").as_bytes());
    body.extend_from_slice(data);
}

// Automatic reports contain a single validated signature, without any attachments.
pub(super) fn failure_envelope(signature: &str) -> Report {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let header = json!({"event_id":id,"sent_at":chrono::Utc::now().to_rfc3339()});
    let item = json!({"type":"event"});
    let event = json!({
        "event_id":id,"level":"error","platform":"native",
        "timestamp":chrono::Utc::now().to_rfc3339(),
        "message":format!("Lumina {signature}"),
        "release":format!("lumina@{}",env!("CARGO_PKG_VERSION")),
        "environment":if cfg!(debug_assertions){"development"}else{"production"},
        "tags":{"os":std::env::consts::OS,"arch":std::env::consts::ARCH},
    });
    Report {
        id,
        body: format!("{header}\n{item}\n{event}").into_bytes(),
    }
}

pub(super) fn envelope(draft: FeedbackDraft, diagnostics: &str) -> Result<Report, FeedbackError> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let header = json!({"event_id":id, "sent_at":chrono::Utc::now().to_rfc3339()});
    let item = json!({"type":"feedback"});
    let feedback = json!({
        "event_id":id, "type":"feedback", "level":"info",
        "release":format!("lumina@{}", env!("CARGO_PKG_VERSION")),
        "environment":if cfg!(debug_assertions) { "development" } else { "production" },
        "tags":{"os": std::env::consts::OS, "arch": std::env::consts::ARCH},
        "contexts":{"feedback":{"message":draft.message.trim()}}
    });
    let mut body = format!("{header}\n{item}\n{feedback}").into_bytes();
    attach(
        &mut body,
        "diagnostics.log",
        "text/plain",
        diagnostics.as_bytes(),
    );
    for (index, encoded) in draft.screenshots.iter().enumerate() {
        let jpeg = screenshot(encoded)?;
        attach(
            &mut body,
            &format!("screenshot-{}.jpg", index + 1),
            "image/jpeg",
            &jpeg,
        );
    }
    Ok(Report { id, body })
}

pub(super) async fn deliver(destination: Url, report: Report) -> Result<String, FeedbackError> {
    use FeedbackError::DeliveryFailed;
    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| DeliveryFailed)?
        .post(destination)
        .header("Content-Type", "application/x-sentry-envelope")
        .body(report.body)
        .send()
        .await
        .map_err(|_| DeliveryFailed)?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(FeedbackError::RateLimited);
    }
    if !response.status().is_success() {
        return Err(DeliveryFailed);
    }
    #[derive(serde::Deserialize)]
    struct Receipt {
        id: String,
    }
    let receipt = response
        .json::<Receipt>()
        .await
        .map_err(|_| DeliveryFailed)?;
    if receipt.id != report.id {
        return Err(DeliveryFailed);
    }
    Ok(report.id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[tokio::test]
    async fn automatic_signature_is_a_single_event_and_validates_the_local_receipt() {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!(
            "http://{}/envelope",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut size = None;
            for line in reader.by_ref().lines() {
                let line = line.unwrap();
                if line.is_empty() {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length: ") {
                    size = Some(n.parse().unwrap());
                }
            }
            let mut body = vec![0; size.unwrap()];
            reader.read_exact(&mut body).unwrap();
            let parts: Vec<Value> = body
                .split(|b| *b == b'\n')
                .map(|s| serde_json::from_slice(s).unwrap())
                .collect();
            assert_eq!(parts.len(), 3);
            assert_eq!(parts[1]["type"], "event");
            assert_eq!(parts[2]["message"], "Lumina no-clean-exit");
            assert!(parts[2].get("user").is_none() && parts[2].get("contexts").is_none());
            let reply = json!({"id":parts[0]["event_id"]}).to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                reply.len(),
                reply
            )
            .unwrap();
        });
        let report = failure_envelope("no-clean-exit");
        let expected = report.id.clone();
        assert_eq!(deliver(url, report).await.unwrap(), expected);
        server.join().unwrap();
    }

    #[test]
    fn only_accept_public_sentry_cloud_destinations() {
        let dsn = "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o42.ingest.us.sentry.io/123";
        let url = destination(Some(dsn)).unwrap();
        assert_eq!(url.path(), "/api/123/envelope/");
        assert!(destination(None).is_err());
        for bad in [
            dsn.replace("https:", "http:"),
            dsn.replace('@', ":secret@"),
            dsn.replace(".io/", ".io.invalid/"),
        ] {
            assert_eq!(destination(Some(&bad)), Err(FeedbackError::NotConfigured));
        }
    }

    #[test]
    fn feedback_and_attachments_share_one_envelope_with_exact_byte_lengths() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let draft = FeedbackDraft {
            message: "test\nfeedback".into(),
            screenshots: vec![STANDARD.encode(include_bytes!("../../../icons/32x32.png"))],
        };
        let report = envelope(draft, "check\n✓").unwrap();
        let mut lines = report.body.splitn(7, |b| *b == b'\n');
        let parse = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).unwrap();
        assert_eq!(parse(lines.next().unwrap())["event_id"], report.id);
        assert_eq!(parse(lines.next().unwrap())["type"], "feedback");
        let event = parse(lines.next().unwrap());
        assert_eq!(event["event_id"], report.id);
        assert_eq!(event["contexts"]["feedback"]["message"], "test\nfeedback");
        let logs = parse(lines.next().unwrap());
        assert_eq!(logs["length"], "check\n✓".len());
        assert_eq!(lines.next().unwrap(), b"check");
        assert_eq!(lines.next().unwrap(), "✓".as_bytes());
        let rest = lines.next().unwrap();
        let p = rest.iter().position(|b| *b == b'\n').unwrap();
        let screenshot = parse(&rest[..p]);
        assert_eq!(screenshot["length"], rest.len() - p - 1);
        assert_eq!(
            image::guess_format(&rest[p + 1..]).unwrap(),
            image::ImageFormat::Jpeg
        );
    }
}
