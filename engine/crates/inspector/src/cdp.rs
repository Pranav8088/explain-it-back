//! The wire: the tiny HTTP request that finds the debugger, and a blocking WebSocket carrying CDP JSON messages.
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(50);
const MAX_HTTP_BYTES: u64 = 1 << 20;

pub fn authority(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn connect(host: &str, port: u16) -> Result<TcpStream, String> {
    let addr = authority(host, port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("address did not resolve")?;
    let s = TcpStream::connect_timeout(&addr, IO_TIMEOUT).map_err(|e| e.to_string())?;
    let _ = s.set_nodelay(true);
    Ok(s)
}

/// Reads one HTTP response. The inspector does not always close the connection, so the body is read up to its
/// Content-Length (or until the peer closes when there is none).
fn read_response(s: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&raw[..end]).to_ascii_lowercase();
            let len = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok());
            if len.is_some_and(|n| raw.len() >= end + 4 + n) {
                return Ok(raw);
            }
        }
        if raw.len() as u64 > MAX_HTTP_BYTES {
            return Err("the inspector's reply was too large".into());
        }
        match s.read(&mut chunk) {
            Ok(0) => return Ok(raw),
            Ok(n) => raw.extend_from_slice(&chunk[..n]),
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// `GET /json/list`, returning the id (last path segment) of the first Node debugger target.
pub fn find_target(host: &str, port: u16) -> Result<String, String> {
    let mut s = connect(host, port).map_err(|e| format!("nothing is listening for the inspector on {}: {e}", authority(host, port)))?;
    s.set_read_timeout(Some(IO_TIMEOUT)).ok();
    s.set_write_timeout(Some(IO_TIMEOUT)).ok();
    write!(s, "GET /json/list HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n", authority(host, port)).map_err(|e| e.to_string())?;
    let raw = read_response(&mut s)?;
    let text = String::from_utf8_lossy(&raw);
    let body = text.split_once("\r\n\r\n").map(|(_, b)| b).ok_or("not an HTTP response")?;
    // The inspector answers with a Content-Length body; tolerate chunk framing by slicing out the JSON array.
    let (start, end) = (body.find('[').ok_or("no target list in the response")?, body.rfind(']').ok_or("no target list in the response")?);
    let list: Vec<Value> = serde_json::from_str(&body[start..=end]).map_err(|e| format!("unreadable target list: {e}"))?;
    list.iter()
        .filter_map(|t| t.get("webSocketDebuggerUrl").and_then(Value::as_str))
        .filter_map(|u| u.rsplit('/').next())
        // Only the id is taken from the reply; the address is always the one the caller asked for.
        .find(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-'))
        .map(str::to_string)
        .ok_or_else(|| "the process exposes no debuggable target".to_string())
}

pub struct Cdp {
    ws: WebSocket<TcpStream>,
    next_id: u64,
    events: VecDeque<Value>,
}

pub enum Poll {
    Message,
    Idle,
    Closed,
}

impl Cdp {
    pub fn open(host: &str, port: u16, target: &str) -> Result<Cdp, String> {
        let s = connect(host, port)?;
        s.set_read_timeout(Some(IO_TIMEOUT)).ok();
        s.set_write_timeout(Some(IO_TIMEOUT)).ok();
        let url = format!("ws://{}/{target}", authority(host, port));
        let (ws, _) = tungstenite::client(url.as_str(), s).map_err(|e| format!("the inspector refused the WebSocket: {e}"))?;
        ws.get_ref().set_read_timeout(Some(POLL)).ok();
        Ok(Cdp { ws, next_id: 0, events: VecDeque::new() })
    }

    /// Sends a command without waiting. Returns its id.
    pub fn send(&mut self, method: &str, params: Value) -> Result<u64, String> {
        self.next_id += 1;
        let msg = json!({ "id": self.next_id, "method": method, "params": params });
        self.ws.send(Message::text(msg.to_string())).map_err(|e| e.to_string())?;
        Ok(self.next_id)
    }

    /// Reads at most one message, queueing events and returning responses.
    fn read_one(&mut self, out: &mut Option<Value>) -> Poll {
        match self.ws.read() {
            Ok(Message::Text(t)) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                    if v.get("id").is_some() {
                        *out = Some(v);
                    } else {
                        self.events.push_back(v);
                    }
                }
                Poll::Message
            }
            Ok(Message::Close(_)) => Poll::Closed,
            Ok(_) => Poll::Message,
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => Poll::Idle,
            Err(_) => Poll::Closed,
        }
    }

    /// Sends a command and waits for its response; events that arrive meanwhile are kept for [`Cdp::next_event`].
    pub fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.send(method, params)?;
        let deadline = Instant::now() + IO_TIMEOUT;
        loop {
            let mut resp = None;
            match self.read_one(&mut resp) {
                Poll::Closed => return Err("the inspector connection closed".into()),
                Poll::Idle if Instant::now() >= deadline => return Err(format!("{method} timed out")),
                _ => {}
            }
            if let Some(r) = resp {
                if r.get("id").and_then(Value::as_u64) == Some(id) {
                    return match r.get("error") {
                        Some(e) => Err(format!("{method}: {}", e.get("message").and_then(Value::as_str).unwrap_or("failed"))),
                        None => Ok(r.get("result").cloned().unwrap_or(Value::Null)),
                    };
                }
            }
        }
    }

    /// The next queued or newly arrived event, waiting at most one poll interval. `Err` when the connection is gone.
    pub fn next_event(&mut self) -> Result<Option<Value>, ()> {
        if let Some(e) = self.events.pop_front() {
            return Ok(Some(e));
        }
        let mut resp = None;
        match self.read_one(&mut resp) {
            Poll::Closed => Err(()),
            _ => Ok(self.events.pop_front()),
        }
    }

    /// Forgets queued events. `Runtime.enable` replays the console messages the process buffered earlier; they are history.
    pub fn clear_events(&mut self) {
        self.events.clear();
    }

    pub fn close(&mut self) {
        let _ = self.ws.close(None);
        let _ = self.ws.flush();
    }
}
