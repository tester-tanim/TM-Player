//! Optional LAN remote control: a tiny HTTP server that serves a phone-friendly
//! page and forwards commands to the UI. Off by default; every request needs a PIN.

use serde::Serialize;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const PAGE: &str = include_str!("remote_page.html");
const MAX_FAILED_PINS: u32 = 10;
const MAX_CONNECTIONS: usize = 16;

/// Failed-PIN count and lockout expiry (unix seconds), tracked per client address.
type Limiter = Mutex<HashMap<IpAddr, (u32, u64)>>;
const LOCKOUT_SECS: u64 = 60;

#[derive(Serialize, Clone)]
pub struct RemoteInfo {
    pub url: String,
    pub pin: String,
    pub port: u16,
}

#[derive(Serialize, Clone)]
struct RemoteCommand {
    cmd: String,
    value: Option<f64>,
}

struct Running {
    stop: Arc<AtomicBool>,
    info: RemoteInfo,
}

#[derive(Default)]
pub struct RemoteServer {
    running: Mutex<Option<Running>>,
    state_json: Arc<Mutex<String>>,
}

fn random_pin() -> String {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    format!("{:06}", hasher.finish() % 1_000_000)
}

fn local_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    // Connecting a UDP socket sends nothing; it just selects the outbound interface.
    socket.connect("8.8.8.8:80").ok()?;
    socket.local_addr().ok().map(|addr| addr.ip())
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then_some(value)
    })
}

fn respond(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
}

#[allow(clippy::too_many_arguments)]
fn handle(
    mut stream: TcpStream,
    pin: &str,
    emit: &dyn Fn(RemoteCommand),
    state_json: &Mutex<String>,
    peer: IpAddr,
    limiter: &Limiter,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buffer = [0u8; 4096];
    let Ok(read) = stream.read(&mut buffer) else {
        return;
    };
    let request = String::from_utf8_lossy(&buffer[..read]);
    let Some(first_line) = request.lines().next() else {
        return;
    };
    let mut parts = first_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return;
    };
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let locked_until = limiter
        .lock()
        .map(|map| map.get(&peer).map(|entry| entry.1).unwrap_or(0))
        .unwrap_or(0);
    if now < locked_until {
        respond(&mut stream, "429 Too Many Requests", "text/plain", "Too many wrong PIN attempts. Try again later.");
        return;
    }

    // Block cross-site requests from web pages: a browser-sent Origin must match this host.
    let header = |name: &str| {
        request.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim().to_string())
        })
    };
    if let Some(origin) = header("origin") {
        let host = header("host").unwrap_or_default();
        let same_origin = origin
            .strip_prefix("http://")
            .is_some_and(|origin_host| origin_host == host);
        if !same_origin {
            respond(&mut stream, "403 Forbidden", "text/plain", "Cross-origin requests are not allowed.");
            return;
        }
    }

    if path == "/" && method == "GET" {
        respond(&mut stream, "200 OK", "text/html; charset=utf-8", PAGE);
        return;
    }

    let supplied = query_param(query, "pin").unwrap_or("");
    let pin_ok = supplied.len() == pin.len()
        && supplied
            .bytes()
            .zip(pin.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    if !pin_ok {
        if let Ok(mut map) = limiter.lock() {
            if map.len() > 1024 {
                map.clear();
            }
            let entry = map.entry(peer).or_insert((0, 0));
            entry.0 += 1;
            if entry.0 >= MAX_FAILED_PINS {
                entry.0 = 0;
                entry.1 = now + LOCKOUT_SECS;
            }
        }
        respond(&mut stream, "403 Forbidden", "application/json", "{\"error\":\"bad pin\"}");
        return;
    }
    if let Ok(mut map) = limiter.lock() {
        map.remove(&peer);
    }

    match (method, path) {
        ("GET", "/api/state") => {
            let body = state_json
                .lock()
                .map(|state| state.clone())
                .unwrap_or_default();
            let body = if body.is_empty() { "{}".to_string() } else { body };
            respond(&mut stream, "200 OK", "application/json", &body);
        }
        ("POST", "/api/cmd") => {
            let cmd = query_param(query, "cmd").unwrap_or("");
            const ALLOWED: [&str; 9] = [
                "toggle", "next", "prev", "seek", "seekby", "volume", "mute", "fullscreen", "shuffle",
            ];
            if !ALLOWED.contains(&cmd) {
                respond(&mut stream, "400 Bad Request", "application/json", "{\"error\":\"unknown command\"}");
                return;
            }
            let value = query_param(query, "value").and_then(|v| v.parse::<f64>().ok());
            emit(RemoteCommand { cmd: cmd.to_string(), value });
            respond(&mut stream, "200 OK", "application/json", "{\"ok\":true}");
        }
        _ => respond(&mut stream, "404 Not Found", "text/plain", "Not found"),
    }
}

impl RemoteServer {
    pub fn start(&self, app: AppHandle) -> Result<RemoteInfo, String> {
        let mut running = self.running.lock().map_err(|_| "remote lock failed".to_string())?;
        if let Some(existing) = running.as_ref() {
            return Ok(existing.info.clone());
        }

        let mut listener = None;
        let mut port = 8765u16;
        for candidate in 8765u16..8775 {
            if let Ok(bound) = TcpListener::bind(("0.0.0.0", candidate)) {
                listener = Some(bound);
                port = candidate;
                break;
            }
        }
        let listener = listener.ok_or_else(|| "No free port found for the remote (8765-8774).".to_string())?;
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;

        let pin = random_pin();
        let ip = local_ip()
            .map(|ip| ip.to_string())
            .unwrap_or_else(|| "localhost".to_string());
        let info = RemoteInfo {
            url: format!("http://{ip}:{port}/"),
            pin: pin.clone(),
            port,
        };

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let state_json = Arc::clone(&self.state_json);
        let limiter: Arc<Limiter> = Arc::new(Mutex::new(HashMap::new()));
        let active = Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, peer_addr)) => {
                        if active.load(Ordering::Relaxed) >= MAX_CONNECTIONS {
                            drop(stream);
                            continue;
                        }
                        active.fetch_add(1, Ordering::Relaxed);
                        let active = Arc::clone(&active);
                        let pin = pin.clone();
                        let app = app.clone();
                        let state_json = Arc::clone(&state_json);
                        let limiter = Arc::clone(&limiter);
                        std::thread::spawn(move || {
                            let emit = |command: RemoteCommand| {
                                let _ = app.emit("remote-command", command);
                            };
                            handle(stream, &pin, &emit, &state_json, peer_addr.ip(), &limiter);
                            active.fetch_sub(1, Ordering::Relaxed);
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(60));
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(200)),
                }
            }
        });

        *running = Some(Running { stop, info: info.clone() });
        Ok(info)
    }

    pub fn stop(&self) {
        if let Ok(mut running) = self.running.lock() {
            if let Some(existing) = running.take() {
                existing.stop.store(true, Ordering::Relaxed);
            }
        }
    }

    pub fn status(&self) -> Option<RemoteInfo> {
        self.running
            .lock()
            .ok()
            .and_then(|running| running.as_ref().map(|r| r.info.clone()))
    }

    pub fn set_state(&self, json: String) {
        if let Ok(mut state) = self.state_json.lock() {
            *state = json;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    fn request(raw: &str, pin: &str, state: &str) -> (String, Vec<(String, Option<f64>)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let seen: Arc<StdMutex<Vec<(String, Option<f64>)>>> = Arc::new(StdMutex::new(Vec::new()));
        let seen_in_thread = Arc::clone(&seen);
        let state = Mutex::new(state.to_string());
        let pin = pin.to_string();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let emit = |command: RemoteCommand| {
                seen_in_thread.lock().unwrap().push((command.cmd, command.value));
            };
            handle(stream, &pin, &emit, &state, "127.0.0.1".parse().unwrap(), &Mutex::new(HashMap::new()));
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client.write_all(raw.as_bytes()).unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        server.join().unwrap();
        let commands = seen.lock().unwrap().clone();
        (response, commands)
    }

    #[test]
    fn serves_the_page_without_a_pin() {
        let (response, _) = request("GET / HTTP/1.1

", "123456", "{}");
        assert!(response.starts_with("HTTP/1.1 200"));
        assert!(response.contains("TM Player Remote"));
    }

    #[test]
    fn rejects_wrong_pin_and_does_not_emit() {
        let (response, commands) =
            request("POST /api/cmd?pin=000000&cmd=toggle HTTP/1.1

", "123456", "{}");
        assert!(response.starts_with("HTTP/1.1 403"));
        assert!(commands.is_empty());
    }

    #[test]
    fn forwards_commands_with_the_right_pin() {
        let (response, commands) = request(
            "POST /api/cmd?pin=123456&cmd=seek&value=42.5 HTTP/1.1

",
            "123456",
            "{}",
        );
        assert!(response.starts_with("HTTP/1.1 200"));
        assert_eq!(commands, vec![("seek".to_string(), Some(42.5))]);
    }

    #[test]
    fn refuses_unknown_commands_and_get_for_commands() {
        let (response, commands) =
            request("POST /api/cmd?pin=123456&cmd=format_disk HTTP/1.1

", "123456", "{}");
        assert!(response.starts_with("HTTP/1.1 400"));
        assert!(commands.is_empty());
        let (response, commands) =
            request("GET /api/cmd?pin=123456&cmd=toggle HTTP/1.1

", "123456", "{}");
        assert!(response.starts_with("HTTP/1.1 404"));
        assert!(commands.is_empty());
    }

    #[test]
    fn rejects_cross_origin_requests_even_with_the_right_pin() {
        let (response, commands) = request(
            "POST /api/cmd?pin=123456&cmd=toggle HTTP/1.1\r\nHost: 192.168.1.5:8765\r\nOrigin: http://evil.example\r\n\r\n",
            "123456",
            "{}",
        );
        assert!(response.starts_with("HTTP/1.1 403"));
        assert!(commands.is_empty());
        let (response, commands) = request(
            "POST /api/cmd?pin=123456&cmd=toggle HTTP/1.1\r\nHost: 192.168.1.5:8765\r\nOrigin: http://192.168.1.5:8765\r\n\r\n",
            "123456",
            "{}",
        );
        assert!(response.starts_with("HTTP/1.1 200"));
        assert_eq!(commands.len(), 1);
    }

    #[test]
    fn locks_out_a_client_after_repeated_wrong_pins() {
        let limiter: Limiter = Mutex::new(HashMap::new());
        let peer: IpAddr = "10.0.0.9".parse().unwrap();
        let other: IpAddr = "10.0.0.10".parse().unwrap();
        let state = Mutex::new(String::new());
        let noop = |_: RemoteCommand| {};
        let attempt = |from: IpAddr, pin: &str| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let mut client = TcpStream::connect(addr).unwrap();
            let (stream, _) = listener.accept().unwrap();
            client
                .write_all(format!("GET /api/state?pin={pin} HTTP/1.1\r\n\r\n").as_bytes())
                .unwrap();
            handle(stream, "123456", &noop, &state, from, &limiter);
            let mut response = String::new();
            client.read_to_string(&mut response).unwrap();
            response
        };
        for _ in 0..MAX_FAILED_PINS {
            assert!(attempt(peer, "000000").starts_with("HTTP/1.1 403"));
        }
        // The attacker is locked out, even with the correct PIN...
        assert!(attempt(peer, "123456").starts_with("HTTP/1.1 429"));
        // ...but a different device on the network is not.
        assert!(attempt(other, "123456").starts_with("HTTP/1.1 200"));
    }

    #[test]
    fn returns_state_json_with_the_right_pin() {
        let (response, _) = request(
            "GET /api/state?pin=123456 HTTP/1.1

",
            "123456",
            "{\"title\":\"Song\"}",
        );
        assert!(response.contains("\"title\":\"Song\""));
    }
}
