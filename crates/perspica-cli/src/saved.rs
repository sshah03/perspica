//! Analyses saved to disk, keyed by the exact diff they describe, so reloading
//! the viewer or running perspica again doesn't mean paying for the same
//! analysis twice. Stored in the repository's git directory (`.git/perspica/`),
//! or `~/.cache/perspica/` outside a repository.

use crate::{decisions, github, intel, learn, MultiFileResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

/// Saved analyses (and saved lessons) kept per directory; older ones are removed.
const MAX_SAVED: usize = 50;

#[derive(Debug, Serialize, Deserialize)]
pub struct SavedAnalysis {
    pub provider: String,
    pub model: String,
    /// "standard" | "thorough"
    pub depth: String,
    /// Unix seconds.
    pub saved_at: u64,
    pub groups: Vec<intel::IntentGroup>,
    pub summary: String,
    #[serde(default)]
    pub concerns: Vec<String>,
    /// The perspica version that made it.
    #[serde(default)]
    pub version: String,
    /// What each change id in `groups` stands for. A newer perspica may number the changes
    /// differently, and this is how the groups find them again.
    #[serde(default)]
    pub entries: BTreeMap<u32, String>,
}

impl SavedAnalysis {
    /// The analysis now in `multi`, ready to save.
    pub fn of(multi: &MultiFileResult, provider: &str, model: &str, deep: bool) -> Self {
        let sources = multi.file_sources();
        SavedAnalysis {
            provider: provider.to_string(),
            model: model.to_string(),
            depth: if deep { "thorough" } else { "standard" }.into(),
            saved_at: now(),
            groups: multi.intent_groups.clone().unwrap_or_default(),
            summary: multi.summary.clone().unwrap_or_default(),
            concerns: multi.concerns.clone(),
            version: env!("CARGO_PKG_VERSION").into(),
            entries: intel::entry_signatures(&input(multi, &sources)),
        }
    }
}

fn input<'a>(multi: &'a MultiFileResult, sources: &'a [(String, String, String)]) -> intel::IntelInput<'a> {
    intel::IntelInput {
        results: &multi.results,
        sources,
        cross_file: &multi.cross_file,
        author_context: None,
        requirements: &[],
        budget: None,
    }
}

/// Identifies a diff by every file's paths and contents. Stable across runs (FNV-1a, not
/// std's hasher). It leaves out the perspica version, so saved work outlives an upgrade.
pub fn key(multi: &MultiFileResult) -> String {
    key_of(multi.files.iter().map(|f| [&f.old_path, &f.new_path, &f.old_source, &f.new_source]))
}

/// The same, from each file's old path, new path, old text and new text.
pub fn key_of<'a>(files: impl Iterator<Item = [&'a String; 4]>) -> String {
    fnv(files.flatten())
}

/// Identifies what's being reviewed (a pull request, a branch against its base), however its code changes.
pub fn review_key(multi: &MultiFileResult) -> String {
    let src = &multi.source;
    // The label says when there are uncommitted changes. Committing them doesn't start a new review.
    let label = src.label.trim_end_matches(" (with uncommitted)").to_string();
    let mut parts = vec![src.repo.clone().unwrap_or_default(), label];
    if parts[1].is_empty() {
        parts.extend(multi.files.iter().map(|f| f.new_path.clone()));
    }
    fnv(parts.iter())
}

/// A short id for some text.
pub fn text_id(text: &str) -> String {
    fnv(std::iter::once(&text.to_string()))
}

/// The results for this code. Without any, the last ones of this review, and that they're from earlier code.
pub fn load_preview(key: &str, review: &str) -> Option<(crate::preview::Results, bool)> {
    if let Some(r) = read("preview", key) { return Some((r, false)); }
    let last: String = read("lastpreview", review)?;
    Some((read("preview", &last)?, true))
}

pub fn save_preview(key: &str, review: &str, r: &crate::preview::Results) {
    if let Err(e) = write("preview", key, r).and_then(|_| write("lastpreview", review, &key.to_string())) {
        eprintln!("perspica: couldn't save the preview results ({e}); they will be lost on restart");
    }
}

fn fnv<'a>(parts: impl Iterator<Item = &'a String>) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for p in parts {
        for b in p.as_bytes().iter().chain(&[0xff]) {
            h ^= *b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    format!("{h:016x}")
}

fn dir() -> Option<PathBuf> {
    let git = std::process::Command::new("git").args(["rev-parse", "--path-format=absolute", "--git-common-dir"]).output().ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    match git {
        Some(g) => Some(PathBuf::from(g).join("perspica")),
        None => cache_dir(),
    }
}

/// The user's own cache folder, for what doesn't go in the repository.
pub fn cache_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from)
        .or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from))
        .or_else(|| std::env::home_dir().map(|h| h.join(".cache")))?;
    Some(base.join("perspica"))
}

fn path(kind: &str, key: &str) -> Option<PathBuf> {
    Some(dir()?.join(format!("{kind}-{key}.json")))
}

/// The saved analysis of this diff, with its groups moved onto this run's change ids. None when
/// there's none, or when this perspica sees the diff too differently for it to still fit.
pub fn load(key: &str, multi: &MultiFileResult) -> Option<SavedAnalysis> {
    let mut s: SavedAnalysis = read("analysis", key)?;
    if s.entries.is_empty() {
        return None;
    }
    let sources = multi.file_sources();
    s.groups = intel::remap_groups(&s.groups, &s.entries, &input(multi, &sources))?;
    Some(s)
}

/// Puts everything saved for this diff in the result: the analysis, the lessons and the decisions.
pub fn restore(key: &str, multi: &mut MultiFileResult) {
    if let Some(s) = load(key, multi) {
        apply(multi, s);
    }
    multi.learn = load_learn(key);
    multi.decisions = load_decisions(key);
}

pub fn save(key: &str, analysis: &SavedAnalysis) {
    if let Err(e) = write("analysis", key, analysis) {
        eprintln!("perspica: couldn't save the analysis ({e}); it will be lost on restart");
    }
}

/// The Learn outline and the lessons written so far.
pub fn load_learn(key: &str) -> Option<learn::Learn> {
    read("learn", key)
}

pub fn save_learn(key: &str, learn: &learn::Learn) {
    if let Err(e) = write("learn", key, learn) {
        eprintln!("perspica: couldn't save the lessons ({e}); they will be lost on restart");
    }
}

/// The Decisions tab's topics.
pub fn load_decisions(key: &str) -> Option<decisions::Decisions> {
    read("decisions", key)
}

pub fn save_decisions(key: &str, d: &decisions::Decisions) {
    if let Err(e) = write("decisions", key, d) {
        eprintln!("perspica: couldn't save the decisions ({e}); they will be lost on restart");
    }
}

/// What's been viewed and checked in this review.
pub fn load_progress(review: &str) -> Option<serde_json::Value> {
    read("progress", review)
}

pub fn save_progress(review: &str, progress: &serde_json::Value) {
    if let Err(e) = write("progress", review, progress) {
        eprintln!("perspica: couldn't save your progress ({e})");
    }
}

/// The author's own quiz answers for this diff, every try in order.
pub fn load_quiz(key: &str) -> Vec<github::QuizAnswer> {
    read("quiz", key).unwrap_or_default()
}

/// Adds answers. A new answer to a question already answered is a retake (Start over in Learn). The same
/// answer again is the viewer sending what it has, not a new try, so it's skipped.
pub fn add_quiz(key: &str, answers: &[github::QuizAnswer]) {
    let mut all = load_quiz(key);
    let before = all.len();
    for a in answers {
        let last = all.iter().rev().find(|b| b.concept == a.concept && b.question == a.question);
        if last.is_none_or(|b| b.choice != a.choice) {
            all.push(a.clone());
        }
    }
    if all.len() != before {
        if let Err(e) = write("quiz", key, &all) {
            eprintln!("perspica: couldn't save your quiz answers ({e})");
        }
    }
}

/// What the author last chose to put in a PR comment.
pub fn load_post_settings() -> github::PostSettings {
    read("post", "settings").unwrap_or_default()
}

pub fn save_post_settings(s: &github::PostSettings) {
    let _ = write("post", "settings", s);
}

fn read<T: serde::de::DeserializeOwned>(kind: &str, key: &str) -> Option<T> {
    let text = std::fs::read_to_string(path(kind, key)?).ok()?;
    serde_json::from_str(&text).ok()
}

fn write<T: Serialize>(kind: &str, key: &str, value: &T) -> std::io::Result<()> {
    let p = path(kind, key).ok_or_else(|| std::io::Error::other("no place to save it"))?;
    let dir = p.parent().expect("saved path has a parent");
    std::fs::create_dir_all(dir)?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(value).unwrap_or_default())?;
    std::fs::rename(&tmp, &p)?;
    prune(dir, kind);
    Ok(())
}

/// Keep the newest `MAX_SAVED` files of each kind.
fn prune(dir: &std::path::Path, kind: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let prefix = format!("{kind}-");
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries.flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix) && e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if files.len() <= MAX_SAVED {
        return;
    }
    files.sort();
    for (_, p) in &files[..files.len() - MAX_SAVED] {
        let _ = std::fs::remove_file(p);
    }
}

pub fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Put a saved analysis into the result.
pub fn apply(multi: &mut MultiFileResult, s: SavedAnalysis) {
    multi.intent_groups = Some(s.groups);
    multi.summary = Some(s.summary).filter(|x| !x.trim().is_empty());
    multi.concerns = s.concerns;
    multi.llm_provider = Some(s.provider);
    multi.llm_model = Some(s.model);
    multi.llm_saved_at = Some(s.saved_at);
}
