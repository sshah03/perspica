//! Runs the code from before and after a change and records what each one does, for the viewer's
//! Preview tab. What to try is written in `.perspica/preview.json`, usually by a coding agent.
//! perspica runs it and records the results itself, so they're never an agent's word for it.
//!
//! The old version runs twice. Whatever differs between those two runs, like times and random ids,
//! isn't because of the change.

use crate::browser::{Browser, Step, NEVER};
use crate::door::{Act, Door, Hand, Job};
use crate::git;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const PLAN_FILE: &str = ".perspica/preview.json";
const MAX_OUTPUT: usize = 300_000;
/// A command that prints more than this is stopped, before it fills the disk.
const MAX_LOG: u64 = 20_000_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    /// Commands that build the code, run in both versions.
    #[serde(default)]
    pub setup: Vec<String>,
    /// Ignored files and folders the copies need, like `.env`.
    #[serde(default)]
    pub share: Vec<String>,
    /// How to start the app, when there is one. It has to listen on `$PORT`.
    #[serde(default)]
    pub start: Option<Start>,
    /// People to be signed in as, by name. A check says which with `as`.
    #[serde(default)]
    pub logins: BTreeMap<String, Login>,
    #[serde(default)]
    pub checks: Vec<Check>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Start {
    pub run: String,
    /// A path that answers once the app is up.
    #[serde(default = "slash")]
    pub ready: String,
    /// Run once the app has been stopped, like dropping a database made for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<String>,
}

/// How to sign in, with a request or on a page. The cookies are kept either way.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Login {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<Request>,
    /// Values to take from the answer, by where they are in its JSON. `{"TOKEN": "data.token"}` is `${TOKEN}` in
    /// this person's requests.
    #[serde(default)]
    pub keep: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default)]
    pub steps: Vec<Step>,
}

/// What signing in left behind in one version.
#[derive(Debug, Clone, Default)]
struct Session {
    cookies: BTreeMap<String, String>,
    values: BTreeMap<String, String>,
    /// The browser's own storage for this person.
    context: Option<String>,
}

impl Session {
    fn fill(&self, text: &str) -> String {
        self.values.iter().fold(text.to_string(), |t, (k, v)| t.replace(&format!("${{{k}}}"), v))
    }

    fn fill_json(&self, v: &serde_json::Value) -> serde_json::Value {
        use serde_json::Value::*;
        match v {
            String(s) => String(self.fill(s)),
            Array(a) => a.iter().map(|v| self.fill_json(v)).collect(),
            Object(o) => o.iter().map(|(k, v)| (k.clone(), self.fill_json(v))).collect::<serde_json::Map<_, _>>().into(),
            v => v.clone(),
        }
    }

    fn header(&self) -> String { self.cookies.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; ") }
}

fn slash() -> String { "/".into() }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Check {
    /// What someone using it does, like "Pay with an expired card".
    pub title: String,
    /// What the change was meant to do here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<Expect>,
    /// Who is signed in, from `logins`. Nobody when it's left out.
    #[serde(default, rename = "as", skip_serializing_if = "Option::is_none")]
    pub who: Option<String>,
    /// What's set up and what should happen, for someone who hasn't seen the code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    /// What was asked for here, in a few words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked: Option<String>,
    /// Functions or files behind it.
    #[serde(default)]
    pub code: Vec<String>,
    #[serde(flatten)]
    pub way: Way,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Expect { Change, Same }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Way {
    /// A command, or a short script for code with no screen or API.
    Command { command: String },
    Request { request: Request },
    Page {
        page: String,
        #[serde(default)]
        steps: Vec<Step>,
        #[serde(default)]
        size: Option<(u32, u32)>,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Request {
    #[serde(default)]
    pub method: Option<String>,
    pub path: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// Sent as JSON, or as it is when it's text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<serde_json::Value>,
}

impl Request {
    /// It asks for something and saves nothing.
    pub fn only_reads(&self) -> bool { self.method.as_deref().is_none_or(|m| ["GET", "HEAD", "OPTIONS"].iter().any(|s| m.eq_ignore_ascii_case(s))) }
}

/// What came out. The viewer compares these by what they are, not by how they were made.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Output {
    /// The HTTP status or exit code.
    pub status: Option<i64>,
    /// "json", "text", "page", "image", or "file" for anything else that isn't text.
    pub kind: String,
    pub text: String,
    /// PNG as base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// How a page looked in one more run of the same version, when it isn't the same each time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_again: Option<String>,
    /// How a page that never stops moving looked right after that.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub moving: Vec<String>,
    /// What such a page said a moment before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earlier: Option<String>,
    /// What it said in more runs of the same version, when it isn't the same each time.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also: Vec<String>,
    /// How a page looked after each step but the last, where the versions differ.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shots: Vec<Option<String>>,
    /// An answer's headers.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub problems: Vec<String>,
    /// The page step it couldn't take, which ended the check there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stuck: Option<String>,
    /// Which step that was, from 0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stuck_at: Option<usize>,
    /// Where the page says when something was.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ages: Vec<[i64; 4]>,
    /// Numbers on a page, with the words beside each.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub values: Vec<(String, String)>,
    /// What time it was when a page was looked at, in minutes of the day, here and in UTC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clock: Option<[u16; 2]>,
    /// A sum of all of it, when `text` is only the start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whole: Option<String>,
    /// Why there's no output.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// What went wrong at first, when a second try worked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_try: Option<String>,
    /// It was something else at first, and what the old version gives when it was tried again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub differed_once: bool,
    pub ms: u64,
    /// Where a page has words that are other ones each time, in both versions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chance: Vec<[i64; 4]>,
    #[serde(skip)]
    blocks: Vec<crate::browser::Block>,
    #[serde(skip)]
    cookies: BTreeMap<String, String>,
    /// The check may have saved something, so the next one shouldn't see what's there now.
    #[serde(skip)]
    saved: bool,
}

/// What a command ended with. One that a signal ended, as a crash does, gets the number a shell gives it.
fn ended_with(status: std::process::ExitStatus) -> Option<i64> {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) { return Some(128 + i64::from(signal)); }
    status.code().map(i64::from)
}

impl Output {
    /// It didn't get through, or the app failed at it.
    fn went_wrong(&self, check: &Check) -> bool {
        let bad = match check.way { Way::Command { .. } => self.status != Some(0), _ => self.status.is_some_and(|s| s >= 500) };
        bad || self.error.is_some() || self.stuck.is_some()
    }

    /// Whether someone would see the same in both.
    fn same_as(&self, o: &Output) -> bool {
        (self.status, &self.text, &self.image, &self.whole, &self.error, &self.stuck, &self.problems) == (o.status, &o.text, &o.image, &o.whole, &o.error, &o.stuck, &o.problems)
    }

    fn failed(e: String) -> Output { Output { error: Some(e), kind: "text".into(), ..Default::default() } }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Checked {
    pub check: Check,
    pub before: Output,
    pub again: Output,
    pub after: Output,
}

impl Checked {
    /// When the old version only got through it one time out of two, that time is the one to compare with.
    fn compare_with_what_worked(&mut self) {
        if self.before.went_wrong(&self.check) && !self.again.went_wrong(&self.check) { std::mem::swap(&mut self.before, &mut self.again); }
    }

    /// A random tip is another one each time, and two of them can have words in the same place. Where the words vary in
    /// both versions, the picture has nothing to say. What took the place of a tip and stays still counts.
    fn find_chance(&mut self) {
        let bare = |t: &str| t.split_whitespace().collect::<String>();
        let varying = |blocks: &[crate::browser::Block], others: &[&String]| -> Vec<Vec<[i64; 4]>> {
            let others: Vec<String> = others.iter().map(|t| bare(t)).collect();
            blocks.iter().filter(|(t, _)| { let t = bare(t); others.iter().any(|o| !o.contains(&t)) }).map(|(_, at)| at.clone()).collect()
        };
        let Checked { before, again, after, .. } = self;
        let mut old = varying(&before.blocks, &std::iter::once(&again.text).chain(&again.also).collect::<Vec<_>>());
        old.extend(varying(&again.blocks, &[&before.text]));
        let new = varying(&after.blocks, &after.also.iter().collect::<Vec<_>>());
        let near = |a: &[[i64; 4]], b: &[[i64; 4]]| a.iter().any(|a| b.iter().any(|b| a[0] < b[2] + 24 && b[0] < a[2] + 24 && a[1] < b[3] + 24 && b[1] < a[3] + 24));
        let both = old.iter().filter(|o| new.iter().any(|n| near(o, n))).chain(new.iter().filter(|n| old.iter().any(|o| near(o, n))));
        after.chance = both.flatten().copied().collect();
    }

    /// Pictures of the steps take a lot of room, so only the first few that differ are kept.
    fn keep_what_differs(&mut self) {
        let Checked { before, again, after, .. } = self;
        let n = before.shots.len().min(after.shots.len());
        for o in [&mut *before, again, after] { o.shots.resize(n, None); }
        let mut kept = 0;
        for i in 0..n {
            let differs = before.shots[i] != after.shots[i] && kept < 8;
            if differs { kept += 1; } else { before.shots[i] = None; after.shots[i] = None; }
            if !differs || again.shots[i] == before.shots[i] { again.shots[i] = None; }
        }
        if kept == 0 { for o in [before, again, after] { o.shots.clear(); } }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Results {
    /// The plan these came from.
    pub plan: String,
    pub saved_at: u64,
    pub seconds: u64,
    /// The commit the old version is at.
    pub base: String,
    pub checks: Vec<Checked>,
    /// The versions that ended once as they started and did start the second time.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stumbled: Vec<String>,
}

/// The plan, and an id for its exact text and the scripts it runs.
pub fn plan(root: &Path) -> Result<Option<(Plan, String)>, String> {
    let text = match std::fs::read_to_string(root.join(PLAN_FILE)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Couldn't read {PLAN_FILE}: {e}")),
    };
    let plan = read_plan(&text).map_err(|e| format!("{PLAN_FILE} isn't valid: {e}"))?;
    let scripts = scripts(root, &plan).into_iter().map(|(name, text)| format!("\n{name}\n{text}")).collect::<String>();
    Ok(Some((plan, crate::saved::text_id(&(text + &scripts)))))
}

/// Writes down how the app starts, and keeps what else the plan has.
pub fn save_start(root: &Path, setup: &[String], run: &str, ready: &str) -> Result<(), String> {
    let path = root.join(PLAN_FILE);
    let mut plan: serde_json::Value = match std::fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("{PLAN_FILE} isn't valid: {e}"))?,
        Err(_) => serde_json::json!({}),
    };
    if !plan.is_object() { return Err(format!("{PLAN_FILE} isn't valid.")); }
    plan["setup"] = setup.into();
    if !plan["start"].is_object() { plan["start"] = serde_json::json!({}); }
    plan["start"]["run"] = run.into();
    plan["start"]["ready"] = ready.into();
    let text = serde_json::to_string_pretty(&plan).map_err(|e| e.to_string())?;
    read_plan(&text)?;
    std::fs::create_dir_all(root.join(".perspica")).and_then(|_| std::fs::write(&path, text + "\n")).map_err(|e| format!("Couldn't write {PLAN_FILE}: {e}"))
}

/// How the app probably starts, from its package.json, as commands to install and build it and one to start it.
pub fn guess_start(root: &Path) -> Option<(Vec<String>, String)> {
    let package: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(root.join("package.json")).ok()?).ok()?;
    let script = |name: &str| package["scripts"][name].as_str();
    let has = |f: &str| root.join(f).exists();
    let (install, run) = if has("pnpm-lock.yaml") { ("pnpm install", "pnpm run") } else if has("yarn.lock") { ("yarn install", "yarn run") }
        else if has("bun.lock") || has("bun.lockb") { ("bun install", "bun run") } else if has("package-lock.json") { ("npm ci", "npm run") } else { ("npm install", "npm run") };
    let name = ["start", "dev"].into_iter().find(|n| script(n).is_some())?;
    let mut setup = vec![install.to_string()];
    if name == "start" && script("build").is_some() { setup.push(format!("{run} build")); }
    // These don't look at $PORT by themselves.
    let port = if ["vite", "astro", "ng serve"].iter().any(|t| script(name).is_some_and(|s| s.contains(t))) { if run == "npm run" { " -- --port $PORT" } else { " --port $PORT" } } else { "" };
    Some((setup, format!("{run} {name}{port}")))
}

impl Plan {
    /// Whether both start the same way, whatever their checks are.
    fn starts_like(&self, other: &Plan) -> bool {
        let how = |p: &Plan| serde_json::to_string(&Plan { checks: vec![], ..p.clone() }).unwrap_or_default();
        how(self) == how(other)
    }
}

/// The files beside the plan that its commands run, since `sh .perspica/try.sh` says nothing by itself.
pub fn scripts(root: &Path, plan: &Plan) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = Vec::new();
    let mut todo = commands(plan);
    while let Some(text) = todo.pop() {
        for (at, _) in text.match_indices(".perspica/") {
            let name = text[at..].split(|c: char| !c.is_alphanumeric() && !"._-/".contains(c)).next().unwrap_or_default().trim_end_matches('.');
            if name == PLAN_FILE || name.contains("..") || found.len() == 20 || found.iter().any(|f| f.0 == name) { continue; }
            let Ok(meta) = std::fs::metadata(root.join(name)) else { continue };
            if !meta.is_file() || meta.len() > 200_000 { continue; }
            // Not a program that was built.
            let Ok(script) = std::fs::read_to_string(root.join(name)) else { continue };
            todo.push(script.clone());
            found.push((name.to_string(), script));
        }
    }
    found.sort();
    found
}

fn read_plan(text: &str) -> Result<Plan, String> {
    let raw: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    // Said per check, since "didn't match any variant" helps nobody.
    for (i, c) in raw["checks"].as_array().into_iter().flatten().enumerate() {
        let Some(c) = c.as_object() else { return Err(format!("check {} isn't an object", i + 1)) };
        let name = c.get("title").and_then(|t| t.as_str()).map_or(format!("check {}", i + 1), |t| format!("\"{t}\""));
        const KNOWN: [&str; 12] = ["title", "about", "asked", "expect", "as", "code", "command", "request", "page", "steps", "size", "note"];
        if let Some(k) = c.keys().find(|k| !KNOWN.contains(&k.as_str())) { return Err(format!("{name} has \"{k}\", which isn't one of {}", KNOWN.join(", "))); }
        if ["command", "request", "page"].iter().filter(|k| c.contains_key(**k)).count() != 1 { return Err(format!("{name} needs one of \"command\", \"request\" or \"page\"")); }
        serde_json::from_value::<Check>(c.clone().into()).map_err(|e| {
            let part = ["request", "steps", "size", "command", "page"].into_iter().find(|k| match (*k, c.get(*k)) {
                (_, None) => false,
                ("request", Some(v)) => serde_json::from_value::<Request>(v.clone()).is_err(),
                ("steps", Some(v)) => serde_json::from_value::<Vec<Step>>(v.clone()).is_err(),
                ("size", Some(v)) => serde_json::from_value::<(u32, u32)>(v.clone()).is_err(),
                (_, Some(v)) => !v.is_string(),
            });
            let why = match part {
                Some("steps") => c["steps"].as_array().into_iter().flatten().find_map(|s| serde_json::from_value::<Step>(s.clone()).err()).map_or(e.to_string(), |e| e.to_string()),
                Some("request") => serde_json::from_value::<Request>(c["request"].clone()).err().map_or(e.to_string(), |e| e.to_string()),
                _ => e.to_string(),
            };
            format!("{name}{} is wrong: {why}", part.map(|p| format!(", \"{p}\"")).unwrap_or_default())
        })?;
    }
    let plan: Plan = serde_json::from_value(raw).map_err(|e| e.to_string())?;
    for (name, l) in &plan.logins {
        if l.request.is_some() == l.page.is_some() { return Err(format!("the login \"{name}\" needs either \"request\" or \"page\"")); }
    }
    if let Some(c) = plan.checks.iter().find(|c| c.who.as_ref().is_some_and(|w| !plan.logins.contains_key(w))) {
        return Err(format!("\"{}\" is signed in as \"{}\", which isn't in \"logins\"", c.title, c.who.as_deref().unwrap_or_default()));
    }
    if plan.start.is_none() {
        if let Some(c) = plan.checks.iter().find(|c| !matches!(c.way, Way::Command { .. })) {
            return Err(format!("\"{}\" needs the app running, and there's no \"start\"", c.title));
        }
    }
    Ok(plan)
}

/// Everything the plan runs, to show before running it.
pub fn commands(plan: &Plan) -> Vec<String> {
    let checks = plan.checks.iter().flat_map(|c| match &c.way {
        Way::Command { command } => vec![command.clone()],
        Way::Page { steps, .. } => steps.iter().filter_map(|s| s.command.clone()).collect(),
        Way::Request { .. } => vec![],
    });
    let logins = plan.logins.values().flat_map(|l| &l.steps).filter_map(|s| s.command.clone());
    let stop = plan.start.iter().filter_map(|s| s.stop.clone());
    let mut all: Vec<String> = plan.setup.iter().cloned().chain(plan.start.iter().map(|s| s.run.clone())).chain(logins).chain(checks).chain(stop).collect();
    let mut seen = std::collections::HashSet::new();
    all.retain(|c| seen.insert(c.clone()));
    all
}

/// Where a version runs: its folder, its port and its own data folder.
#[derive(Clone)]
pub struct Place {
    pub dir: PathBuf,
    pub port: u16,
    pub data: PathBuf,
    /// More free ports, for apps made of several programs.
    pub more: [u16; 2],
}

/// One running version, and the app when there is one.
struct Side {
    place: Place,
    app: Option<Child>,
    stop: Option<String>,
    sessions: Mutex<BTreeMap<String, Session>>,
    /// Who couldn't be signed in, how many times, and why.
    refused: Mutex<BTreeMap<String, (u8, String)>>,
    /// Its commit and when that was made, which many programs put in their version.
    commit: Option<(String, String)>,
}

/// The commit in this folder, with its time as `2027-01-02T10:20:30Z`.
fn commit_of(dir: &Path) -> Option<(String, String)> {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(["log", "-1", "--format=%H %cd", "--date=format-local:%Y-%m-%dT%H:%M:%SZ"]).env("TZ", "UTC").output().ok()?;
    let (id, at) = std::str::from_utf8(&out.stdout).ok()?.trim().split_once(' ')?;
    Some((id.to_string(), at.to_string()))
}

/// The text without the name of this commit, however much of it is there, and without its time. They're others after
/// any change.
fn without_commit(text: &str, (id, at): &(String, String)) -> String {
    let (mut out, mut from) = (String::with_capacity(text.len()), 0);
    while let Some(i) = text[from..].find(&id[..7]).map(|i| from + i) {
        let end = i + text.as_bytes()[i..].iter().zip(id.as_bytes()).take_while(|(a, b)| a == b).count();
        // `git describe` puts a g in front of it.
        let before = text[..i].strip_suffix('g').unwrap_or(&text[..i]);
        let whole = !before.ends_with(|c: char| c.is_ascii_alphanumeric()) && !text[end..].starts_with(|c: char| c.is_ascii_alphanumeric());
        out.push_str(&text[from..i]);
        out.push_str(if whole { "$COMMIT" } else { &text[i..end] });
        from = end;
    }
    out.push_str(&text[from..]);
    let digits: String = at.chars().filter(|c| c.is_ascii_digit()).collect();
    out.replace(at, "$COMMIT_TIME").replace(&digits, "$COMMIT_TIME")
}

/// A port for an app, which only takes it some time later. The high ones that a computer picks by itself also
/// go to any program that connects somewhere, so these are lower, and each is given out once.
fn free_port() -> Result<u16, String> {
    const FROM: u32 = 20000;
    const COUNT: u32 = 12000;
    static GIVEN: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    // Each perspica begins somewhere else.
    let first = std::process::id().wrapping_mul(97);
    for _ in 0..COUNT {
        let port = (FROM + first.wrapping_add(GIVEN.fetch_add(1, Relaxed)) % COUNT) as u16;
        // One that listens on every address isn't in the way of listening here, so it's also called.
        let called = std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(50)).is_ok();
        let taken = |host: &str| std::net::TcpListener::bind((host, port)).is_err_and(|e| e.kind() != std::io::ErrorKind::AddrNotAvailable);
        if !called && !taken("127.0.0.1") && !taken("::1") { return Ok(port); }
    }
    Err("There's no free port for the app.".into())
}

impl std::ops::Deref for Side {
    type Target = Place;
    fn deref(&self) -> &Place { &self.place }
}

impl Side {
    fn new(dir: &Path) -> Result<Side, String> {
        let ports = [free_port()?, free_port()?, free_port()?];
        let port = ports[0];
        let data = std::env::temp_dir().join(format!("perspica-run-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
        Ok(Side { place: Place { dir: dir.to_path_buf(), port, data, more: [ports[1], ports[2]] }, app: None, stop: None, sessions: Default::default(), refused: Default::default(), commit: commit_of(dir) })
    }
}

impl Place {
    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{}{path}", self.port, if path.starts_with('/') { "" } else { "/" })
    }

    fn command(&self, line: &str) -> Command {
        #[cfg(unix)]
        let mut c = { let mut c = Command::new("sh"); c.args(["-c", line]); std::os::unix::process::CommandExt::process_group(&mut c, 0); c };
        #[cfg(not(unix))]
        let mut c = { let mut c = Command::new("cmd"); c.args(["/C", line]); c };
        c.current_dir(&self.dir).stdin(Stdio::null())
            .env("PORT", self.port.to_string()).env("PERSPICA_URL", self.url("").trim_end_matches('/')).env("PERSPICA_DATA", &self.data)
            .env("PORT_2", self.more[0].to_string()).env("PORT_3", self.more[1].to_string()).env("PERSPICA_NAME", format!("perspica_{}", self.port));
        c
    }

    /// Runs a command to its end, or stops it after `limit`. What it started ends with it.
    fn run(&self, line: &str, limit: Duration) -> Output { self.run_keeping(line, limit, false) }

    /// As `run`. With `keep`, what the command left running stays up until this version is stopped.
    fn run_keeping(&self, line: &str, limit: Duration, keep: bool) -> Output {
        let started = Instant::now();
        static RUNS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let log = self.data.join(format!("output-{}", RUNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let result = (|| -> Result<Output, String> {
            // One file for both, so lines stay in the order they were printed.
            let out = std::fs::File::create(&log).map_err(|e| e.to_string())?;
            let err = out.try_clone().map_err(|e| e.to_string())?;
            let mut child = self.command(line).stdout(out).stderr(err).spawn().map_err(|e| format!("Couldn't run it: {e}"))?;
            self::started(&mut child);
            let status = loop {
                if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
                    if keep && any_left(&child) { held(&RUNNING).helpers.push((self.port, child.id())); } else { stop(&mut child); }
                    break s;
                }
                if started.elapsed() > limit {
                    stop(&mut child);
                    return Err(format!("It was still running after {} seconds, so it was stopped.", limit.as_secs()));
                }
                if log.metadata().is_ok_and(|m| m.len() > MAX_LOG) {
                    stop(&mut child);
                    return Ok(Output { kind: "text".into(), text: read_text(&log).0, problems: vec!["It kept printing, so it was stopped.".into()], ..Default::default() });
                }
                std::thread::sleep(Duration::from_millis(15));
            };
            let (text, whole) = read_text(&log);
            let kind = if text.trim_start().starts_with(['{', '[']) && serde_json::from_str::<serde_json::Value>(&text).is_ok() { "json" } else { "text" };
            Ok(Output { status: ended_with(status), kind: kind.into(), text, whole, ..Default::default() })
        })();
        let _ = std::fs::remove_file(&log);
        Output { ms: started.elapsed().as_millis() as u64, ..result.unwrap_or_else(Output::failed) }
    }

    /// Runs a page step's command. It has to work for the step to count. It may start something the next
    /// steps need, like a program that waits for a message from the app.
    pub fn do_step(&self, line: &str) -> Result<(), String> {
        let o = self.run_keeping(line, Duration::from_secs(60), true);
        match (o.error, o.status) { (None, Some(0)) => Ok(()), (e, _) => Err(e.unwrap_or(format!("`{line}` failed.\n{}", tail(&o.text)))) }
    }
}

impl Side {
    /// What it printed last, when nothing answers on its port anymore. The start command may have ended long
    /// ago with the app still up, so that alone says nothing.
    fn last_words(&mut self) -> Option<String> {
        let at = std::net::SocketAddr::from(([127, 0, 0, 1], self.port));
        let answers = || std::net::TcpStream::connect_timeout(&at, Duration::from_millis(500)).is_ok();
        if answers() { return None; }
        // One that's still running may be starting itself again.
        if matches!(self.app.as_mut().map(Child::try_wait), Some(Ok(None))) {
            std::thread::sleep(Duration::from_secs(1));
            if answers() { return None; }
        }
        self.tidy(Output::failed(tail(&read_text(&self.data.join("app.log")).0))).error
    }

    /// `web` is whether anything is going to be asked of it as a web app.
    fn start(&mut self, start: &Start, web: bool, http: &Http) -> Result<(), String> {
        let log = self.data.join("app.log");
        let out = std::fs::File::create(&log).map_err(|e| e.to_string())?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        // Some development servers end when their input does, so it stays open for as long as the app is kept.
        let mut app = self.command(&start.run).stdin(Stdio::piped()).stdout(out).stderr(err).spawn().map_err(|e| format!("Couldn't start the app: {e}"))?;
        started(&mut app);
        self.app = Some(app);
        self.stop = start.stop.clone();
        if let Some(line) = &self.stop { held(&RUNNING).stops.push((self.port, self.command(line))); }
        let began = Instant::now();
        while began.elapsed() < Duration::from_secs(60) {
            // 503 is how an app says that it isn't there yet. One that never says anything else is taken as it is.
            match http.get(&self.url(&start.ready)) {
                Ok(status) if status != 503 || began.elapsed() > Duration::from_secs(30) => return Ok(()),
                // A database, say. Commands can use it as it is.
                Err(NoAnswer::NotWeb) if !web && began.elapsed() > Duration::from_secs(2) => return Ok(()),
                _ => {}
            }
            if let Some(Ok(Some(s))) = self.app.as_mut().map(Child::try_wait) {
                return Err(format!("{ENDED} ({s}).\n{}", tail(&read_text(&log).0)));
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        let other = self.app.as_ref().map(listening).unwrap_or_default();
        if other.contains(&self.port.to_string()) {
            return Err(format!("It listens on port {}, but it didn't answer a web request within a minute. Checks that are commands work without that, and pages and requests don't.\n{}", self.port, tail(&read_text(&log).0)));
        }
        let other = if other.is_empty() { String::new() } else { format!(" It's listening on {} instead.", other.join(" and ")) };
        Err(format!("It didn't answer on port {} within a minute.{other} It has to listen on $PORT.\n{}", self.port, tail(&read_text(&log).0)))
    }

    fn check(&self, check: &Check, plan: &Plan, http: &Http, browser: &mut Option<Browser>, patience: u64) -> Output {
        let started = Instant::now();
        let out = (|| {
            let session = match &check.who { Some(w) => self.sign_in_or_give_up(w, &plan.logins[w], http, browser)?, None => Session::default() };
            match &check.way {
                Way::Command { command } => {
                    let had = self.kept();
                    let out = self.run(command, Duration::from_secs(120));
                    // Data that's kept elsewhere, like on a database server, can't be looked at.
                    Ok(Output { saved: self.stop.is_some() || self.kept() != had, ..out })
                }
                Way::Request { request } => http.send(&self.url(""), request, &session).map(|o| Output { saved: !request.only_reads(), ..o }),
                Way::Page { page, steps, size } => {
                    let seen = self.visit(page, steps, *size, &session, browser, patience)?;
                    Ok(Output { kind: "page".into(), status: seen.status, text: seen.text, earlier: seen.earlier, image: Some(seen.image), moving: seen.moving, shots: seen.shots.into_iter().map(Some).collect(), problems: seen.problems, stuck: seen.failed, stuck_at: seen.failed_at, ages: seen.ages, values: seen.values, clock: seen.clock, blocks: seen.blocks, saved: seen.saved, ..Default::default() })
                }
            }
        })();
        self.tidy(Output { ms: started.elapsed().as_millis() as u64, ..out.unwrap_or_else(Output::failed) })
    }

    /// What's in the data folder, to tell if a command changed it.
    fn kept(&self) -> String {
        std::fs::read_dir(&self.data).into_iter().flatten().flatten().filter(|f| f.file_name() != "app.log")
            .map(|f| format!("{} {}\n", f.path().display(), crate::git::file_id(&f.path()))).collect::<std::collections::BTreeSet<_>>().into_iter().collect()
    }

    /// Takes out what differs only because there are two copies: their folders, ports, names and commits.
    fn tidy(&self, mut o: Output) -> Output {
        let mut names = vec![];
        for (path, name) in [(&self.data, "$PERSPICA_DATA"), (&self.dir, ".")] {
            // The real path too. On a Mac the temp folder is a link.
            names.extend(path.canonicalize().ok().map(|p| (p.display().to_string(), name)));
            names.push((path.display().to_string(), name));
        }
        names.push((format!("perspica_{}", self.port), "$PERSPICA_NAME"));
        let ports = [(self.port, "$PORT"), (self.more[0], "$PORT_2"), (self.more[1], "$PORT_3")];
        for (port, name) in ports { names.extend(["127.0.0.1", "localhost"].map(|h| (format!("{h}:{port}"), name))); }
        let clean = |s: &mut String| for (from, to) in &names {
            if !s.contains(from.as_str()) { continue; }
            *s = match from.split_once(':').filter(|_| to.starts_with("$PORT")) { Some((host, _)) => s.replace(from, &format!("{host}:{to}")), None => s.replace(from, to) };
        };
        let clean = |s: &mut String| {
            clean(s);
            if let Some(c) = &self.commit { if s.contains(&c.0[..7]) || s.contains(&c.1) { *s = without_commit(s, c); } }
        };
        clean(&mut o.text);
        if let Some(e) = &mut o.earlier { clean(e); }
        for (text, at) in &mut o.blocks {
            clean(text);
            // It's another one in the picture too.
            if text.contains("$COMMIT") { o.ages.extend(at.iter().copied()); }
        }
        o.problems.iter_mut().chain(&mut o.error).chain(&mut o.stuck).chain(o.headers.values_mut()).for_each(clean);
        o
    }

    fn visit(&self, page: &str, steps: &[Step], size: Option<(u32, u32)>, session: &Session, browser: &mut Option<Browser>, patience: u64) -> Result<crate::browser::Seen, String> {
        if browser.as_mut().is_none_or(|b| b.gone()) { *browser = Some(Browser::open()?); }
        let run = |line: &str| self.do_step(line);
        let look = crate::browser::Look { url: self.url(&session.fill(page)), size: size.unwrap_or((1200, 760)), steps, patience, context: session.context.as_deref() };
        browser.as_mut().expect("opened above").visit(&look, &run)
    }

    /// Signs in for a check. Waiting for a form that isn't there takes a while, so after the second time
    /// the other checks of the same person don't wait for it again.
    fn sign_in_or_give_up(&self, name: &str, login: &Login, http: &Http, browser: &mut Option<Browser>) -> Result<Session, String> {
        if let Some((2.., e)) = held(&self.refused).get(name) { return Err(e.clone()); }
        self.sign_in(name, login, http, browser).inspect_err(|e| {
            let mut refused = held(&self.refused);
            let n = refused.get(name).map_or(1, |r| r.0 + 1);
            refused.insert(name.to_string(), (n, e.clone()));
        })
    }

    /// Signs in the first time someone is needed, and remembers it.
    fn sign_in(&self, name: &str, login: &Login, http: &Http, browser: &mut Option<Browser>) -> Result<Session, String> {
        if let Some(s) = held(&self.sessions).get(name) { return Ok(s.clone()); }
        let wrong = |e: String| format!("Couldn't sign in as {name}. {e}");
        let mut session = self.ask(name, login, http)?;
        if login.request.is_some() {
            if browser.is_none() && !cfg!(windows) { *browser = Browser::open().ok(); }
            if let Some(b) = browser.as_mut() {
                let context = b.context()?;
                b.set_cookies(&context, &self.url(""), &session.cookies)?;
                session.context = Some(context);
            }
        } else if let Some(page) = &login.page {
            if browser.is_none() { *browser = Some(Browser::open()?); }
            let context = browser.as_mut().expect("opened above").context()?;
            session.context = Some(context.clone());
            let seen = self.visit(page, &login.steps, None, &session, browser, 10)?;
            if let Some(p) = seen.failed { return Err(wrong(p)); }
            session.cookies = browser.as_mut().expect("opened above").cookies(&context)?;
        }
        held(&self.sessions).insert(name.to_string(), session.clone());
        Ok(session)
    }

    /// Signs in with a request, when that's how this person does it.
    fn ask(&self, name: &str, login: &Login, http: &Http) -> Result<Session, String> {
        let wrong = |e: String| format!("Couldn't sign in as {name}. {e}");
        let mut session = Session::default();
        if let Some(request) = &login.request {
            let out = http.send(&self.url(""), request, &session).map_err(&wrong)?;
            if out.status.is_none_or(|s| s >= 400) { return Err(wrong(format!("It answered {}.\n{}", out.status.unwrap_or(0), tail(&out.text)))); }
            session.cookies = out.cookies;
            let answer: serde_json::Value = serde_json::from_str(&out.text).unwrap_or_default();
            for (key, path) in &login.keep {
                let v = path.split('.').fold(&answer, |v, k| k.parse::<usize>().ok().and_then(|i| v.get(i)).unwrap_or(&v[k]));
                let v = v.as_str().map(str::to_string).or_else(|| (!v.is_null() && !v.is_object() && !v.is_array()).then(|| v.to_string()));
                session.values.insert(key.clone(), v.ok_or_else(|| wrong(format!("There's no \"{path}\" in the answer.")))?);
            }
        }
        Ok(session)
    }
}

impl Drop for Side {
    fn drop(&mut self) {
        if let Some(app) = &mut self.app { stop(app); }
        let mut running = held(&RUNNING);
        let (mine, others) = std::mem::take(&mut running.helpers).into_iter().partition(|(p, _)| *p == self.port);
        running.helpers = others;
        drop(running);
        let mine: Vec<u32> = (mine as Vec<(u16, u32)>).into_iter().map(|(_, id)| id).collect();
        #[cfg(unix)]
        end_groups(&mine, empty);
        held(&RUNNING).ids.retain(|i| !mine.contains(i));
        if self.stop.is_some() {
            // Taken off the list first, so it's run once.
            let line = { let mut r = held(&RUNNING); r.stops.iter().position(|(p, _)| *p == self.port).map(|i| r.stops.remove(i)) };
            if let Some((_, c)) = line { clean_up(c); }
        }
        let _ = std::fs::remove_dir_all(&self.data);
    }
}

/// The programs running now. Each leads its own process group, so Ctrl+C in the terminal doesn't reach
/// them and they have to be stopped by hand.
static RUNNING: Mutex<Running> = Mutex::new(Running { ids: Vec::new(), helpers: Vec::new(), stops: Vec::new(), ending: false });

struct Running {
    ids: Vec<u32>,
    /// What a step's command left running, by the port of the version it was for.
    helpers: Vec<(u16, u32)>,
    /// What each app's plan wants run once it's down, by the app's port.
    stops: Vec<(u16, Command)>,
    /// perspica is about to end, so nothing new may start.
    ending: bool,
}

/// Runs what a plan has for after its app, for up to forty seconds.
fn clean_up(mut c: Command) {
    let Ok(mut child) = c.stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return };
    let end = Instant::now() + Duration::from_secs(40);
    while Instant::now() < end {
        if !matches!(child.try_wait(), Ok(None)) { break; }
        std::thread::sleep(Duration::from_millis(20));
    }
    stop(&mut child);
}

pub fn started(child: &mut Child) {
    let mut running = held(&RUNNING);
    if running.ending { drop(running); end(child); return; }
    running.ids.push(child.id());
}

/// Whether a program that ended left others running in its group.
fn any_left(child: &Child) -> bool {
    #[cfg(unix)]
    return !empty(child.id());
    #[cfg(not(unix))]
    { let _ = child; false }
}

pub fn ended(child: &Child) { held(&RUNNING).ids.retain(|&id| id != child.id()); }

/// Stops everything at once, for when perspica itself is about to end.
pub fn stop_all() {
    let ids = { let mut r = held(&RUNNING); r.ending = true; r.ids.clone() };
    #[cfg(unix)]
    end_groups(&ids, |id| {
        // SAFETY: only asks if it has ended. Otherwise it stays in its group after that.
        unsafe { libc::waitpid(id as i32, std::ptr::null_mut(), libc::WNOHANG); }
        empty(id)
    });
    #[cfg(not(unix))]
    for id in ids { let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &id.to_string()]).output(); }
    let stops = std::mem::take(&mut held(&RUNNING).stops);
    if !stops.is_empty() { eprintln!("Cleaning up after Preview."); }
    let all: Vec<_> = stops.into_iter().map(|(_, c)| std::thread::spawn(|| clean_up(c))).collect();
    for t in all { let _ = t.join(); }
    let mine = format!("perspica-run-{}-", std::process::id());
    for f in std::fs::read_dir(std::env::temp_dir()).into_iter().flatten().flatten() {
        if f.file_name().to_string_lossy().starts_with(&mine) { let _ = std::fs::remove_dir_all(f.path()); }
    }
}

/// Removes what a perspica that was killed left behind.
fn sweep(temp: &Path) {
    #[cfg(unix)]
    for f in std::fs::read_dir(temp).into_iter().flatten().flatten() {
        let name = f.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_prefix("perspica-run-")?.split('-').next()?.parse::<i32>().ok()).filter(|id| *id > 0) else { continue };
        // SAFETY: signal 0 only asks if the program is there.
        let gone = unsafe { libc::kill(id, 0) } == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if gone { let _ = std::fs::remove_dir_all(f.path()); }
    }
    #[cfg(not(unix))]
    let _ = temp;
}

/// Asks a program started here, and what it started, to end.
pub fn stop_group(id: u32) {
    #[cfg(unix)]
    // SAFETY: this is a group started here.
    unsafe { libc::kill(-(id as i32), libc::SIGTERM); }
    #[cfg(not(unix))]
    let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &id.to_string()]).output();
}

/// Stops a program and everything it started.
pub fn stop(child: &mut Child) {
    end(child);
    ended(child);
}

fn end(child: &mut Child) {
    #[cfg(unix)]
    {
        let id = child.id();
        end_groups(&[id], |id| { let _ = child.try_wait(); empty(id) });
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Asks groups that were started here to end, asks again like Ctrl+C does after a second, and makes them
/// after three. A database beside the app needs that moment even when the app is gone at once. Postgres
/// leaves a piece of shared memory behind when it's killed, and a Mac has room for 32 of those.
#[cfg(unix)]
fn end_groups(ids: &[u32], mut gone: impl FnMut(u32) -> bool) {
    let mut left = ids.to_vec();
    for (signal, wait) in [(libc::SIGTERM, 1000), (libc::SIGINT, 2000), (libc::SIGKILL, 0)] {
        // SAFETY: each was started as the leader of its own group, so this reaches nothing else. A group
        // keeps its number for as long as anything is in it.
        for &id in &left { unsafe { libc::kill(-(id as i32), signal); } }
        let end = Instant::now() + Duration::from_millis(wait);
        loop {
            left.retain(|&id| !gone(id));
            if left.is_empty() || Instant::now() >= end { break; }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Nothing is left in a group.
#[cfg(unix)]
fn empty(id: u32) -> bool {
    // SAFETY: signal 0 only asks if anything is there.
    unsafe { libc::kill(-(id as i32), 0) == -1 }
}

/// The ports an app and what it started are listening on, when `lsof` is there to tell.
fn listening(app: &Child) -> Vec<String> {
    let out = Command::new("lsof").args(["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fn", "-g", &app.id().to_string()]).stderr(Stdio::null()).output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    let mut ports: Vec<String> = text.lines().filter_map(|l| l.strip_prefix('n')?.rsplit(':').next().map(str::to_string)).collect();
    ports.sort();
    ports.dedup();
    ports
}

fn read_text(path: &Path) -> (String, Option<String>) { cut(String::from_utf8_lossy(&std::fs::read(path).unwrap_or_default()).into_owned()) }

fn tail(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(40)..].join("\n")
}

/// Why a request got no answer. Either nothing listens there, or it's something other than a web app.
enum NoAnswer { Nothing, NotWeb }

/// Requests from a thread that isn't the server's own.
struct Http { client: reqwest::Client, rt: tokio::runtime::Handle }

impl Http {
    fn new(rt: tokio::runtime::Handle) -> Result<Http, String> {
        let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).no_proxy().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        Ok(Http { client, rt })
    }

    fn get(&self, url: &str) -> Result<u16, NoAnswer> {
        self.rt.block_on(self.client.get(url).send()).map(|r| r.status().as_u16()).map_err(|e| if e.is_connect() { NoAnswer::Nothing } else { NoAnswer::NotWeb })
    }

    fn send(&self, base: &str, r: &Request, session: &Session) -> Result<Output, String> {
        let method = reqwest::Method::from_bytes(r.method.as_deref().unwrap_or("GET").to_uppercase().as_bytes()).map_err(|e| e.to_string())?;
        let path = session.fill(&r.path);
        let mut req = self.client.request(method, format!("{}/{}", base.trim_end_matches('/'), path.trim_start_matches('/')));
        for (k, v) in &r.headers { req = req.header(k, session.fill(v)); }
        if !session.cookies.is_empty() && !r.headers.keys().any(|k| k.eq_ignore_ascii_case("cookie")) { req = req.header("cookie", session.header()); }
        req = match &r.body {
            None | Some(serde_json::Value::Null) => req,
            Some(serde_json::Value::String(s)) => req.body(session.fill(s)),
            Some(v) => req.json(&session.fill_json(v)),
        };
        self.rt.block_on(async {
            let mut resp = req.send().await.map_err(|e| {
                // reqwest says where it was going, which isn't news. What went wrong is further down.
                let mut e: &dyn std::error::Error = &e;
                while let Some(s) = e.source() { e = s; }
                format!("No answer: {e}")
            })?;
            let status = resp.status().as_u16();
            let mut cookies = session.cookies.clone();
            for c in resp.headers().get_all("set-cookie").iter().filter_map(|c| c.to_str().ok()) {
                if let Some((k, v)) = c.split(';').next().and_then(|c| c.split_once('=')) {
                    if v.is_empty() { cookies.remove(k.trim()); } else { cookies.insert(k.trim().into(), v.trim().into()); }
                }
            }
            let mut headers: BTreeMap<String, String> = BTreeMap::new();
            for (k, v) in resp.headers() {
                let v = String::from_utf8_lossy(v.as_bytes());
                headers.entry(k.to_string()).and_modify(|h| { h.push_str(", "); h.push_str(&v); }).or_insert_with(|| v.into_owned());
            }
            // Some answers never end, like a stream of events. What came in is what there is to see.
            let (mut bytes, mut problems, end) = (Vec::new(), vec![], Instant::now() + Duration::from_secs(20));
            loop {
                let quiet = Duration::from_secs(5).min(end.saturating_duration_since(Instant::now()));
                match tokio::time::timeout(quiet, resp.chunk()).await {
                    Ok(Ok(Some(c))) => bytes.extend_from_slice(&c),
                    Ok(Ok(None)) => break,
                    Ok(Err(e)) => { problems.push(format!("The answer broke off: {e}")); break; }
                    Err(_) => { problems.push("The answer never ended. This is what had come by then.".to_string()); break; }
                }
                if bytes.len() > MAX_LOG as usize { problems.push("The answer kept coming, so it was cut off.".into()); break; }
            }
            let mime = headers.get("content-type").map(|m| m.to_lowercase()).unwrap_or_default();
            let out = Output { status: Some(status.into()), headers, problems, cookies, ..Default::default() };
            if mime.starts_with("image/") && !mime.contains("svg") && !bytes.is_empty() {
                return Ok(Output { kind: "image".into(), image: Some(base64(&bytes)), ..out });
            }
            if bytes.contains(&0) || (std::str::from_utf8(&bytes).is_err() && !mime.starts_with("text/")) {
                return Ok(Output { kind: "file".into(), text: format!("{}\n{} bytes\nsha256 {}", if mime.is_empty() { "a file" } else { &mime }, bytes.len(), sum(&bytes)), ..out });
            }
            let text = String::from_utf8_lossy(&bytes).into_owned();
            // JSON is laid out before it's cut, so both versions are cut at a line and still compare.
            let (kind, text) = match serde_json::from_str::<serde_json::Value>(&text) {
                Ok(v) if text.len() > MAX_OUTPUT => ("text", serde_json::to_string_pretty(&v).unwrap_or(text)),
                Ok(_) => ("json", text),
                Err(_) => ("text", text),
            };
            let (text, whole) = cut(text);
            Ok(Output { kind: kind.into(), text, whole, ..out })
        })
    }
}

/// The start of it when it's long, and then a sum of all of it.
fn cut(mut text: String) -> (String, Option<String>) {
    if text.len() <= MAX_OUTPUT { return (text, None); }
    let whole = sum(text.as_bytes());
    let at = (0..=MAX_OUTPUT).rev().find(|&i| text.is_char_boundary(i)).unwrap_or(0);
    let at = text[..at].rfind('\n').map_or(at, |i| i + 1);
    text.truncate(at);
    text.push_str("(cut here, the rest is too long to show)");
    (text, Some(whole))
}

fn sum(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn base64(bytes: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len() * 4 / 3 + 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 { out.push(if i <= c.len() { SET[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' }); }
    }
    out
}

/// Both versions while they're up, the plan they were started with, and a door to each.
struct Live {
    before: Side,
    after: Side,
    plan: Plan,
    doors: Option<(Door, Door)>,
    hand: std::sync::Arc<Hand>,
    /// A check's steps were taken in them, so what they saved is there.
    stepped: bool,
}

impl Live {
    fn fresh(&self) -> bool { !self.stepped && !self.hand.changed.load(Relaxed) }
}

fn from_base64(text: &str) -> Vec<u8> {
    let value = |c: u8| match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, _ => 63 } as u32;
    text.trim_end_matches('=').as_bytes().chunks(4).flat_map(|c| {
        let n = c.iter().fold(0, |n, &b| n << 6 | value(b)) << (6 * (4 - c.len()));
        n.to_be_bytes().into_iter().skip(1).take(c.len() - 1)
    }).collect()
}

/// Where pictures for the agent go. Git ignores the folder.
const PICTURES: &str = ".perspica/pictures";

/// Saves the pictures of some checks as files, for an agent to look at. Returns their paths, before and after.
pub fn save_pictures(root: &Path, results: &Results, which: &[usize]) -> Result<Vec<Option<[String; 2]>>, String> {
    let wrong = |e: std::io::Error| format!("Couldn't save the pictures: {e}");
    let dir = root.join(PICTURES);
    if dir.exists() { std::fs::remove_dir_all(&dir).map_err(wrong)?; }
    std::fs::create_dir_all(&dir).map_err(wrong)?;
    std::fs::write(dir.join(".gitignore"), "*\n").map_err(wrong)?;
    which.iter().map(|&i| {
        let Some(c) = results.checks.get(i) else { return Ok(None) };
        let (Some(before), Some(after)) = (&c.before.image, &c.after.image) else { return Ok(None) };
        let name: String = c.check.title.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
        let name = name.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
        let save = |image: &str, which: &str| {
            let bytes = from_base64(image);
            let kind = match &bytes[..] { [0xff, 0xd8, ..] => "jpg", [b'G', b'I', b'F', ..] => "gif", [b'R', b'I', b'F', b'F', ..] => "webp", _ => "png" };
            let path = format!("{PICTURES}/{}-{}-{which}.{kind}", i + 1, name.chars().take(50).collect::<String>());
            std::fs::write(root.join(&path), bytes).map_err(wrong)?;
            Ok::<String, String>(path)
        };
        Ok(Some([save(before, "before")?, save(after, "after")?]))
    }).collect()
}

/// A page to open in both versions, to use it by hand.
#[derive(Deserialize)]
pub struct Open {
    pub page: String,
    #[serde(default, rename = "as")]
    pub who: Option<String>,
    /// The title of a check to try, on fresh data.
    #[serde(default)]
    pub check: Option<String>,
    /// Take its steps too.
    #[serde(default)]
    pub take: bool,
    /// Which window asks, and how many it has asked for. They don't always get here in order.
    #[serde(default)]
    pub window: String,
    #[serde(default)]
    pub nth: u64,
    /// The checks as they were shown. A step can run a command.
    #[serde(default)]
    pub plan: Option<String>,
}

/// The versions running now, and what's being done.
#[derive(Default)]
pub struct Runner {
    live: Mutex<Option<Live>>,
    /// Held while both are got ready for someone. Another request waits its turn, since they may be down for it.
    turn: Mutex<()>,
    /// The viewer's own port, which tells apart the cookies of two perspicas.
    pub viewer: std::sync::atomic::AtomicU16,
    /// The app only works when the viewer is kept apart from other sites as well.
    pub alone: std::sync::Arc<std::sync::atomic::AtomicBool>,
    step: Mutex<Option<String>>,
    began: Mutex<Option<Instant>>,
    cancelled: std::sync::atomic::AtomicBool,
    /// How often they were stopped, to tell if that was after something was asked for and before it began.
    stops: std::sync::atomic::AtomicU64,
    /// The last page each window asked to open, by the number it gave it.
    wanted: Mutex<BTreeMap<String, u64>>,
}

const ENDED: &str = "It stopped as it started";
const NOT_UP: &str = "The two versions aren't running.";

fn held<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

impl Runner {
    /// What it's doing, while it runs.
    pub fn step(&self) -> Option<String> { held(&self.step).clone() }

    /// Where a browser finds the old and the new version, while they're up.
    pub fn ports(&self) -> Option<(u16, u16)> {
        held(&self.live).as_ref()?.doors.as_ref().map(|(b, a)| (b.port, a.port))
    }

    /// For each version, what it printed last if it stopped while it was up.
    pub fn down(&self) -> [Option<String>; 2] {
        match held(&self.live).as_mut() {
            Some(l) if l.doors.is_some() => [&mut l.before, &mut l.after].map(Side::last_words),
            _ => [None, None],
        }
    }

    /// Someone is using them by hand now.
    pub fn by_hand(&self) { if let Some(l) = &*held(&self.live) { l.hand.use_it(); } }

    /// Whether starting them again would lose what someone did in them.
    pub fn changed_by_hand(&self) -> bool { held(&self.live).as_ref().is_some_and(|l| l.hand.changed.load(Relaxed)) }

    fn up(&self, before: Side, after: Side, plan: &Plan, http: &Http) -> Result<(), String> {
        let hand = std::sync::Arc::<Hand>::default();
        let viewer = self.viewer.load(std::sync::atomic::Ordering::Relaxed);
        let door = |s: &Side, which: &str| http.rt.block_on(Door::open(s.place.clone(), format!("pv{viewer}{which}-"), hand.clone(), self.alone.clone()));
        let doors = if before.app.is_some() { Some((door(&before, "b")?, door(&after, "a")?)) } else { None };
        *held(&self.live) = Some(Live { before, after, plan: plan.clone(), doors, hand, stepped: false });
        Ok(())
    }

    /// Starts both again with nothing in them, without building them again.
    fn restart(&self, http: &Http, asked: u64) -> Result<(), String> {
        if !self.begin(asked) { return Err("It's still running. Try again when that's done.".into()); }
        struct Done<'a>(&'a Runner);
        impl Drop for Done<'_> { fn drop(&mut self) { *held(&self.0.step) = None; } }
        let _done = Done(self);
        *held(&self.step) = Some("Starting both with fresh data".into());
        let Live { before, after, plan, doors, .. } = held(&self.live).take().ok_or(NOT_UP)?;
        drop(doors);
        let (old, new) = (before.dir.clone(), after.dir.clone());
        drop((before, after));
        self.start_both(&old, &new, &plan, http)
    }

    /// Starts a version with fresh data, and says if it took a second try. Some apps end now and then as they
    /// start, and a run starts them many times.
    fn start_one(&self, dir: &Path, plan: &Plan, http: &Http) -> Result<(Side, bool), String> {
        let mut again = false;
        loop {
            let mut side = Side::new(dir)?;
            let Some(s) = &plan.start else { return Ok((side, false)) };
            let web = plan.checks.is_empty() || plan.checks.iter().any(|c| !matches!(c.way, Way::Command { .. }));
            let up = side.start(s, web, http);
            self.go_on()?;
            match up {
                Ok(()) => return Ok((side, again)),
                Err(e) if !again && e.starts_with(ENDED) => again = true,
                Err(e) => return Err(side.tidy(Output::failed(e)).error.unwrap_or_default()),
            }
        }
    }

    /// Starts both with fresh data, and they stay up.
    fn start_both(&self, old: &Path, new: &Path, plan: &Plan, http: &Http) -> Result<(), String> {
        let one = |dir: &Path, which: &str| self.start_one(dir, plan, http).map(|s| s.0).map_err(|e| format!("The {which} doesn't start. {e}"));
        let (before, after) = std::thread::scope(|s| {
            // Requests need the server's runtime, which a new thread doesn't know of.
            let before = s.spawn(|| { let _in = http.rt.enter(); one(old, "old version") });
            let after = one(new, "new version");
            (before.join().unwrap_or_else(|_| Err("Starting the old version went wrong.".into())), after)
        });
        self.go_on()?;
        self.up(before?, after?, plan, http)
    }

    /// A window asks for a page. What it asked for before that and is still waiting won't be opened anymore.
    pub fn want(&self, window: &str, nth: u64) {
        let mut all = held(&self.wanted);
        let last = all.entry(window.to_string()).or_default();
        *last = nth.max(*last);
    }

    /// Whether that window has asked for another page since.
    pub fn passed(&self, window: &str, nth: u64) -> bool { held(&self.wanted).get(window).is_some_and(|&last| last > nth) }

    /// Gets both versions ready to be used by hand: signed in as `who` and on a page. For a check they have
    /// fresh data, and with `take` its steps are taken too. Returns what to open for each.
    pub fn open(&self, want: &Open, now: Option<Plan>, rt: tokio::runtime::Handle) -> Result<[String; 2], String> {
        let Open { page, who, check, take, .. } = want;
        let (who, check, take) = (who.as_deref(), check.as_deref(), *take);
        let asked = self.stops();
        let _turn = held(&self.turn);
        if self.passed(&want.window, want.nth) { return Err("Another page was asked for since.".into()); }
        let http = Http::new(rt)?;
        // Checks may have been written since they were started. They don't have to start again for that.
        if let (Some(l), Some(now)) = (held(&self.live).as_mut(), now) {
            if !now.starts_like(&l.plan) { return Err("The way they start has changed since. Press Start fresh first.".into()); }
            l.plan = now;
        }
        let mut steps = vec![];
        if let Some(title) = check {
            let down = self.down().iter().any(Option::is_some);
            let (found, fresh) = { let l = held(&self.live); let l = l.as_ref().ok_or(NOT_UP)?; (l.plan.checks.iter().find(|c| c.title == title).cloned(), l.fresh()) };
            let Some(found) = found else { return Err("That check isn't in the file anymore.".into()) };
            if !fresh || down { self.restart(&http, asked)?; }
            if let (Way::Page { steps: s, .. }, true) = (found.way, take) { steps = s; }
        }
        let mut live = held(&self.live);
        let live = live.as_mut().ok_or(NOT_UP)?;
        // Only waiting for something doesn't change what's in them.
        live.stepped |= steps.iter().any(|s| s.wait.is_none());
        let live = &*live;
        let (before, after) = live.doors.as_ref().ok_or(NOT_UP)?;
        let give = |side: &Side, door: &Door| {
            let mut job = Job::default();
            let mut session = Session::default();
            if let Some(name) = who {
                let login = live.plan.logins.get(name).ok_or(format!("There's no login called {name} in the checks."))?;
                session = side.ask(name, login, &http)?;
                job.cookies = session.cookies.clone();
                if let Some(p) = &login.page {
                    job.acts.push(Act::Go { go: p.clone() });
                    job.acts.extend(login.steps.iter().cloned().map(Act::Take));
                }
            }
            job.signing = job.acts.len();
            job.acts.push(Act::Go { go: session.fill(page) });
            job.acts.extend(steps.iter().cloned().map(Act::Take));
            Ok::<String, String>(door.give(job))
        };
        Ok([give(&live.before, before)?, give(&live.after, after)?])
    }

    /// Seconds since the run began.
    pub fn seconds(&self) -> Option<u64> { held(&self.began).map(|b| b.elapsed().as_secs()) }

    /// Stops the run, or the two versions that are up.
    pub fn stop(&self) {
        self.stops.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if self.step().is_none() { held(&self.live).take(); return; }
        let this = *held(&self.began);
        self.cancelled.store(true, std::sync::atomic::Ordering::Relaxed);
        // What's running now has to end for the run to notice. It may only be about to start, so this is
        // done until the run has ended.
        let end = Instant::now() + Duration::from_secs(20);
        // Another one may begin right after it, and that isn't the one to stop.
        let same = || *held(&self.began) == this;
        while self.step().is_some() && same() && Instant::now() < end {
            let ids = held(&RUNNING).ids.clone();
            #[cfg(unix)]
            // SAFETY: these are groups started here.
            for id in ids { unsafe { libc::kill(-(id as i32), libc::SIGTERM); } }
            #[cfg(not(unix))]
            for id in ids { let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &id.to_string()]).output(); }
            std::thread::sleep(Duration::from_millis(100));
        }
        // They may have come up just as this was asked for.
        if same() { held(&self.live).take(); }
    }

    fn go_on(&self) -> Result<(), String> {
        if self.cancelled.load(std::sync::atomic::Ordering::Relaxed) { Err("You stopped it.".into()) } else { Ok(()) }
    }

    pub fn stops(&self) -> u64 { self.stops.load(std::sync::atomic::Ordering::SeqCst) }

    /// Takes the run, unless there's one already. `asked` is what `stops` was when it was asked for.
    pub fn begin(&self, asked: u64) -> bool {
        let mut step = held(&self.step);
        if step.is_some() { return false; }
        *step = Some("Getting ready".into());
        *held(&self.began) = Some(Instant::now());
        self.cancelled.store(self.stops() != asked, std::sync::atomic::Ordering::SeqCst);
        true
    }

    /// Runs the plan, or with `only_start` just gets both versions up. They stay up afterwards, to use by
    /// hand. Call `begin` first.
    pub fn run(&self, root: &Path, base: &str, plan: &Plan, id: String, only_start: bool, rt: tokio::runtime::Handle) -> Result<Option<Results>, String> {
        struct Done<'a>(&'a Runner);
        impl Drop for Done<'_> { fn drop(&mut self) { *held(&self.0.step) = None; } }
        let _done = Done(self);
        held(&self.live).take();
        self.go_on()?;
        sweep(&std::env::temp_dir());
        let say = |s: String| *held(&self.step) = Some(s);
        let started = Instant::now();
        let http = Http::new(rt)?;

        say("Copying both versions".into());
        let (old, new) = copies(root)?;
        let ids = build_ids(root, base, plan)?;
        let wrote = [&old, &new].map(|d| built(d)).into_iter().zip(&ids).map(|(b, id)| b.filter(|b| b.0 == *id).map(|b| b.2)).collect::<Vec<_>>();
        let built = wrote.iter().map(Option::is_some).collect::<Vec<_>>();
        git::copy_at(root, base, &old)?;
        git::copy_now(root, &new, wrote[1].as_deref())?;
        for (dir, wrote) in [&old, &new].into_iter().zip(&wrote) {
            if wrote.is_some() { git::put_built(dir)?; }
            copy_scripts(root, dir, wrote.as_deref()).map_err(|e| format!("Couldn't copy .perspica: {e}"))?;
            let _ = std::fs::remove_dir_all(dir.join(PICTURES));
            for path in &plan.share { share(root, dir, path)?; }
        }
        // A copy has no ignored files, which is easy to forget and hard to tell from an error.
        let hint = || {
            let left_out: Vec<String> = git::ignored_files(root).into_iter().filter(|f| !plan.share.iter().any(|s| s.trim_end_matches('/') == f.trim_end_matches('/'))).take(12).collect();
            if left_out.is_empty() { String::new() } else { format!("\n\nIt runs in a copy without your ignored files ({}). If it needs one, add it to \"share\".", left_out.join(", ")) }
        };
        for (i, (dir, which)) in [(&old, "old"), (&new, "new")].into_iter().enumerate() {
            if built[i] { continue; }
            let (_, began, before) = (std::fs::remove_file(built_file(dir)), Instant::now(), loose(dir));
            for line in &plan.setup {
                say(format!("Setting up the {which} version: {line}"));
                let side = Side::new(dir)?;
                let o = side.tidy(side.run(line, Duration::from_secs(1200)));
                self.go_on()?;
                if o.error.is_some() || o.status != Some(0) {
                    let works = if which == "new" { " The old one got through it." } else { "" };
                    return Err(format!("Setting up the {which} version failed at `{line}`.{works}\n{}{}", o.error.unwrap_or_else(|| tail(&o.text)), hint()));
                }
            }
            git::keep_built(dir)?;
            let wrote: Vec<PathBuf> = loose(dir).into_iter().filter(|(f, now)| before.get(f) != Some(now)).map(|(f, _)| f).collect();
            let _ = std::fs::write(built_file(dir), serde_json::json!([ids[i], began.elapsed().as_secs(), wrote]).to_string());
        }
        // Built again next time if it doesn't start, in case that's why.
        let unbuilt = |e: String| { for d in [&old, &new] { let _ = std::fs::remove_file(built_file(d)); } e };

        if only_start {
            say("Starting both versions".into());
            return self.start_both(&old, &new, plan, &http).map(|_| None).map_err(|e| if self.go_on().is_ok() { unbuilt(e) + &hint() } else { e });
        }
        // One browser does all of it. What it keeps for one check is never seen by another.
        let mut browser = None;
        let stumbled = std::cell::RefCell::new(vec![]);
        let unsure = std::cell::RefCell::new(std::collections::BTreeSet::new());
        let mut pass = |dir: &Path, which: &str, earlier: &[Output], longest: &dyn Fn(usize) -> Option<u64>, worked: &dyn Fn(usize) -> bool, olds: &dyn Fn(usize) -> Option<[Output; 2]>, varies: &dyn Fn(usize, &Output) -> bool, done: &dyn Fn(usize) -> Option<Output>| -> Result<Vec<Output>, String> {
            let start = || {
                let up = self.start_one(dir, plan, &http);
                self.go_on()?;
                let (side, again) = up.map_err(|e| unbuilt(format!("The {which} doesn't start.{} {e}{}", if which == "new version" { " The old one does." } else { "" }, hint())))?;
                let name = which.trim_end_matches(" again").to_string();
                if again && !stumbled.borrow().contains(&name) { stumbled.borrow_mut().push(name); }
                Ok::<Side, String>(side)
            };
            say(format!("Starting the {which}"));
            let (mut side, mut saved) = (Some(start()?), false);
            let n = plan.checks.len();
            let mut really = 0;
            plan.checks.iter().enumerate().map(|(i, c)| {
                self.go_on()?;
                if let Some(out) = done(i) { return Ok(out); }
                // Every check begins with the same data, whatever the ones before it saved.
                if saved {
                    say(format!("Starting the {which}, {} of {n}: {}", i + 1, c.title));
                    // The one before has to be gone first. Two of them could want the same file.
                    drop(side.take());
                    side = Some(start()?);
                }
                say(format!("Trying the {which}, {} of {n}: {}", i + 1, c.title));
                // What never appeared the first time isn't worth the same wait again.
                let patience = if earlier.get(i).is_some_and(|o| o.problems.iter().any(|p| p.ends_with(NEVER))) { 1 } else { 5 };
                let mut out = side.as_ref().expect("started above").check(c, plan, &http, &mut browser, patience);
                self.go_on()?;
                // The old version got through it twice. The new one gets a second try too, so that bad luck isn't
                // taken for a change.
                if worked(i) && out.went_wrong(c) {
                    drop(side.take());
                    side = Some(start()?);
                    let second = side.as_ref().expect("started above").check(c, plan, &http, &mut browser, patience);
                    self.go_on()?;
                    if !second.went_wrong(c) {
                        let why = out.error.or(out.stuck).unwrap_or_else(|| tail(&out.text));
                        out = Output { first_try: Some(why), ..second };
                    } else { out.saved |= second.saved; }
                } else if let Some(were) = olds(i).filter(|were| really < 6 && (settles(were, &out) || (!were.iter().any(|was| out.same_as(was)) && (out.kind == "page" || out.kind == "image" || were[0].same_as(&were[1]) || moved(were, &out))))) {
                    // This isn't what the old version gave. Some apps do something else now and then, and some never
                    // draw the same thing twice, so it's looked at once more, until a few of them turned out to be real.
                    if out.saved {
                        drop(side.take());
                        side = Some(start()?);
                    }
                    let second = side.as_ref().expect("started above").check(c, plan, &http, &mut browser, patience);
                    self.go_on()?;
                    if !settles(&were, &out) && were.iter().any(|was| second.same_as(was)) {
                        out = Output { differed_once: true, ..second };
                    } else {
                        out.saved |= second.saved;
                        if !second.went_wrong(c) {
                            unsure.borrow_mut().insert(i);
                            out.image_again = second.image;
                            if out.kind != "json" { out.also.push(second.text); } else { out.text = with_luck(&were, &out.text, &second.text); }
                            // The old version never gives the same, and the new one just did. That can be luck too.
                            for n in 0..5 {
                                // What varied before and was meant to change may not vary any more. That takes the most to be sure of.
                                let open = settles(&were, &out) || n < 2 && match out.kind.as_str() { "page" => always_new(&were, &out), "text" | "json" => moved(&were, &out), _ => false };
                                if were[0].text == were[1].text || !open { break; }
                                if out.saved {
                                    drop(side.take());
                                    side = Some(start()?);
                                }
                                let more = side.as_ref().expect("started above").check(c, plan, &http, &mut browser, patience);
                                self.go_on()?;
                                out.saved |= more.saved;
                                if more.went_wrong(c) { break; }
                                out.image_again = more.image;
                                if out.kind != "json" { out.also.push(more.text); } else { out.text = with_luck(&were, &out.text, &more.text); }
                            }
                        }
                        really += 1;
                    }
                } else if out.kind != "page" && longest(i).is_some_and(|ms| out.ms > ms * 5 + 3000) {
                    // The same answer after a much longer wait. The computer may have been busy just then.
                    if out.saved {
                        drop(side.take());
                        side = Some(start()?);
                    }
                    let second = side.as_ref().expect("started above").check(c, plan, &http, &mut browser, patience);
                    self.go_on()?;
                    out.ms = out.ms.min(second.ms);
                    out.saved |= second.saved;
                }
                // Two runs don't tell which of its numbers are measured. An app that's up could remember the extra ones.
                if matches!(c.way, Way::Command { .. }) && plan.start.is_none() && !out.saved && out.ms < 2000 && varies(i, &out) {
                    for _ in 0..3 {
                        let more = side.as_ref().expect("started above").check(c, plan, &http, &mut browser, patience);
                        self.go_on()?;
                        if more.saved || more.error.is_some() || more.status != out.status { break; }
                        out.also.push(more.text);
                    }
                }
                saved = out.saved;
                Ok(out)
            }).collect()
        };
        let before = pass(&old, "old version", &[], &|_| None, &|_| false, &|_| None, &|_, _| false, &|_| None)?;
        let mut again = pass(&old, "old version again", &before, &|_| None, &|_| false, &|_| None, &|i, o| o.status == before[i].status && o.text != before[i].text, &|_| None)?;
        let mut after = pass(&new, "new version", &[], &|i| Some(before[i].ms.max(again[i].ms)), &|i| [&before, &again].iter().any(|o| !o[i].went_wrong(&plan.checks[i])),
            &|i| {
                let (a, b) = (&before[i], &again[i]);
                let look = if plan.checks[i].expect == Some(Expect::Change) && letters(&a.text) != letters(&b.text) { true } else if a.same_as(b) || a.kind == "text" || a.kind == "json" { plan.checks[i].expect != Some(Expect::Change) } else { a.image != b.image && (a.moving.is_empty() || b.moving.is_empty()) };
                look.then(|| [a.clone(), b.clone()])
            }, &|i, _| !again[i].also.is_empty(), &|_| None)?;
        // A clock can say the same twice, and so can a page that picks something by chance. When the new version
        // keeps giving something else, the old one is asked once more, to see if it still gives the same as before.
        for round in 0..3 {
            // Once is enough, unless the new version is the one that says something else each time.
            let ask: Vec<usize> = unsure.borrow().iter().copied().filter(|&i| again[i].also.is_empty() && (round == 0 || (before[i].same_as(&again[i]) && !after[i].also.is_empty() && !always_new(&[before[i].clone()], &after[i])))).collect();
            let Some(&last) = ask.last() else { break };
            // The checks before it run as well, since an app can remember them.
            let more = pass(&old, "old version again", &before, &|_| None, &|_| false, &|_| None, &|_, _| false, &|i| (i > last).then(|| again[i].clone()));
            self.go_on()?;
            for (i, o) in more.into_iter().flatten().enumerate().filter(|(i, _)| ask.contains(i)) {
                if o.went_wrong(&plan.checks[i]) || o.same_as(&before[i]) { continue; }
                // The one that differs more says more, and its picture is the one to go by.
                let words = |o: &Output| o.text.replace(|c: char| c.is_ascii_digit(), "");
                let alike = before[i].same_as(&again[i]);
                // What was the same twice and isn't now comes from luck, one value at a time.
                if let Some(text) = (!alike && o.kind == "json").then(|| other_values(&before[i].text, &again[i].text, &o.text)).flatten() { again[i].text = text; continue; }
                let other = if alike || (words(&before[i]) == words(&again[i]) && words(&before[i]) != words(&o)) { std::mem::replace(&mut again[i], o) } else { o };
                if !alike && other.kind != "json" {
                    again[i].also.push(other.text);
                    again[i].image_again = other.image.filter(|o| Some(o) != before[i].image.as_ref() && Some(o) != again[i].image.as_ref());
                }
            }
        }
        // Only what never looks the same has use for another picture.
        for (i, o) in after.iter_mut().enumerate() { if before[i].image == again[i].image { o.image_again = None; } }
        drop(browser);
        let seconds = started.elapsed().as_secs();
        // They stay up to be used by hand. The results are there even if this goes wrong.
        if plan.start.is_some() {
            say("Starting both with fresh data".into());
            let _ = self.start_both(&old, &new, plan, &http);
        }
        let checks = plan.checks.iter().cloned().zip(before).zip(again).zip(after)
            .map(|(((check, before), again), after)| { let mut c = Checked { check, before, again, after }; c.compare_with_what_worked(); c.find_chance(); c.keep_what_differs(); c }).collect();
        Ok(Some(Results { plan: id, saved_at: crate::saved::now(), seconds, base: base.to_string(), checks, stumbled: stumbled.into_inner() }))
    }

    /// Sends one request to both versions, as someone from the plan when `who` says so.
    pub fn send(&self, r: &Request, who: Option<&str>, rt: tokio::runtime::Handle) -> Result<(Output, Output), String> {
        let _turn = held(&self.turn);
        let live = held(&self.live);
        let Live { before, after, hand, plan, .. } = live.as_ref().ok_or(NOT_UP)?;
        if !r.only_reads() { hand.changed.store(true, Relaxed); }
        let http = Http::new(rt)?;
        let to = |side: &Side| {
            let started = Instant::now();
            let out = (|| {
                let session = match who {
                    Some(w) => side.sign_in(w, plan.logins.get(w).ok_or(format!("There's no login called {w} in the plan."))?, &http, &mut None)?,
                    None => Session::default(),
                };
                http.send(&side.url(""), r, &session)
            })();
            side.tidy(Output { ms: started.elapsed().as_millis() as u64, ..out.unwrap_or_else(Output::failed) })
        };
        Ok((to(before), to(after)))
    }
}

/// Where the copies of every repository are, and where this one's are.
fn copies_dir(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let all = crate::saved::cache_dir().ok_or("There's no home folder to keep the two versions in.")?.join("preview");
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let ours = all.join(format!("{name}-{}", crate::saved::text_id(&root.display().to_string())));
    Ok((all, ours))
}

fn letters(t: &str) -> String { t.replace(|c: char| c.is_ascii_digit(), "") }

/// Whether fewer lines vary in the new version than in the old one, which is how a fix for something that only goes
/// wrong now and then looks. Numbers don't count.
fn settles(were: &[Output], out: &Output) -> bool {
    if out.kind == "json" || were.iter().all(|o| letters(&o.text) == letters(&were[0].text)) { return false; }
    let vary = |all: &[&String]| {
        let all: Vec<Vec<String>> = all.iter().map(|t| t.lines().map(letters).collect()).collect();
        all[0].iter().filter(|l| !all.iter().all(|o| o.contains(l))).count()
    };
    let (old, new): (Vec<_>, Vec<_>) = (were.iter().map(|o| &o.text).collect(), std::iter::once(&out.text).chain(&out.also).collect());
    vary(&new) < vary(&old)
}

/// Whether a page says something in every run that the old version never said. Numbers don't count, since a time
/// is another one in each run.
fn always_new(were: &[Output], out: &Output) -> bool {
    let lines = |t: &str| t.lines().map(|l| l.replace(|c: char| c.is_ascii_digit(), "")).collect::<std::collections::HashSet<_>>();
    let (old, more) = (were.iter().map(|o| lines(&o.text)).collect::<Vec<_>>(), out.also.iter().map(|t| lines(t)).collect::<Vec<_>>());
    lines(&out.text).iter().any(|l| !old.iter().any(|o| o.contains(l)) && more.iter().all(|m| m.contains(l)))
}

/// Goes through answers in JSON that have the same fields, and changes the first one's values.
fn each_value(v: &mut serde_json::Value, others: &[&serde_json::Value], f: &dyn Fn(&mut serde_json::Value, &[&serde_json::Value])) -> Option<()> {
    use serde_json::Value::{Array, Object};
    match v {
        Object(m) => {
            let others = others.iter().map(|o| o.as_object().filter(|o| o.len() == m.len())).collect::<Option<Vec<_>>>()?;
            for (k, v) in m.iter_mut() { each_value(v, &others.iter().map(|o| o.get(k)).collect::<Option<Vec<_>>>()?, f)?; }
        }
        Array(l) => {
            let others = others.iter().map(|o| o.as_array().filter(|o| o.len() == l.len())).collect::<Option<Vec<_>>>()?;
            for (i, v) in l.iter_mut().enumerate() { each_value(v, &others.iter().map(|o| &o[i]).collect::<Vec<_>>(), f)?; }
        }
        _ => f(v, others),
    }
    Some(())
}

fn read_all<const N: usize>(all: [&str; N]) -> Option<[serde_json::Value; N]> {
    all.iter().map(|t| serde_json::from_str(t).ok()).collect::<Option<Vec<_>>>()?.try_into().ok()
}

/// The new version's answer. A value that was the same twice in the old version, and that the new one gave as well in
/// another run, is the one to compare with.
fn with_luck(were: &[Output], out: &str, more: &str) -> String {
    let settled = || {
        let [mut now, a, b, more] = read_all([out, &were.first()?.text, &were.last()?.text, more])?;
        each_value(&mut now, &[&a, &b, &more], &|v, o| if o[0] == o[1] && o[0] == o[2] { *v = o[0].clone(); })?;
        Some(now.to_string())
    };
    settled().unwrap_or_else(|| out.to_string())
}

/// The second answer of the old version, with what a third one has where the first two were the same.
fn other_values(before: &str, again: &str, third: &str) -> Option<String> {
    let [mut again, before, third] = read_all([again, before, third])?;
    each_value(&mut again, &[&before, &third], &|v, o| if v == o[0] { *v = o[1].clone(); })?;
    Some(again.to_string())
}

/// Whether every run of the new version has another word where the old one had the same word twice, in output that
/// varies. The size of a file with a random name in it can be one that twice, and then another.
fn moved(were: &[Output], out: &Output) -> bool {
    let laid_out = |t: &str| if out.kind == "json" { serde_json::from_str::<serde_json::Value>(t).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()) } else { None }.unwrap_or_else(|| t.to_string());
    let words = |t: &str| laid_out(t).lines().map(|l| l.split_whitespace().map(str::to_string).collect::<Vec<_>>()).collect::<Vec<_>>();
    let same = |a: &[Vec<String>], b: &[Vec<String>]| a.len() == b.len() && a.iter().zip(b).all(|(a, b)| a.len() == b.len());
    let (Some(a), Some(b)) = (were.first().map(|o| words(&o.text)), were.last().map(|o| words(&o.text))) else { return false };
    let new: Vec<_> = std::iter::once(&out.text).chain(&out.also).map(|t| words(t)).collect();
    // Without the same lines there's nothing to tell which word is which.
    if !same(&a, &b) || new.iter().any(|n| !same(&a, n)) { return true; }
    a.iter().zip(&b).enumerate().any(|(l, (a, b))| a.iter().zip(b).enumerate().any(|(w, (a, b))| a == b && new.iter().all(|n| &n[l][w] != a)))
}

/// Scripts the checks use are the same ones for both versions. A build may have put something beside them,
/// also in a folder of theirs, and that stays when it isn't built again. Someone who tried the build by hand
/// has the same files in their own folder, and those don't take the place of what was built here.
fn copy_scripts(root: &Path, dir: &Path, wrote: Option<&[PathBuf]>) -> std::io::Result<()> {
    fn over(from: &Path, to: &Path, at: &Path, wrote: &[PathBuf]) -> std::io::Result<()> {
        let folder = |p: &Path| p.symlink_metadata().is_ok_and(|m| m.is_dir());
        if wrote.iter().any(|w| w == at) { return Ok(()); }
        if !folder(from) || !folder(to) { return git::copy_tree(from, to); }
        for f in std::fs::read_dir(from)? { let f = f?.file_name(); over(&from.join(&f), &to.join(&f), &at.join(&f), wrote)?; }
        Ok(())
    }
    let (from, to) = (root.join(".perspica"), dir.join(".perspica"));
    match wrote { Some(wrote) => over(&from, &to, Path::new(".perspica"), wrote), None => git::copy_tree(&from, &to) }
}

/// The files in a copy that aren't in Git or are beside the scripts, each with its size and when it was written.
fn loose(dir: &Path) -> std::collections::BTreeMap<PathBuf, (u64, Option<std::time::SystemTime>)> {
    fn scripts(dir: &Path, at: &Path, all: &mut Vec<PathBuf>) {
        for f in std::fs::read_dir(dir.join(at)).into_iter().flatten().flatten() {
            let at = at.join(f.file_name());
            if f.file_type().is_ok_and(|t| t.is_dir()) { scripts(dir, &at, all); } else { all.push(at); }
        }
    }
    let mut all: Vec<PathBuf> = git::untracked(dir).unwrap_or_default().into_iter().map(PathBuf::from).collect();
    scripts(dir, Path::new(".perspica"), &mut all);
    all.into_iter().filter_map(|f| { let m = dir.join(&f).symlink_metadata().ok()?; Some((f, (m.len(), m.modified().ok()))) }).collect()
}

/// Beside a copy: what it was built from, how many seconds that took and which files that aren't in Git it wrote.
fn built_file(dir: &Path) -> PathBuf { dir.with_extension("built") }

fn built(dir: &Path) -> Option<(String, u64, Vec<PathBuf>)> {
    if !dir.join(".git").exists() { return None; }
    serde_json::from_str(&std::fs::read_to_string(built_file(dir)).ok()?).ok()
}

/// What the old and the new copy are built from: the code, the commands and the files they share.
fn build_ids(root: &Path, base: &str, plan: &Plan) -> Result<[String; 2], String> {
    let setup = Plan { setup: plan.setup.clone(), ..Default::default() };
    let mut how = plan.setup.join("\n");
    for (name, text) in scripts(root, &setup) { how += &format!("\n{name}\n{text}"); }
    for path in &plan.share { how += &format!("\n{path} {}", git::file_id(&root.join(path))); }
    Ok([base.to_string(), git::now_id(root)?].map(|code| crate::saved::text_id(&format!("{code}\n{how}"))))
}

/// Which of the two have to be built before they can start, and how many seconds it took last time.
pub fn to_build(root: &Path, base: &str, plan: &Plan) -> ([bool; 2], Option<u64>) {
    if plan.setup.is_empty() { return ([false; 2], None); }
    let Ok((_, ours)) = copies_dir(root) else { return ([true; 2], None) };
    let (was, ids) = ([built(&ours.join("old")), built(&ours.join("new"))], build_ids(root, base, plan).ok());
    let needs = [0, 1].map(|i| ids.is_none() || was[i].as_ref().map(|b| &b.0) != ids.as_ref().map(|ids| &ids[i]));
    // Each took about as long as the other.
    let took = was.iter().flatten().map(|b| b.1).max();
    (needs, took.map(|t| t * needs.iter().filter(|n| **n).count() as u64))
}

/// Where the two versions of a repository are kept between runs, so a rebuild only builds what changed.
/// Neither is the working tree: what a plan runs can't delete or overwrite anything there.
fn copies(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let (all, ours) = copies_dir(root)?;
    std::fs::create_dir_all(&ours).map_err(|e| format!("Couldn't make {}: {e}", ours.display()))?;
    if let Some(free) = free_space(&ours).filter(|&b| b < 1 << 30) {
        return Err(format!("There's only {} MB free on this disk. Two copies and what they build could fill it. Free some up first, for example in {}.", free >> 20, all.display()));
    }
    let _ = std::fs::write(ours.join("used"), "");
    // Builds are big. Repositories not previewed for two weeks start over.
    for dir in std::fs::read_dir(&all).into_iter().flatten().flatten().map(|d| d.path()).filter(|d| *d != ours) {
        let used = dir.join("used").metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if used.is_some_and(|age| age > Duration::from_secs(14 * 86_400)) { let _ = std::fs::remove_dir_all(dir); }
    }
    Ok((ours.join("old"), ours.join("new")))
}

fn free_space(dir: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        let path = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(dir.as_os_str())).ok()?;
        // SAFETY: `fs` is only read once statvfs says it filled it in.
        let mut fs: libc::statvfs = unsafe { std::mem::zeroed() };
        #[allow(clippy::unnecessary_cast)]
        if unsafe { libc::statvfs(path.as_ptr(), &mut fs) } == 0 { return Some(fs.f_bavail as u64 * fs.f_frsize as u64); }
    }
    let _ = dir;
    None
}

/// Copies an untracked file or folder from the working tree into a version. Each gets its own, so two
/// versions never write to the same database. What the version tracks itself stays as it is.
fn share(root: &Path, dir: &Path, path: &str) -> Result<(), String> {
    use std::path::Component;
    let parts: Vec<_> = Path::new(path).components().filter(|c| *c != Component::CurDir).collect();
    if parts.is_empty() || !parts.iter().all(|c| matches!(c, Component::Normal(_))) {
        return Err(format!("\"share\" takes paths inside the repository, and {path} isn't one."));
    }
    if parts[0].as_os_str() == ".perspica" || !root.join(path).exists() || git::is_tracked(dir, path) { return Ok(()); }
    git::copy_tree(&root.join(path), &dir.join(path)).map_err(|e| format!("Couldn't copy {path}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Stopping a run stops every command, also one that another test waits for. So these take turns.
    static TURN: Mutex<()> = Mutex::new(());

    #[test]
    fn how_it_starts_is_kept_beside_the_checks() {
        let dir = std::env::temp_dir().join(format!("perspica-start-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".perspica")).unwrap();
        save_start(&dir, &["npm ci".into()], "npm start", "/").unwrap();
        let (p, _) = plan(&dir).unwrap().unwrap();
        assert_eq!((p.setup.len(), p.start.unwrap().run.as_str(), p.checks.len()), (1, "npm start", 0));
        std::fs::write(dir.join(PLAN_FILE), r#"{"start":{"run":"a","stop":"b"},"checks":[{"title":"t","page":"/"}]}"#).unwrap();
        save_start(&dir, &[], "c", "/up").unwrap();
        let (p, _) = plan(&dir).unwrap().unwrap();
        let start = p.start.unwrap();
        assert_eq!((start.run.as_str(), start.ready.as_str(), start.stop.as_deref(), p.checks.len()), ("c", "/up", Some("b"), 1));

        std::fs::write(dir.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
        assert_eq!(guess_start(&dir), Some((vec!["npm install".into()], "npm run dev -- --port $PORT".into())));
        std::fs::write(dir.join("package.json"), r#"{"scripts":{"start":"node a.js","build":"tsc"}}"#).unwrap();
        std::fs::write(dir.join("yarn.lock"), "").unwrap();
        assert_eq!(guess_start(&dir), Some((vec!["yarn install".into(), "yarn run build".into()], "yarn run start".into())));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_command_leaves_nothing_running() {
        let _turn = held(&TURN);
        let data = std::env::temp_dir().join(format!("perspica-left-{}", std::process::id()));
        std::fs::create_dir_all(&data).unwrap();
        let place = || Place { dir: data.clone(), port: 1, data: data.clone(), more: [2, 3] };
        // SAFETY: signal 0 only asks if the program is there.
        let up = |id: &str| unsafe { libc::kill(id.trim().parse().unwrap(), 0) } == 0;
        let gone = |id: &str| (0..100).any(|_| { std::thread::sleep(Duration::from_millis(20)); !up(id) });

        // One that doesn't listen, as a server that takes its time to stop.
        let o = place().run("(trap '' TERM; sleep 60) & echo $!", Duration::from_secs(5));
        assert!(gone(&o.text), "{} is still running", o.text);

        // A crash ends with the same number, whether or not a shell is around it.
        for line in ["kill -SEGV $$", "sh -c 'kill -SEGV $$'; exit $?"] { assert_eq!(place().run(line, Duration::from_secs(5)).status, Some(139)); }

        // What a step starts is there for the next one, and ends with the version it was for.
        let side = Side { place: place(), app: None, stop: None, sessions: Default::default(), refused: Default::default(), commit: None };
        side.do_step("sleep 60 & echo $! > helper").unwrap();
        let id = std::fs::read_to_string(data.join("helper")).unwrap();
        assert!(up(&id));
        drop(side);
        assert!(gone(&id), "the helper is still running");
        assert!(held(&RUNNING).helpers.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn what_runs_beside_an_app_gets_time_to_end() {
        let _turn = held(&TURN);
        let dir = std::env::temp_dir();
        let note = dir.join(format!("perspica-ending-{}", std::process::id()));
        let place = Place { dir: dir.clone(), port: 9, data: dir, more: [0, 0] };
        // The app ends at once. What's beside it, like a database, has something to put away first.
        let line = format!("sh -c 'trap \"sleep 0.4; echo done > {}; exit\" TERM; echo up; while :; do sleep 0.05; done' & sleep 60", note.display());
        let mut app = place.command(&line).stdout(std::process::Stdio::piped()).spawn().unwrap();
        started(&mut app);
        std::io::Read::read_exact(app.stdout.as_mut().unwrap(), &mut [0; 3]).unwrap();
        stop(&mut app);
        assert_eq!(std::fs::read_to_string(&note).unwrap().trim(), "done");
        std::fs::remove_file(&note).unwrap();
        // One that doesn't listen ends too.
        let mut deaf = place.command("trap '' TERM INT; echo up; while :; do sleep 0.05; done").stdout(std::process::Stdio::piped()).spawn().unwrap();
        started(&mut deaf);
        std::io::Read::read_exact(deaf.stdout.as_mut().unwrap(), &mut [0; 3]).unwrap();
        let (id, began) = (deaf.id(), Instant::now());
        stop(&mut deaf);
        assert!(began.elapsed() < Duration::from_secs(5));
        // Linux still counts a program in the group for a moment after it was killed.
        assert!((0..100).any(|_| { std::thread::sleep(Duration::from_millis(20)); empty(id) }));
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_is_no_web_app_is_enough_for_commands() {
        let _turn = held(&TURN);
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _in = rt.enter();
        let http = Http::new(rt.handle().clone()).unwrap();
        // It hangs up on whoever says something, as a database does with a web request.
        let start: Start = serde_json::from_str(r#"{"run":"exec python3 -c 'import os, socket\ns = socket.create_server((\"127.0.0.1\", int(os.environ[\"PORT\"])))\nwhile True: s.accept()[0].close()'"}"#).unwrap();
        let mut side = Side::new(&std::env::temp_dir()).unwrap();
        let began = Instant::now();
        side.start(&start, false, &http).unwrap();
        assert!(began.elapsed() < Duration::from_secs(20));
    }

    #[cfg(unix)]
    #[test]
    fn runs_what_was_built_every_time() {
        let _turn = held(&TURN);
        let all = std::env::temp_dir().join(format!("perspica-built-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&all);
        let root = all.join("shop");
        std::fs::create_dir_all(root.join("dist")).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&root).args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).output().unwrap().status.success());
        let write = |f: &str, t: &str| std::fs::write(root.join(f), t).unwrap();
        // What's built is in Git as well, and nobody has built it for a while.
        git(&["init", "-q", "-b", "main"]);
        for (f, t) in [("src.txt", "one"), ("dist/out.txt", "stale"), ("dist/gone.txt", "stale")] { write(f, t); }
        git(&["add", "."]);
        git(&["commit", "-qm", "one"]);
        let base = String::from_utf8(std::process::Command::new("git").arg("-C").arg(&root).args(["rev-parse", "HEAD"]).output().unwrap().stdout).unwrap();
        write("src.txt", "two");
        // Someone tried the build in their own folder first.
        std::fs::create_dir(root.join(".perspica")).unwrap();
        for f in [".perspica/app", "app"] { write(f, "by hand"); }
        let plan: Plan = serde_json::from_value(serde_json::json!({ "setup": ["cp src.txt dist/out.txt && rm dist/gone.txt && cp src.txt .perspica/app && cp src.txt app"],
            "checks": [{ "title": "Read it", "command": "cat dist/out.txt .perspica/app app; ls dist; echo worn > dist/out.txt" }] })).unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        let said = || {
            let runner = Runner::default();
            assert!(runner.begin(runner.stops()));
            let r = runner.run(&root, base.trim(), &plan, "a".into(), false, rt.handle().clone()).unwrap().unwrap();
            [&r.checks[0].before, &r.checks[0].again, &r.checks[0].after].map(|o| o.text.trim().to_string())
        };
        let first = said();
        assert_eq!((first[0].as_str(), first[2].as_str()), ("oneoneoneout.txt", "twotwotwoout.txt"));
        let second = said();
        assert_eq!((second[0].as_str(), second[2].as_str()), ("oneoneoneout.txt", "twotwotwoout.txt"));
        let (old, _) = copies(&root).unwrap();
        std::fs::remove_dir_all(old.parent().unwrap()).unwrap();
        std::fs::remove_dir_all(&all).unwrap();
    }

    #[test]
    fn knows_what_the_new_version_always_says() {
        let page = |t: &str, also: &[&str]| Output { text: t.into(), also: also.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let were = [page("Ad one\nSaved 1.png", &[]), page("Ad two\nSaved 2.png", &[])];
        assert!(always_new(&were, &page("Ad three\nSaved 3.png", &["Ad three\nSaved 4.png"])));
        assert!(!always_new(&were, &page("Ad three\nSaved 3.png", &["Ad four\nSaved 4.png"])));
        assert!(!always_new(&were, &page("Ad two\nSaved 3.png", &["Ad two\nSaved 4.png"])));
    }

    #[test]
    fn knows_a_word_that_moved_from_one_that_varies() {
        let says = |t: &str, also: &[&str]| Output { text: t.into(), also: also.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let were = [says("file a1 has 541 B\ndone", &[]), says("file b2 has 541 B\ndone", &[])];
        assert!(!moved(&were, &says("file c3 has 541 B\ndone", &[])));
        assert!(moved(&were, &says("file c3 has 542 B\ndone", &[])));
        assert!(moved(&were, &says("file c3 has 542 B\ndone", &["file d4 has 543 B\ndone"])));
        assert!(!moved(&were, &says("file c3 has 542 B\ndone", &["file d4 has 541 B\ndone"])));
        assert!(moved(&were, &says("file c3 has 541 B\nwarning\ndone", &[])));
    }

    #[test]
    fn leaves_out_the_commit_of_each_version() {
        let c = ("8a0c43e7f9cd4d9484d4ae8ef859a395940afb8f".to_string(), "2026-12-31T13:47:29Z".to_string());
        let said = |t: &str| without_commit(t, &c);
        assert_eq!(said("tea v1-8a0c43e7f9cd4d9484d4ae8ef859a395940afb8f built 2026-12-31T13:47:29Z"), "tea v1-$COMMIT built $COMMIT_TIME");
        assert_eq!(said("v0.0.0-20261231134729-8a0c43e7f9cd+dirty, v1-3-g8a0c43e7"), "v0.0.0-$COMMIT_TIME-$COMMIT+dirty, v1-3-g$COMMIT");
        for other in ["8a0c43e8f9cd", "18a0c43e7", "8a0c43", "é8a0c43e7zé"] { assert_eq!(said(&format!("id {other}")), format!("id {other}")); }
    }

    #[test]
    fn notices_what_does_not_vary_any_more() {
        let says = |t: &str, also: &[&str]| Output { kind: "page".into(), text: t.into(), also: also.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let were = [says("Teas\nat /leaf/\n10:01", &[]), says("Teas\nat /herb/\n10:02", &[])];
        assert!(settles(&were, &says("Teas\nat /\n10:03", &["Teas\nat /\n10:04"])));
        // Also when the old version was right once.
        assert!(settles(&were, &says("Teas\nat /herb/\n10:03", &["Teas\nat /herb/\n10:04"])));
        assert!(!settles(&were, &says("Teas\nat /\n10:03", &["Teas\nat /spice/\n10:04"])));
        let steady = [says("Teas\n10:01", &[]), says("Teas\n10:02", &[])];
        assert!(!settles(&steady, &says("Tea\n10:03", &[])));
    }

    #[test]
    fn takes_json_one_value_at_a_time() {
        let says = |id: &str, size: u32, packed: u32, n: u32| Output { kind: "json".into(), text: format!(r#"[{{"id":"{id}","size":{size},"packed":{packed},"teas":{n}}}]"#), ..Default::default() };
        let were = [says("a", 541, 337, 2), says("b", 541, 337, 2)];
        assert!(!moved(&were, &says("c", 541, 337, 2)));
        // Two values that come from luck, each in another run, and one that's really different.
        let mut out = says("c", 542, 338, 3);
        assert!(moved(&were, &out));
        out.text = with_luck(&were, &out.text, &says("d", 541, 338, 3).text);
        out.text = with_luck(&were, &out.text, &says("e", 542, 337, 3).text);
        let same = |a: &str, b: &Output| assert_eq!(serde_json::from_str::<serde_json::Value>(a).unwrap(), serde_json::from_str::<serde_json::Value>(&b.text).unwrap());
        same(&out.text, &says("c", 541, 337, 3));
        assert!(moved(&were, &out));
        same(&other_values(&were[0].text, &were[1].text, &says("f", 542, 337, 2).text).unwrap(), &says("b", 542, 337, 2));
        assert!(other_values("[1]", "[1]", "[1,2]").is_none());
        assert_eq!(with_luck(&were, "{}", "{}"), "{}");
    }

    #[cfg(unix)]
    #[test]
    fn asks_the_old_version_again_before_it_believes_a_difference() {
        let _turn = held(&TURN);
        let all = std::env::temp_dir().join(format!("perspica-unsure-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&all);
        let root = all.join("shop");
        std::fs::create_dir_all(&root).unwrap();
        let git = |args: &[&str]| std::process::Command::new("git").arg("-C").arg(&root).args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).output().unwrap();
        git(&["init", "-q", "-b", "main"]);
        std::fs::write(root.join("a.txt"), "one").unwrap();
        git(&["add", "."]);
        git(&["commit", "-qm", "one"]);
        let base = String::from_utf8(git(&["rev-parse", "HEAD"]).stdout).unwrap();
        std::fs::write(root.join("a.txt"), "two").unwrap();
        // A clock that says the same in the first two runs, and something that's really different.
        let clock = format!("echo x >> '{0}/runs'; n=$(wc -l < '{0}/runs'); echo \"It is 12:00:0$((n / 3))\"", all.display());
        // A slow one with another name each time, and a size that only the third run has.
        let sizes = format!("sleep 2.1; echo x >> '{0}/sizes'; n=$(wc -l < '{0}/sizes'); echo \"file $((n * 7919)) has $([ $n -eq 3 ] && echo 542 || echo 541) B\"", all.display());
        let plan: Plan = serde_json::from_value(serde_json::json!({ "checks": [{ "title": "Clock", "expect": "same", "command": clock }, { "title": "Read it", "expect": "same", "command": "cat a.txt" }, { "title": "Size", "expect": "same", "command": sizes }] })).unwrap();
        let runner = Runner::default();
        assert!(runner.begin(runner.stops()));
        let rt = tokio::runtime::Runtime::new().unwrap();
        let r = runner.run(&root, base.trim(), &plan, "a".into(), false, rt.handle().clone()).unwrap().unwrap();
        let said = |c: &Checked| [&c.before, &c.again, &c.after].map(|o| o.text.trim().to_string());
        let [before, again, _] = said(&r.checks[0]);
        assert_eq!(before, "It is 12:00:00");
        assert_ne!(before, again);
        assert_eq!(said(&r.checks[1]), ["one", "one", "two"]);
        let size = &r.checks[2];
        assert!(size.after.text.contains("542 B") && size.after.also.iter().any(|t| t.contains("541 B")));
        assert_eq!((size.after.also.len(), size.again.also.len()), (1, 1));
        let (old, _) = copies(&root).unwrap();
        std::fs::remove_dir_all(old.parent().unwrap()).unwrap();
        std::fs::remove_dir_all(&all).unwrap();
    }

    #[test]
    fn compares_with_the_time_the_old_version_worked() {
        let check = |json| serde_json::from_str::<Check>(json).unwrap();
        let (no, yes) = (Output::failed("The page didn't open".into()), Output { text: "Hello".into(), status: Some(200), ..Default::default() });
        let mut c = Checked { check: check(r#"{"title":"Home","page":"/"}"#), before: no.clone(), again: yes.clone(), after: yes.clone() };
        c.compare_with_what_worked();
        assert_eq!((c.before.text.as_str(), c.again.error.is_some()), ("Hello", true));
        let mut c = Checked { check: c.check, before: yes.clone(), again: no, after: yes };
        c.compare_with_what_worked();
        assert_eq!(c.before.text, "Hello");
    }

    #[test]
    fn gives_out_ports_nothing_listens_on() {
        let all: Vec<u16> = (0..60).map(|_| free_port().unwrap()).collect();
        assert_eq!(all.iter().collect::<std::collections::HashSet<_>>().len(), 60);
        assert!(all.iter().all(|p| (20000..32000).contains(p)));
        // One that's listened on is left out, on whichever address that is.
        let next = u32::from(free_port().unwrap()) + 3;
        let _held = [std::net::TcpListener::bind(("127.0.0.1", next as u16))];
        assert!((0..10).all(|_| u32::from(free_port().unwrap()) != next));
    }

    /// Someone who can't sign in is tried twice, and the other checks don't wait for it again.
    #[test]
    fn gives_up_on_a_sign_in_that_keeps_failing() {
        let _turn = held(&TURN);
        let door = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = door.local_addr().unwrap().port();
        let tries = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = tries.clone();
        std::thread::spawn(move || for s in door.incoming().flatten() {
            let mut s = s;
            let _ = std::io::Read::read(&mut s, &mut [0; 2048]);
            count.fetch_add(1, Relaxed);
            let _ = std::io::Write::write_all(&mut s, b"HTTP/1.1 401 No\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno");
        });
        // A version's data is deleted with it, so this needs a folder of its own.
        let dir = std::env::temp_dir().join(format!("perspica-refused-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let side = Side { place: Place { dir: dir.clone(), port, data: dir, more: [0, 0] }, app: None, stop: None, sessions: Default::default(), refused: Default::default(), commit: None };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let http = Http::new(rt.handle().clone()).unwrap();
        let login: Login = serde_json::from_str(r#"{"request":{"method":"POST","path":"/login"}}"#).unwrap();
        for _ in 0..5 { assert!(side.sign_in_or_give_up("ada", &login, &http, &mut None).unwrap_err().contains("It answered 401")); }
        assert_eq!(tries.load(Relaxed), 2);
    }

    #[test]
    fn a_program_built_beside_the_scripts_stays_until_the_next_build() {
        let all = std::env::temp_dir().join(format!("perspica-beside-{}", std::process::id()));
        let (root, copy) = (all.join("root"), all.join("copy"));
        std::fs::create_dir_all(root.join(".perspica")).unwrap();
        std::fs::write(root.join(".perspica/start.sh"), "one").unwrap();
        std::fs::create_dir(root.join(".perspica/site")).unwrap();
        std::fs::write(root.join(".perspica/site/page.html"), "one").unwrap();
        copy_scripts(&root, &copy, None).unwrap();
        std::fs::write(copy.join(".perspica/app"), "built").unwrap();
        std::fs::write(copy.join(".perspica/site/bundle.js"), "built").unwrap();
        std::fs::write(root.join(".perspica/site/page.html"), "two").unwrap();
        std::fs::write(root.join(".perspica/start.sh"), "two").unwrap();
        copy_scripts(&root, &copy, Some(&[])).unwrap();
        assert_eq!(std::fs::read_to_string(copy.join(".perspica/start.sh")).unwrap(), "two");
        assert_eq!(std::fs::read_to_string(copy.join(".perspica/site/page.html")).unwrap(), "two");
        assert!(copy.join(".perspica/app").exists() && copy.join(".perspica/site/bundle.js").exists());
        copy_scripts(&root, &copy, None).unwrap();
        assert!(!copy.join(".perspica/app").exists());
        std::fs::remove_dir_all(&all).unwrap();
    }

    #[test]
    fn a_stop_is_only_for_what_ran_when_it_was_pressed() {
        let _turn = held(&TURN);
        let r = Runner::default();
        assert!(r.begin(r.stops()));
        std::thread::scope(|s| {
            let stop = s.spawn(|| r.stop());
            while r.go_on().is_ok() { std::thread::sleep(Duration::from_millis(1)); }
            // The first one ends, and someone starts another at once.
            *held(&r.step) = None;
            assert!(r.begin(r.stops()));
            let began = Instant::now();
            stop.join().unwrap();
            assert!(began.elapsed() < Duration::from_secs(5) && r.go_on().is_ok());
        });
        // One that was asked for before a stop doesn't begin after it.
        *held(&r.step) = None;
        let asked = r.stops();
        r.stop();
        assert!(r.begin(asked) && r.go_on().is_err());
    }

    #[test]
    fn builds_again_only_for_other_code() {
        let dir = std::env::temp_dir().join(format!("perspica-now-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".perspica")).unwrap();
        let git = |args: &[&str]| assert!(Command::new("git").arg("-C").arg(&dir).args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).stdout(Stdio::null()).status().unwrap().success());
        std::fs::write(dir.join("a.txt"), "one").unwrap();
        for args in [&["init", "-q"][..], &["add", "."], &["commit", "-qm", "One"]] { git(args); }
        let id = |p: &Plan| build_ids(&dir, "base", p).unwrap();
        let plan = Plan { setup: vec!["make".into()], ..Default::default() };
        let first = id(&plan);
        // The checks have nothing to do with the build.
        std::fs::write(dir.join(PLAN_FILE), "{}").unwrap();
        assert_eq!(id(&plan), first);
        std::fs::write(dir.join("new.txt"), "x").unwrap();
        let second = id(&plan);
        assert!(second[0] == first[0] && second[1] != first[1]);
        std::fs::write(dir.join("a.txt"), "two").unwrap();
        assert_ne!(id(&plan)[1], second[1]);
        // Other commands build both.
        let other = id(&Plan { setup: vec!["make all".into()], ..Default::default() });
        assert!(other[0] != first[0] && other[1] != first[1]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reads_each_way_to_check() {
        let plan: Plan = serde_json::from_str(r##"{ "setup": ["make"], "start": { "run": "serve" }, "checks": [
            { "title": "a", "expect": "same", "command": "ls" },
            { "title": "b", "request": { "path": "/x", "body": { "n": 1 } } },
            { "title": "c", "page": "/y", "size": [800, 600], "steps": [{ "fill": "#a", "with": "b" }, { "command": "touch z" }] }
        ] }"##).unwrap();
        assert!(matches!(plan.checks[0].way, Way::Command { .. }));
        assert!(matches!(plan.checks[1].way, Way::Request { .. }));
        assert!(matches!(&plan.checks[2].way, Way::Page { steps, .. } if steps.len() == 2));
        assert_eq!(plan.start.as_ref().unwrap().ready, "/");
        // Everything that would run is shown, also what a page's steps run.
        assert_eq!(commands(&plan), ["make", "serve", "ls", "touch z"]);
    }

    #[test]
    #[cfg(unix)]
    fn removes_what_a_killed_run_left() {
        let dir = std::env::temp_dir().join(format!("perspica-sweep-{}", std::process::id()));
        let mut gone = Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        let [old, mine, other] = [format!("perspica-run-{}-1", gone.id()), format!("perspica-run-{}-1", std::process::id()), "perspica-run-x".into()].map(|n| dir.join(n));
        for d in [&old, &mine, &other] { std::fs::create_dir_all(d).unwrap(); }
        sweep(&dir);
        assert_eq!([old.exists(), mine.exists(), other.exists()], [false, true, true]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn shows_the_scripts_a_plan_runs() {
        let dir = std::env::temp_dir().join(format!("perspica-scripts-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".perspica")).unwrap();
        std::fs::write(dir.join(PLAN_FILE), r#"{"checks":[{"title":"a","command":"sh .perspica/a.sh; cat .perspica/none .perspica/../x"}]}"#).unwrap();
        std::fs::write(dir.join(".perspica/a.sh"), "node .perspica/b.mjs.").unwrap();
        std::fs::write(dir.join(".perspica/b.mjs"), "one").unwrap();
        let (p, id) = plan(&dir).unwrap().unwrap();
        assert_eq!(scripts(&dir, &p).iter().map(|s| s.0.as_str()).collect::<Vec<_>>(), [".perspica/a.sh", ".perspica/b.mjs"]);
        // Another script is another thing to agree to.
        std::fs::write(dir.join(".perspica/b.mjs"), "two").unwrap();
        assert_ne!(plan(&dir).unwrap().unwrap().1, id);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_misspelled_part_is_an_error() {
        assert!(read_plan(r#"{ "chekcs": [] }"#).is_err());
        assert!(read_plan(r#"{ "checks": [{ "title": "a", "comand": "ls" }] }"#).is_err());
    }

    #[test]
    fn says_which_check_is_wrong() {
        let wrong = |t: &str| read_plan(t).unwrap_err();
        assert!(wrong(r#"{ "start": { "run": "x" }, "checks": [{ "title": "Pay", "page": "/", "steps": [{ "clik": "a" }] }] }"#).starts_with("\"Pay\", \"steps\" is wrong: unknown field `clik`"));
        assert_eq!(wrong(r#"{ "checks": [{ "title": "Pay", "page": "/" }] }"#), "\"Pay\" needs the app running, and there's no \"start\"");
        assert_eq!(wrong(r#"{ "checks": [{ "title": "Pay", "as": "ada", "command": "ls" }] }"#), "\"Pay\" is signed in as \"ada\", which isn't in \"logins\"");
        assert_eq!(wrong(r#"{ "logins": { "ada": {} }, "checks": [] }"#), "the login \"ada\" needs either \"request\" or \"page\"");
    }

    #[test]
    fn long_output_is_cut_at_a_line_with_a_sum_of_the_rest() {
        assert_eq!(cut("short".into()), ("short".into(), None));
        let long = "é line\n".repeat(MAX_OUTPUT / 4);
        let ((a, one), (_, two)) = (cut(long.clone()), cut(format!("{long}more")));
        assert!(a.len() < MAX_OUTPUT + 60 && a.ends_with("line\n(cut here, the rest is too long to show)"));
        assert!(one.is_some() && one != two);
    }

    #[test]
    fn keeps_only_the_steps_that_differ() {
        let out = |s: &[&str]| Output { shots: s.iter().map(|s| Some(s.to_string())).collect(), ..Default::default() };
        let check = || serde_json::from_str(r#"{"title":"a","page":"/"}"#).unwrap();
        let mut c = Checked { check: check(), before: out(&["a", "b", "c"]), again: out(&["a", "b", "x"]), after: out(&["a", "z", "y", "w"]) };
        c.keep_what_differs();
        let kept = |o: &Output| o.shots.iter().map(|s| s.clone().unwrap_or_default()).collect::<Vec<_>>();
        assert_eq!([kept(&c.before), kept(&c.again), kept(&c.after)], [["", "b", "c"], ["", "", "x"], ["", "z", "y"]]);
        let mut same = Checked { check: check(), before: out(&["a"]), again: out(&["b"]), after: out(&["a"]) };
        same.keep_what_differs();
        assert!(same.before.shots.is_empty() && same.again.shots.is_empty());
    }

    #[test]
    fn saves_pictures_where_git_ignores_them() {
        let dir = std::env::temp_dir().join(format!("perspica-pictures-{}", std::process::id()));
        let c: Checked = serde_json::from_str(r#"{"check":{"title":"Save a memo?","page":"/"},"before":{"kind":"page","text":"","ms":0,"image":"Zm9vYg=="},"again":{"kind":"page","text":"","ms":0},"after":{"kind":"page","text":"","ms":0,"image":"Zg=="}}"#).unwrap();
        let r = Results { plan: String::new(), saved_at: 0, seconds: 0, base: String::new(), checks: vec![c], stumbled: vec![] };
        let paths = save_pictures(&dir, &r, &[0, 5]).unwrap();
        assert_eq!(paths, [Some([".perspica/pictures/1-save-a-memo-before.png", ".perspica/pictures/1-save-a-memo-after.png"].map(String::from)), None]);
        assert_eq!(std::fs::read(dir.join(&paths[0].as_ref().unwrap()[0])).unwrap(), b"foob");
        assert_eq!(std::fs::read_to_string(dir.join(".perspica/pictures/.gitignore")).unwrap(), "*\n");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn encodes_base64() {
        assert_eq!(["Zg==", "Zm8=", "Zm9v", "Zm9vYg=="].map(from_base64), [&b"f"[..], b"fo", b"foo", b"foob"]);
        assert_eq!(["", "f", "fo", "foo", "foob"].map(|s| base64(s.as_bytes())), ["", "Zg==", "Zm8=", "Zm9v", "Zm9vYg=="]);
    }

    #[test]
    fn shares_only_what_is_in_the_repository() {
        let dir = std::env::temp_dir();
        assert!(share(&dir, &dir, "../secrets").is_err());
        assert!(share(&dir, &dir, "/etc/passwd").is_err());
        assert!(share(&dir, &dir, ".").is_err());
    }
}
