//! What the App view opens for each version. A door passes everything on to its app and adds what two
//! copies side by side need. Browsers keep cookies per host and not per port, so without it signing in to
//! one version signs you out of the other. It can also sign someone in and take a check's steps, right in
//! the page.

use crate::browser::{Step, FIND, HANDS};
use crate::preview::Place;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

/// What the door answers itself starts with this.
const OWN: &str = "/__perspica/";

/// Something to do in the page: one of a check's steps, or going somewhere.
#[derive(Clone, serde::Serialize)]
#[serde(untagged)]
pub enum Act {
    Go { go: String },
    Take(Step),
}

#[derive(Clone, Default, serde::Serialize)]
pub struct Job {
    id: String,
    pub acts: Vec<Act>,
    /// How many of them sign someone in.
    pub signing: usize,
    /// The one it's at.
    at: usize,
    #[serde(skip)]
    pub cookies: BTreeMap<String, String>,
}

/// What someone did by hand in the two versions since they were started.
#[derive(Default)]
pub struct Hand {
    /// They clicked or typed. Until then only the pages themselves send anything.
    used: AtomicBool,
    /// Something was sent since that may have saved something.
    pub changed: AtomicBool,
    /// When something was last sent that may have saved something, by anyone.
    sent: Mutex<Option<std::time::Instant>>,
}

impl Hand {
    /// Someone clicked or typed. What that sent can get here before the news of the click does.
    pub fn use_it(&self) {
        let just_now = self.sent.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| t.elapsed().as_secs() < 2);
        if !self.used.swap(true, Relaxed) && just_now { self.changed.store(true, Relaxed); }
    }

    fn send(&self) {
        *self.sent.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
        if self.used.load(Relaxed) { self.changed.store(true, Relaxed); }
    }
}

pub struct Door {
    pub port: u16,
    shared: Arc<Shared>,
    tasks: Vec<tokio::task::AbortHandle>,
}

struct Shared {
    /// Put before the name of every cookie, so each version only gets its own.
    prefix: String,
    /// The app's ports, and the door for each.
    ports: Vec<(u16, u16)>,
    place: Place,
    client: reqwest::Client,
    job: Mutex<Option<Job>>,
    hand: Arc<Hand>,
    alone: Arc<AtomicBool>,
}

impl Door {
    /// `alone` is set once the app asks browsers to keep it apart from other sites. Such an app only works in a
    /// frame when the page around it asks for the same.
    pub async fn open(place: Place, prefix: String, hand: Arc<Hand>, alone: Arc<AtomicBool>) -> Result<Door, String> {
        let wrong = |e: std::io::Error| format!("Couldn't open the app to the browser: {e}");
        let mut doors = vec![];
        for app in [place.port, place.more[0], place.more[1]] {
            let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.map_err(wrong)?;
            doors.push((app, l.local_addr().map_err(wrong)?.port(), l));
        }
        let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        let shared = Arc::new(Shared { prefix, ports: doors.iter().map(|d| (d.0, d.1)).collect(), place, client, job: Mutex::new(None), hand, alone });
        let port = doors[0].1;
        let tasks = doors.into_iter().map(|(app, own, l)| {
            let router = axum::Router::new().fallback(pass).with_state((shared.clone(), app, own));
            tokio::spawn(async move { let _ = axum::serve(l, router).await; }).abort_handle()
        }).collect();
        Ok(Door { port, shared, tasks })
    }

    /// What the page does next. Returns where to go for it to begin.
    pub fn give(&self, mut job: Job) -> String {
        use std::hash::{BuildHasher, Hasher};
        job.id = format!("{:x}", std::collections::hash_map::RandomState::new().build_hasher().finish());
        let url = format!("http://127.0.0.1:{}{OWN}go?{}", self.port, job.id);
        *self.shared.job() = Some(job);
        url
    }
}

impl Drop for Door {
    fn drop(&mut self) { for t in &self.tasks { t.abort(); } }
}

impl Shared {
    fn job(&self) -> std::sync::MutexGuard<'_, Option<Job>> { self.job.lock().unwrap_or_else(|e| e.into_inner()) }

    /// Addresses of the app as addresses of the door, or the other way around.
    fn swap(&self, text: &str, back: bool) -> String {
        let mut text = text.to_string();
        for &(app, own) in &self.ports {
            let (from, to) = if back { (own, app) } else { (app, own) };
            for host in ["127.0.0.1", "localhost"] {
                let find = format!("{host}:{from}");
                if !text.contains(&find) { continue; }
                let mut out = String::with_capacity(text.len());
                let mut rest = text.as_str();
                while let Some(at) = rest.find(&find) {
                    let (before, after) = (&rest[..at], &rest[at + find.len()..]);
                    out.push_str(before);
                    // Not the start of a longer number.
                    out.push_str(&if after.starts_with(|c: char| c.is_ascii_digit()) { find.clone() } else { format!("{host}:{to}") });
                    rest = after;
                }
                out.push_str(rest);
                text = out;
            }
        }
        text
    }

    /// A cookie from the app, kept under this version's own name.
    fn set_cookie(&self, line: &str) -> String {
        let parts = line.split(';').map(str::trim).enumerate().filter(|(i, p)| {
            let p = p.to_ascii_lowercase();
            *i == 0 || !(p.starts_with("domain=") || p == "secure" || p == "samesite=none" || p == "partitioned")
        });
        format!("{}{}", self.prefix, parts.map(|(_, p)| p).collect::<Vec<_>>().join("; "))
    }

    fn own_cookies<'a>(&'a self, headers: &'a HeaderMap) -> impl Iterator<Item = &'a str> {
        headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';')).filter_map(|c| c.trim().strip_prefix(&self.prefix))
    }
}

type Ctx = (Arc<Shared>, u16, u16);

async fn pass(State((shared, app, own)): State<Ctx>, req: Request) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    // A web page whose address was pointed at this machine.
    if ![format!("127.0.0.1:{own}"), format!("localhost:{own}")].iter().any(|h| h == host) {
        return (StatusCode::FORBIDDEN, "Only this machine can open this.").into_response();
    }
    if let Some(what) = req.uri().path().strip_prefix(OWN).map(str::to_string) { return apart(&shared.clone(), answer(shared, own, &what, req).await); }
    if ![Method::GET, Method::HEAD, Method::OPTIONS].contains(req.method()) { shared.hand.send(); }
    let framed = req.headers().get("sec-fetch-dest").is_some_and(|d| d == "iframe");
    let r = match forward(&shared, app, req).await {
        Ok(r) => r,
        Err(e) => (StatusCode::BAD_GATEWAY, format!("The app isn't answering. {e}")).into_response(),
    };
    // The steps go on from this page, so it needs the script too.
    let r = if framed && shared.job().is_some() { text_as_page(r).await } else { r };
    apart(&shared, r)
}

/// Plain text as the page a browser makes of it, with the door's script in it.
async fn text_as_page(r: Response) -> Response {
    let mime = r.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    let svg = mime.starts_with("image/svg");
    let plain = svg || mime.is_empty() || mime.starts_with("text/plain") || mime.contains("json");
    // One of unknown length may go on forever.
    let whole = r.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse::<usize>().ok()).or(axum::body::HttpBody::size_hint(r.body()).exact().map(|n| n as usize));
    if !plain || r.headers().contains_key(header::CONTENT_ENCODING) || r.status().is_redirection() || whole.is_none_or(|n| n > 2_000_000) { return r; }
    let (mut parts, body) = r.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 2_000_000).await else { return StatusCode::BAD_GATEWAY.into_response() };
    let page = match std::str::from_utf8(&bytes) {
        // A drawing stays one. Its own kind of script goes first in it.
        Ok(t) if svg => {
            parts.headers.remove(header::CONTENT_LENGTH);
            return (parts, Body::from(drawing_with_script(t))).into_response();
        }
        Ok(t) if !t.contains('\0') => {
            let start = t.trim_start().get(..9).unwrap_or("").to_lowercase();
            if mime.is_empty() && (start.starts_with("<!doctype") || start.starts_with("<html")) { with_script(t) } else {
                let t = t.replace('&', "&amp;").replace('<', "&lt;");
                with_script(&format!("<!doctype html><html><head><meta name=\"color-scheme\" content=\"light dark\"></head><body><pre style=\"word-wrap: break-word; white-space: pre-wrap;\">{t}</pre></body></html>"))
            }
        }
        _ => return (parts, Body::from(bytes)).into_response(),
    };
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    (parts, Body::from(page)).into_response()
}

const EMBEDDER: &str = "cross-origin-embedder-policy";

/// Once the app is kept apart, the page around it is too, and that only shows what allows it.
fn apart(shared: &Shared, mut r: Response) -> Response {
    let h = r.headers_mut();
    let html = h.get(header::CONTENT_TYPE).is_some_and(|v| v.as_bytes().starts_with(b"text/html"));
    if html && h.get(EMBEDDER).is_some_and(|v| v == "require-corp" || v == "credentialless") { shared.alone.store(true, Relaxed); }
    if shared.alone.load(Relaxed) {
        h.insert("cross-origin-resource-policy", HeaderValue::from_static("cross-origin"));
        if !h.contains_key(EMBEDDER) { h.insert(EMBEDDER, HeaderValue::from_static("credentialless")); }
    }
    r
}

/// The door's own few addresses.
async fn answer(shared: Arc<Shared>, own: u16, what: &str, req: Request) -> Response {
    let js = |s: String| ([(header::CONTENT_TYPE, "application/javascript; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], s).into_response();
    match (req.method(), what) {
        (&Method::GET, "page.js") => {
            let job = shared.job().clone();
            js(include_str!("../web/door.js").replace("/*FIND*/", &format!("{FIND}\n{HANDS}")).replace("\"PREFIX\"", &quoted(&shared.prefix)).replace("\"JOB\"", &quoted(&job)).replace("\"ALONE\"", &quoted(&shared.alone.load(Relaxed))))
        }
        // Starts over, so nothing is left from before.
        (&Method::GET, "go") => {
            let Some(job) = shared.job().clone().filter(|j| Some(j.id.as_str()) == req.uri().query()) else {
                return (StatusCode::GONE, "This was opened before. Open it again from perspica.").into_response();
            };
            let page = "<!doctype html><title>Opening</title><script>localStorage.clear(); sessionStorage.clear();</script><script src=\"/__perspica/page.js\"></script>";
            // Some apps don't run in a frame when they were opened from a page of their own, so they aren't told of this one.
            let mut r = ([(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-store"), (header::REFERRER_POLICY, "no-referrer")], page).into_response();
            let gone = shared.own_cookies(req.headers()).filter_map(|c| c.split('=').next()).filter(|k| !job.cookies.contains_key(*k)).map(|k| format!("{}{k}=; Path=/; Max-Age=0", shared.prefix));
            for c in gone.chain(job.cookies.iter().map(|(k, v)| format!("{}{k}={v}; Path=/", shared.prefix))) {
                if let Ok(v) = HeaderValue::from_str(&c) { r.headers_mut().append(header::SET_COOKIE, v); }
            }
            r
        }
        (&Method::POST, _) => {
            let from = req.headers().get(header::ORIGIN).and_then(|o| o.to_str().ok()).unwrap_or("");
            if from != format!("http://127.0.0.1:{own}") { return StatusCode::FORBIDDEN.into_response(); }
            let what = what.to_string();
            let body = axum::body::to_bytes(req.into_body(), 10_000).await.unwrap_or_default();
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            let at = v["at"].as_u64().unwrap_or(0) as usize;
            let act = {
                let mut job = shared.job();
                let Some(j) = job.as_mut().filter(|j| v["id"] == j.id.as_str()) else { return StatusCode::GONE.into_response() };
                match what.as_str() {
                    "at" => { j.at = at; return StatusCode::NO_CONTENT.into_response(); }
                    "done" => { *job = None; return StatusCode::NO_CONTENT.into_response(); }
                    "run" => j.acts.get(at).cloned(),
                    _ => None,
                }
            };
            // Only a command from the plan, which was agreed to.
            let Some(Act::Take(Step { command: Some(line), .. })) = act else { return StatusCode::NOT_FOUND.into_response() };
            let place = shared.place.clone();
            match tokio::task::spawn_blocking(move || place.do_step(&line)).await {
                Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
                Ok(Err(e)) => (StatusCode::BAD_GATEWAY, e).into_response(),
                Err(e) => (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
            }
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

fn quoted(v: &impl serde::Serialize) -> String { serde_json::to_string(v).unwrap_or_default().replace("</", "<\\/") }

/// Headers about one connection and not about what's sent.
fn hop(name: &HeaderName) -> bool {
    [header::CONNECTION, header::TRANSFER_ENCODING, header::TE, header::TRAILER, header::PROXY_AUTHENTICATE, header::PROXY_AUTHORIZATION].contains(name) || name == "keep-alive"
}

async fn forward(shared: &Arc<Shared>, app: u16, mut req: Request) -> Result<Response, String> {
    let upgrade = req.headers().get(header::UPGRADE).cloned();
    let browser = upgrade.is_some().then(|| hyper::upgrade::on(&mut req));
    let url = format!("http://127.0.0.1:{app}{}", req.uri().path_and_query().map_or("/", |p| p.as_str()));
    let mut headers = HeaderMap::new();
    for (k, v) in req.headers() {
        if hop(k) || [header::HOST, header::COOKIE, header::ACCEPT_ENCODING, header::CONTENT_LENGTH].contains(k) { continue; }
        let v = if k == header::ORIGIN || k == header::REFERER { v.to_str().ok().and_then(|t| HeaderValue::from_str(&shared.swap(t, true)).ok()).unwrap_or(v.clone()) } else { v.clone() };
        headers.append(k, v);
    }
    // The name the app was opened by, with its own port.
    let host = if req.headers().get(header::HOST).is_some_and(|h| h.as_bytes().starts_with(b"localhost")) { "localhost" } else { "127.0.0.1" };
    headers.insert(header::HOST, HeaderValue::from_str(&format!("{host}:{app}")).map_err(|e| e.to_string())?);
    let cookies = shared.own_cookies(req.headers()).collect::<Vec<_>>().join("; ");
    if !cookies.is_empty() { headers.insert(header::COOKIE, HeaderValue::from_str(&cookies).map_err(|e| e.to_string())?); }
    if let Some(u) = &upgrade {
        headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        headers.insert(header::UPGRADE, u.clone());
    }
    let method = req.method().clone();
    let fetched = req.headers().get("sec-fetch-dest").is_some_and(|d| d == "empty");
    let has_body = req.headers().contains_key(header::CONTENT_LENGTH) || req.headers().contains_key(header::TRANSFER_ENCODING);
    let mut out = shared.client.request(method, url).headers(headers);
    if has_body { out = out.body(axum::body::to_bytes(req.into_body(), 500_000_000).await.map_err(|e| e.to_string())?); }
    let resp = out.send().await.map_err(|e| { let mut e: &dyn std::error::Error = &e; while let Some(s) = e.source() { e = s; } e.to_string() })?;

    let status = resp.status();
    let mut headers = HeaderMap::new();
    for (k, v) in resp.headers() {
        // A page that may not be shown inside another one is still shown here.
        if hop(k) || k == header::X_FRAME_OPTIONS { continue; }
        let Ok(text) = v.to_str() else { headers.append(k, v.clone()); continue };
        let text = if k == header::SET_COOKIE { shared.set_cookie(text) } else if k == header::CONTENT_SECURITY_POLICY { allow(&shared.swap(text, false)) } else { shared.swap(text, false) };
        if let Ok(v) = HeaderValue::from_str(&text) { headers.append(k, v); }
    }

    if status == StatusCode::SWITCHING_PROTOCOLS {
        headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        if let Some(browser) = browser {
            let mut there = resp.upgrade().await.map_err(|e| e.to_string())?;
            tokio::spawn(async move {
                if let Ok(here) = browser.await { let _ = tokio::io::copy_bidirectional(&mut hyper_util::rt::TokioIo::new(here), &mut there).await; }
            });
        }
        return Ok((status, headers).into_response());
    }

    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    let html = mime.starts_with("text/html");
    let text = html || mime.contains("javascript") || mime.starts_with("text/css") || (mime.contains("json") && resp.content_length().is_some());
    if !text || headers.contains_key(header::CONTENT_ENCODING) || status == StatusCode::PARTIAL_CONTENT || status == StatusCode::NOT_MODIFIED {
        return Ok((status, headers, Body::from_stream(resp.bytes_stream())).into_response());
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    let bytes = match std::str::from_utf8(&bytes) {
        Ok(t) => { let t = shared.swap(t, false); Bytes::from(if html && !(fetched && is_part(&t)) { with_script(&allow_in_page(&t)) } else { t }) }
        Err(_) => bytes,
    };
    headers.remove(header::CONTENT_LENGTH);
    Ok((status, headers, bytes).into_response())
}

/// A piece of a page, which a page that's already open gets and puts in itself.
fn is_part(html: &str) -> bool {
    let low = html.to_ascii_lowercase();
    !["<!doctype", "<html", "<head>", "<head "].iter().any(|t| low.contains(t))
}

/// A page with the door's script before any of its own.
fn with_script(html: &str) -> String {
    let low = html.to_ascii_lowercase();
    let end = |tag: &str| {
        let at = low.match_indices(tag).map(|(i, _)| i).find(|&i| !low.as_bytes().get(i + tag.len()).is_some_and(u8::is_ascii_alphanumeric))?;
        low[at..].find('>').map(|e| at + e + 1)
    };
    let at = end("<head").or_else(|| end("<html")).or_else(|| end("<!doctype")).unwrap_or(0);
    format!("{}<script src=\"{OWN}page.js\" nonce=\"perspica\"></script>{}", &html[..at], &html[at..])
}

/// An SVG file with the door's script in it. It has to be left as it is otherwise, because one mistake and a
/// browser shows none of it.
fn drawing_with_script(svg: &str) -> String {
    let at = svg.match_indices("<svg").map(|(i, _)| i).find(|&i| svg[i + 4..].starts_with(|c: char| c.is_whitespace() || c == '>') && svg[..i].rfind("<!--").is_none_or(|c| svg[c..i].contains("-->")));
    let Some(at) = at else { return svg.to_string() };
    let mut quote = None;
    for (i, c) in svg[at..].char_indices() {
        match (quote, c) {
            (Some(q), c) if q == c => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            // One that closes itself has nothing in it to wait for or click.
            (None, '>') if svg[..at + i].ends_with('/') => break,
            (None, '>') => return format!("{}<script xmlns=\"http://www.w3.org/2000/svg\" href=\"{OWN}page.js\" nonce=\"perspica\"></script>{}", &svg[..=at + i], &svg[at + i + 1..]),
            _ => {}
        }
    }
    svg.to_string()
}

/// A page's own rules, with this frame, the door's script and what that sends allowed.
fn allow(policy: &str) -> String {
    let has = |name: &str| policy.split(';').any(|d| d.trim().to_ascii_lowercase().starts_with(name));
    let find = |names: &[&'static str]| names.iter().copied().find(|n| has(n)).map(str::trim);
    let (scripts, sends) = (find(&["script-src-elem", "script-src ", "default-src"]), find(&["connect-src", "default-src"]));
    policy.split(';').map(str::trim).filter(|d| !d.is_empty() && !d.to_ascii_lowercase().starts_with("frame-ancestors")).flat_map(|d| {
        let name = d.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
        let rest = d[name.len()..].replace("'none'", "");
        // The rule itself with more allowed, or one of its own where the page only has the general one.
        let with = |rule: &str, more: &str| { let v = format!("{} {more}", rest.trim()); format!("{} {}", if name == "default-src" { rule } else { &name }, v.trim()) };
        // A nonce turns 'unsafe-inline' off, which the page may need.
        let more = if rest.contains("'unsafe-inline'") && !rest.contains("'nonce-") && !rest.contains("'sha") { "'self'" } else { "'self' 'nonce-perspica'" };
        let mut out = vec![];
        if name == "default-src" || ![scripts, sends].contains(&Some(name.as_str())) { out.push(d.to_string()); }
        if scripts == Some(name.as_str()) { out.push(with("script-src", more)); }
        if sends == Some(name.as_str()) { out.push(with("connect-src", "'self'")); }
        out
    }).collect::<Vec<_>>().join("; ")
}

/// The same for the rules that a page has in itself.
fn allow_in_page(html: &str) -> String {
    let (low, mut out, mut from) = (html.to_ascii_lowercase(), String::new(), 0);
    while let Some(at) = low[from..].find("<meta").map(|i| from + i) {
        let Some(end) = low[at..].find('>').map(|i| at + i) else { break };
        let rules = low[at..end].contains("content-security-policy").then(|| low[at..end].find("content=\"").map(|i| at + i + 9)).flatten();
        // The page can have more after it, and a rule can't hold a quote like this one.
        if let Some((start, stop)) = rules.and_then(|start| Some((start, start + html[start..end].find('"')?))) {
            out.push_str(&html[from..start]);
            out.push_str(&allow(&html[start..stop].replace("&#39;", "'").replace("&#x27;", "'")));
            from = stop;
        } else {
            out.push_str(&html[from..end]);
            from = end;
        }
    }
    out + &html[from..]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shared() -> Shared {
        let place = Place { dir: ".".into(), port: 3000, data: ".".into(), more: [3001, 3002] };
        Shared { prefix: "pv1b-".into(), ports: vec![(3000, 4000), (3001, 4001)], place, client: reqwest::Client::new(), job: Mutex::new(None), hand: Default::default(), alone: Default::default() }
    }

    #[test]
    fn addresses_go_through_the_door() {
        let s = shared();
        assert_eq!(s.swap("http://localhost:3000/a 127.0.0.1:3001 localhost:30001", false), "http://localhost:4000/a 127.0.0.1:4001 localhost:30001");
        assert_eq!(s.swap("http://127.0.0.1:4001", true), "http://127.0.0.1:3001");
    }

    #[test]
    fn each_version_has_its_own_cookies() {
        let s = shared();
        assert_eq!(s.set_cookie("sid=a=b; Path=/; Secure; HttpOnly; SameSite=None; Domain=localhost"), "pv1b-sid=a=b; Path=/; HttpOnly");
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("pv1b-sid=1; pv1a-sid=2; other=3; pv1b-x=4"));
        assert_eq!(s.own_cookies(&h).collect::<Vec<_>>(), ["sid=1", "x=4"]);
    }

    #[test]
    fn the_script_goes_before_the_pages_own() {
        let tag = "<script src=\"/__perspica/page.js\" nonce=\"perspica\"></script>";
        assert_eq!(with_script("<!DOCTYPE html><html><head lang=x><script>"), format!("<!DOCTYPE html><html><head lang=x>{tag}<script>"));
        assert_eq!(with_script("<!doctype html><header>a"), format!("<!doctype html>{tag}<header>a"));
        assert_eq!(with_script("<h1>a"), format!("{tag}<h1>a"));
        assert_eq!(["<header>a", "<p>a", "<!DOCTYPE html>a", "<head lang=x>"].map(is_part), [true, true, false, false]);
    }

    #[test]
    fn a_strict_page_still_opens() {
        assert_eq!(allow("frame-ancestors 'none'; script-src 'nonce-a' 'strict-dynamic'"), "script-src 'nonce-a' 'strict-dynamic' 'self' 'nonce-perspica'");
        assert_eq!(allow("default-src 'none'; img-src *"), "default-src 'none'; script-src 'self' 'nonce-perspica'; connect-src 'self'; img-src *");
        assert_eq!(allow("default-src 'self'; script-src a.test; connect-src 'none'"), "default-src 'self'; script-src a.test 'self' 'nonce-perspica'; connect-src 'self'");
        assert_eq!(allow_in_page(r#"<meta charset=x><meta http-equiv="Content-Security-Policy" content="connect-src &#39;none&#39;"><p content="a">é"#), r#"<meta charset=x><meta http-equiv="Content-Security-Policy" content="connect-src 'self'"><p content="a">é"#);
        assert_eq!(allow("script-src 'unsafe-inline'"), "script-src 'unsafe-inline' 'self'");
    }

    #[tokio::test]
    async fn text_becomes_a_page_the_steps_can_go_on_in() {
        let page = |mime: &'static str, body: &'static str| async move {
            let mut r = (StatusCode::NOT_FOUND, body).into_response();
            if mime.is_empty() { r.headers_mut().remove(header::CONTENT_TYPE); } else { r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(mime)); }
            let r = text_as_page(r).await;
            assert_eq!(r.status(), StatusCode::NOT_FOUND);
            String::from_utf8(axum::body::to_bytes(r.into_body(), 10_000).await.unwrap().to_vec()).unwrap()
        };
        let text = page("text/plain; charset=utf-8", "a <b> & c").await;
        assert!(text.contains("page.js") && text.contains("a &lt;b> &amp; c</pre>"), "{text}");
        assert!(page("application/json", "{}").await.contains("{}</pre>"));
        assert!(page("", "<!doctype html><p>x").await.starts_with("<!doctype html><script"));
        assert_eq!(page("image/svg+xml", "<svg/>").await, "<svg/>");
        assert_eq!(page("image/svg+xml", "<!-- <svg > --><svg a='>'><g/></svg>").await, "<!-- <svg > --><svg a='>'><script xmlns=\"http://www.w3.org/2000/svg\" href=\"/__perspica/page.js\" nonce=\"perspica\"></script><g/></svg>");
    }
}
