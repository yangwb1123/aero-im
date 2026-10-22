//! Local HTTP fixture: fully reads a bounded request, never logs headers/body.
use super::*;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(super) const OPERATION: &str = "d21_completion";
pub(super) const KIND: &str = "d21_completion";
pub(super) const ESTIMATE: u64 = 5_000;

#[derive(Clone)]
pub(super) struct CompletionRequest {
    pub(super) model: Option<&'static str>,
    pub(super) system: String,
    pub(super) messages: Vec<ChatMsg>,
    pub(super) max_tokens: u32,
}

impl Default for CompletionRequest {
    fn default() -> Self {
        Self {
            model: None,
            system: "synthetic system".into(),
            messages: vec![
                ChatMsg::user("synthetic question"),
                ChatMsg::assistant("prior"),
            ],
            max_tokens: 200,
        }
    }
}

impl CompletionRequest {
    pub(super) async fn call(
        &self,
        service: &AiService,
        client: &AnthropicClient,
        context: UsageContext,
    ) -> Result<(String, Usage)> {
        service
            .complete_model_accounted(
                client,
                context,
                OPERATION,
                KIND,
                ESTIMATE,
                self.model,
                &self.system,
                &self.messages,
                self.max_tokens,
            )
            .await
    }
}

pub(super) fn changed_inputs() -> Vec<(&'static str, CompletionRequest)> {
    let base = CompletionRequest::default();
    let mut cases = Vec::new();
    let mut changed = base.clone();
    changed.system.push(' ');
    cases.push(("system", changed));
    let mut changed = base.clone();
    changed.messages[0].content.push(' ');
    cases.push(("content", changed));
    let mut changed = base.clone();
    changed.messages[0].role = "assistant".into();
    cases.push(("role", changed));
    let mut changed = base.clone();
    changed.messages[1].content.push(' ');
    cases.push(("later_content", changed));
    let mut changed = base.clone();
    changed.messages[1].role = "user".into();
    cases.push(("later_role", changed));
    let mut changed = base.clone();
    changed.messages.push(ChatMsg::user("extra"));
    cases.push(("append_message", changed));
    let mut changed = base.clone();
    changed.messages.reverse();
    cases.push(("order", changed));
    let mut changed = base.clone();
    changed.messages.pop();
    cases.push(("message_count", changed));
    let mut changed = base.clone();
    changed.model = Some("other-model");
    cases.push(("explicit_model", changed));
    let mut changed = base;
    changed.max_tokens += 1;
    cases.push(("max_tokens", changed));
    cases
}

#[derive(Clone, Copy)]
pub(super) enum ResponseMode {
    Success,
    Rejected,
    Ambiguous,
}

pub(super) struct CompletionProvider {
    url: String,
    calls: Arc<AtomicUsize>,
    pub(super) request: Arc<Mutex<Option<serde_json::Value>>>,
    received: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    task: tokio::task::JoinHandle<()>,
}

impl CompletionProvider {
    pub(super) async fn start(mode: ResponseMode, held: bool) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let request = Arc::new(Mutex::new(None));
        let received = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let (count, captured, signal, gate) = (
            calls.clone(),
            request.clone(),
            received.clone(),
            release.clone(),
        );
        let task = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let body = tokio::time::timeout(Duration::from_secs(5), read_request(&mut socket))
                    .await
                    .expect("bounded HTTP read");
                let json: serde_json::Value = serde_json::from_slice(&body).expect("JSON request");
                *captured.lock().unwrap() = Some(json);
                count.fetch_add(1, Ordering::SeqCst);
                signal.notify_one();
                if held {
                    gate.notified().await;
                }
                let (status, body) = match mode {
                    ResponseMode::Success => (
                        "200 OK",
                        serde_json::json!({
                            "content": [{"type": "text", "text": "synthetic durable answer"}],
                            "usage": {"input_tokens": 100, "output_tokens": 10}
                        })
                        .to_string(),
                    ),
                    ResponseMode::Rejected => (
                        "400 Bad Request",
                        "{\"error\":\"synthetic rejection\"}".into(),
                    ),
                    ResponseMode::Ambiguous => ("200 OK", "not-json".into()),
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                // A caller may have cancelled after the complete request arrived.
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        Self {
            url,
            calls,
            request,
            received,
            release,
            task,
        }
    }

    pub(super) fn client(&self, model: &str) -> Arc<AnthropicClient> {
        Arc::new(AnthropicClient::new("synthetic-local-key", model).with_base_url(&self.url))
    }

    pub(super) fn count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    pub(super) async fn wait_for_call(&self) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while self.count() == 0 {
                self.received.notified().await;
            }
        })
        .await
        .expect("provider received the complete request");
    }

    pub(super) fn release(&self) {
        self.release.notify_one();
    }
}

impl Drop for CompletionProvider {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn read_request(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
    const HEADER_LIMIT: usize = 16 * 1_024;
    const BODY_LIMIT: usize = 64 * 1_024;
    let mut request = Vec::new();
    let mut buffer = [0_u8; 4_096];
    let end = loop {
        let n = socket.read(&mut buffer).await.unwrap();
        assert_ne!(n, 0, "complete HTTP headers");
        request.extend_from_slice(&buffer[..n]);
        if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            assert!(end <= HEADER_LIMIT);
            break end + 4;
        }
        assert!(request.len() <= HEADER_LIMIT);
    };
    let headers = std::str::from_utf8(&request[..end]).unwrap();
    let length: usize = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse().unwrap())
        })
        .expect("known bounded content length");
    assert!(length <= BODY_LIMIT);
    while request.len() < end + length {
        let n = socket.read(&mut buffer).await.unwrap();
        assert_ne!(n, 0, "complete HTTP body");
        request.extend_from_slice(&buffer[..n]);
        assert!(request.len() <= HEADER_LIMIT + BODY_LIMIT + buffer.len());
    }
    assert_eq!(request.len(), end + length);
    request.split_off(end)
}
