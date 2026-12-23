//! Has Claude Code write Preview's checks, or only how the app starts. It gets to read the repository and to
//! write in `.perspica/`. It can't run anything.
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use crate::preview;

/// Where it stops by itself, in dollars at API prices.
pub const MAX_COST: &str = "5";

const LIMITS: [&str; 16] = [
    // The file tools only, and those only in this folder.
    "--restricted", "--tools", "Read,Grep,Glob,Write,Edit",
    // What isn't allowed here is refused, and nobody is asked.
    "--permission-mode", "dontAsk", "--allowedTools", "Read,Grep,Glob,Edit(/.perspica/**)",
    // Without the settings, hooks and servers of the person or the repository, which could allow more.
    "--setting-sources", "", "--strict-mcp-config",
    // It isn't a session about this change, so it shouldn't turn up as one.
    "--no-session-persistence",
    "--max-budget-usd", MAX_COST, "--output-format", "stream-json", "--verbose",
];

#[derive(Default)]
pub struct Writer {
    doing: Mutex<Option<(String, Instant)>>,
    stopped: AtomicBool,
    child: Mutex<Option<u32>>,
}

fn held<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

impl Writer {
    /// What it's doing and for how many seconds, while it writes.
    pub fn doing(&self) -> Option<(String, u64)> { held(&self.doing).as_ref().map(|(d, t)| (d.clone(), t.elapsed().as_secs())) }

    /// Takes the job, unless one is being done.
    pub fn begin(&self) -> bool {
        let mut doing = held(&self.doing);
        if doing.is_some() { return false; }
        *doing = Some(("Getting ready".into(), Instant::now()));
        self.stopped.store(false, Ordering::SeqCst);
        true
    }

    fn say(&self, what: String) { if let Some(d) = held(&self.doing).as_mut() { d.0 = what; } }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(id) = *held(&self.child) { preview::stop_group(id); }
    }

    /// Writes the plan. Call `begin` first.
    pub fn write(&self, root: &Path, model: &str, prompt: &str) -> Result<(), String> {
        struct Done<'a>(&'a Writer);
        impl Drop for Done<'_> { fn drop(&mut self) { *held(&self.0.doing) = None; } }
        let _done = Done(self);
        let before = std::fs::read(root.join(preview::PLAN_FILE)).ok();
        let said = self.ask(root, model, prompt)?;
        if let Err(e) = preview::plan(root) {
            // It can't try the file itself, so it's told what's wrong with it, once.
            self.say("Fixing a mistake in the file".into());
            self.ask(root, model, &format!("{e}\n\nFix that in {}, and change nothing else. The format is described here:\n\n{prompt}", preview::PLAN_FILE))?;
        }
        if std::fs::read(root.join(preview::PLAN_FILE)).ok() == before {
            return Err(format!("It ended without writing {}. {}", preview::PLAN_FILE, crate::intel::truncate(said.trim(), 1500)));
        }
        Ok(())
    }

    /// Runs Claude Code once, and gives what it said at the end.
    fn ask(&self, root: &Path, model: &str, prompt: &str) -> Result<String, String> {
        let mut c = Command::new("claude");
        c.current_dir(root).args(["-p", "--model", model]).args(LIMITS)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut c, 0);
        let mut child = c.spawn().map_err(|e| format!("Couldn't start Claude Code: {e}"))?;
        preview::started(&mut child);
        *held(&self.child) = Some(child.id());
        // It may have been stopped before there was anything to stop.
        if self.stopped.load(Ordering::SeqCst) { preview::stop_group(child.id()); }
        let (mut stdin, stdout, mut stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (mut end, mut plain) = (None, String::new());
        let wrong = std::thread::scope(|s| {
            s.spawn(move || { if let Some(mut i) = stdin.take() { let _ = i.write_all(prompt.as_bytes()); } });
            let wrong = s.spawn(move || { let mut t = String::new(); if let Some(e) = &mut stderr { let _ = e.read_to_string(&mut t); } t });
            for line in stdout.into_iter().flat_map(|o| BufReader::new(o).lines()).map_while(Result::ok) {
                let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { plain.push_str(&line); plain.push('\n'); continue };
                if v["type"] == "result" { end = Some(v); continue; }
                for b in v["message"]["content"].as_array().into_iter().flatten() {
                    if let Some(d) = doing(b, root) { self.say(d); }
                }
            }
            wrong.join().unwrap_or_default()
        });
        *held(&self.child) = None;
        let status = child.wait();
        preview::ended(&child);
        if self.stopped.load(Ordering::SeqCst) { return Err("You stopped it.".into()); }
        let said = end.as_ref().and_then(|v| v["result"].as_str()).unwrap_or_default().to_string();
        match &end {
            Some(v) if v["is_error"] != true && status.is_ok_and(|s| s.success()) => Ok(said),
            Some(v) if v["subtype"] == "error_max_budget_usd" => Err(format!("It reached the limit of ${MAX_COST} before it was done.")),
            _ => Err(explain([said.as_str(), wrong.as_str(), plain.as_str()].into_iter().map(str::trim).find(|t| !t.is_empty()).unwrap_or("It ended without saying why."))),
        }
    }
}

fn explain(said: &str) -> String {
    if crate::llm::is_logged_out(said) { return "Claude Code isn't logged in. Run `claude auth login` in a terminal, then try again.".into(); }
    if said.contains("unknown option") { return format!("This needs a newer Claude Code. Run `claude update`, then try again.\n{said}"); }
    format!("Claude Code stopped.\n{}", crate::intel::truncate(said, 1500))
}

/// A tool it uses, in words.
fn doing(block: &serde_json::Value, root: &Path) -> Option<String> {
    if block["type"] != "tool_use" { return None; }
    let input = &block["input"];
    let file = || input["file_path"].as_str().map(|p| Path::new(p).strip_prefix(root).map_or(p.to_string(), |p| p.display().to_string()));
    match block["name"].as_str()? {
        "Read" => Some(format!("Reading {}", file()?)),
        "Write" | "Edit" => Some(format!("Writing {}", file()?)),
        "Grep" | "Glob" => Some(format!("Looking for {}", crate::intel::truncate(input["pattern"].as_str()?, 80))),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_it_does_in_words() {
        let root = Path::new("/r");
        let tool = |name: &str, input: serde_json::Value| doing(&serde_json::json!({ "type": "tool_use", "name": name, "input": input }), root);
        assert_eq!(tool("Read", serde_json::json!({ "file_path": "/r/src/a.rs" })).as_deref(), Some("Reading src/a.rs"));
        assert_eq!(tool("Grep", serde_json::json!({ "pattern": "listen" })).as_deref(), Some("Looking for listen"));
        assert_eq!(tool("Edit", serde_json::json!({ "file_path": "/r/.perspica/preview.json" })).as_deref(), Some("Writing .perspica/preview.json"));
        assert_eq!(doing(&serde_json::json!({ "type": "text", "text": "Hi" }), root), None);
    }

    #[test]
    fn an_old_claude_code_is_told_apart() {
        assert!(explain("error: unknown option '--restricted'").contains("claude update"));
        assert!(explain("Not logged in").contains("claude auth login"));
    }
}
