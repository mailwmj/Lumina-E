use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::collections::BTreeMap;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::mpsc,
    task::JoinHandle,
};

#[derive(Debug, Serialize)]
pub(super) enum Body {
    Json(String),
    Multipart(Vec<String>),
}

pub(super) struct Capture {
    pub path: String,
    pub body: Body,
}

pub(super) struct WireServer {
    pub url: String,
    requests: mpsc::UnboundedReceiver<Capture>,
    task: JoinHandle<()>,
}

impl WireServer {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1beta", listener.local_addr().unwrap());
        let (sender, requests) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let path = line.split_whitespace().nth(1).unwrap().to_owned();
                let mut headers = BTreeMap::new();
                loop {
                    line.clear();
                    assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    let (name, value) = line.split_once(':').unwrap();
                    headers.insert(name.to_ascii_lowercase(), value.trim().to_owned());
                }
                let mut body = vec![0; headers["content-length"].parse().unwrap()];
                stream.read_exact(&mut body).await.unwrap();
                let body = match headers["content-type"].as_str() {
                    "application/json" => Body::Json(String::from_utf8(body).unwrap()),
                    content_type => {
                        let boundary = content_type.strip_prefix("multipart/form-data; boundary=").unwrap();
                        let delimiter = format!("\r\n--{boundary}");
                        let mut sections = body.strip_prefix(format!("--{boundary}").as_bytes()).unwrap();
                        let mut parts = Vec::new();
                        while sections != b"--\r\n" {
                            sections = sections.strip_prefix(b"\r\n").unwrap();
                            let end = sections.windows(delimiter.len()).position(|w| w == delimiter.as_bytes()).unwrap();
                            parts.push(STANDARD.encode(&sections[..end]));
                            sections = &sections[end + delimiter.len()..];
                        }
                        Body::Multipart(parts)
                    }
                };
                sender.send(Capture { path, body }).unwrap();
                let response = r#"{"data":[{"url":"https://upstream.invalid/result.png"}]}"#;
                stream.get_mut().write_all(format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response.len(), response,
                ).as_bytes()).await.unwrap();
            }
        });
        Self { url, requests, task }
    }

    pub fn take(&mut self) -> Capture {
        self.requests.try_recv().unwrap()
    }

    pub fn assert_empty(&mut self) {
        assert!(matches!(self.requests.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
    }
}

impl Drop for WireServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default, Serialize)]
pub(super) struct WireGoldens {
    cases: Vec<(String, serde_json::Value)>,
    multipart_parts: Vec<String>,
}

impl WireGoldens {
    pub fn push(&mut self, name: String, capture: Option<Capture>) {
        use serde_json::json;
        let value = match capture {
            Some(Capture { path, body: Body::Json(json) }) => json!([path, json]),
            Some(Capture { path, body: Body::Multipart(parts) }) => {
                let indices: Vec<_> = parts.into_iter().map(|part| {
                    if let Some(index) = self.multipart_parts.iter().position(|p| p == &part) {
                        return index;
                    }
                    self.multipart_parts.push(part);
                    self.multipart_parts.len() - 1
                }).collect();
                json!([path, indices])
            }
            None => json!(null),
        };
        self.cases.push((name, value));
    }

    pub fn assert_matches(&self, expected: &str) {
        let actual = serde_json::to_value(self).unwrap();
        let expected: serde_json::Value = serde_json::from_str(expected).unwrap();
        let cases = actual["cases"].as_array().unwrap();
        let expected_cases = expected["cases"].as_array().unwrap();
        assert_eq!(cases.len(), expected_cases.len());
        for (actual, expected) in cases.iter().zip(expected_cases) {
            assert_eq!(actual, expected);
        }
        assert_eq!(actual["multipart_parts"], expected["multipart_parts"]);
    }
}
