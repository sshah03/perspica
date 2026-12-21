//! Works out what's being reviewed and analyzes it. The command line does this once, and the viewer again
//! when you refresh it.

use crate::{enrich_with_repo_references, git, github, parse_language, saved, sessions, Cli, FileEntry, MultiFileResult, SourceInfo};
use perspica_core::cross_file::FileChange;
use perspica_core::Language;
use std::path::PathBuf;

pub struct Loaded {
    pub multi: MultiFileResult,
    pub target: Option<git::Target>,
    /// Identifies this diff for saved work.
    pub key: String,
}

/// Collects and analyzes the change. With nothing to review, there are no files in the result.
pub fn load(cli: &Cli) -> Result<Loaded, String> {
    let mut source = SourceInfo { label: String::new(), pr_title: None, title: None, pr_url: None, author_context: None, sessions: Default::default(), window: None, detail: None, repo: None, repo_url: None };
    let target = if let Some(pr) = cli.pr {
        let (t, info) = git::pr_target(pr)?;
        source.label = format!("PR #{}", info.number);
        source.detail = Some(format!("PR #{}: {}\n{}\n{}", info.number, info.title, info.url, t.detail()));
        source.author_context = Some(format!("{}\n\n{}", info.title, info.body));
        source.pr_title = Some(info.title);
        source.pr_url = Some(info.url);
        Some(t)
    } else {
        let t = target(cli)?;
        if let Some(t) = &t {
            source.label = t.label();
            source.detail = Some(t.detail());
            source.author_context = git::commit_messages(t);
            source.title = git::only_commit(t);
        }
        t
    };
    let diffs = match &target {
        Some(t) => git::collect(t)?,
        None => file_pair(cli)?,
    };

    // Agent sessions describe the local user's own work only.
    if let (Some(t), false) = (&target, cli.no_sessions || target.as_ref().is_some_and(|t| !git::is_own_change(t))) {
        if let (Some(root), Some(since)) = (git::repo_root(), git::base_time(t)) {
            let changed: Vec<String> = diffs.iter().map(|d| d.new_path.clone()).collect();
            // A little slack: the commit is made just after the last prompt's work.
            let until = git::head_time(t).map(|h| h + 120);
            source.sessions = sessions::find(&root, &changed, since, until);
            source.window = Some(sessions::Window { root, changed, since, until });
            // Reading transcripts should never be silent.
            let ctx = &source.sessions;
            if !ctx.is_empty() {
                let mut agents: Vec<&str> = ctx.sessions.iter().map(|s| if s.agent == "codex" { "Codex" } else { "Claude Code" }).collect();
                agents.dedup();
                let n = ctx.sessions.len();
                eprintln!("Using your prompts from {n} {} session{} that edited these files (--no-sessions to skip).",
                    agents.join(" and "), if n == 1 { "" } else { "s" });
            }
        }
    }
    if target.is_some() {
        if let Some((name, url)) = git::repo_identity() {
            source.repo = Some(name);
            source.repo_url = url;
        }
    }

    let changes: Vec<FileChange> = diffs.iter().map(|d| {
        let hunks = git::parse_unified_diff(&d.raw_unified_diff);
        FileChange {
            old_path: d.old_path.clone(),
            new_path: d.new_path.clone(),
            old_source: d.old_content.clone(),
            new_source: d.new_content.clone(),
            language: d.language,
            display_hunks: if hunks.is_empty() && !d.binary { None } else { Some(hunks) },
            role: d.role,
        }
    }).collect();
    let analysis = perspica_core::analyze_multi(&changes).map_err(|e| format!("analysis failed: {e}"))?;
    drop(changes);

    let files: Vec<FileEntry> = diffs.into_iter().map(|d| FileEntry {
        old_path: d.old_path,
        new_path: d.new_path,
        language: format!("{:?}", d.language),
        old_source: d.old_content,
        new_source: d.new_content,
        status: d.status.to_string(),
        binary: d.binary,
    }).collect();
    let mut multi = MultiFileResult {
        version: env!("CARGO_PKG_VERSION").to_string(),
        source,
        files,
        results: analysis.file_results.into_iter().map(|(_, r)| r).collect(),
        cross_file: analysis.cross_file,
        intent_groups: None,
        summary: None,
        concerns: vec![],
        llm_provider: None,
        llm_model: None,
        llm_saved_at: None,
        llm_error: None,
        learn: None,
        decisions: None,
    };
    if let Some(t) = &target {
        enrich_with_repo_references(&mut multi, t);
    }
    let key = saved::key(&multi);
    Ok(Loaded { multi, target, key })
}

/// What the options ask to compare. None for two files, and `--pr` is looked up on GitHub instead.
fn target(cli: &Cli) -> Result<Option<git::Target>, String> {
    if let Some(base) = &cli.branch {
        return git::Target::branch(Some(base.as_str()).filter(|b| !b.is_empty())).map(Some);
    }
    if cli.staged {
        return Ok(Some(git::Target::Staged));
    }
    if let Some(spec) = &cli.git {
        return git::Target::from_spec(Some(spec)).map(Some);
    }
    if cli.old_file.is_some() || cli.new_file.is_some() || git::repo_root().is_none() {
        return Ok(None);
    }
    git::Target::branch(None).map(Some)
}

/// A pull request's own review, or the current branch's, can be posted on it.
pub fn share(cli: &Cli, target: Option<&git::Target>) -> Option<github::Share> {
    target.filter(|t| cli.pr.is_some() || matches!(t, git::Target::Branch { .. }))
        .map(|t| github::Share { pr: cli.pr, head: git::reviewed_commit(t) })
}

/// The code as it is now, to compare with the review that's open.
#[derive(Clone, Default)]
pub struct Now {
    /// Changes whenever the code might have. Cheap to work out, so the rest is only done when it's different.
    signature: String,
    /// Same as `Loaded::key` when the review is up to date.
    pub key: String,
    /// The files that differ from the review.
    pub files: Vec<String>,
}

/// Looks at the code again without analyzing it. Doesn't write git's index, which an agent may be using.
pub fn now(cli: &Cli, last: Option<Now>, open: impl FnOnce() -> Vec<(String, String)>) -> Result<Now, String> {
    let target = target(cli)?;
    let signature = match &target {
        Some(t) => git::signature(t)?,
        None => [&cli.old_file, &cli.new_file].iter().filter_map(|f| f.as_deref()).map(git::file_stamp).collect(),
    };
    if let Some(last) = last.filter(|l| l.signature == signature) {
        return Ok(last);
    }
    let diffs = match &target {
        Some(t) => git::collect_leaving_index(t)?,
        None => file_pair(cli)?,
    };
    let key = saved::key_of(diffs.iter().map(|d| [&d.old_path, &d.new_path, &d.old_content, &d.new_content]));
    let one = |parts: [&String; 4]| saved::key_of(std::iter::once(parts));
    let open: std::collections::HashMap<String, String> = open().into_iter().collect();
    let current: std::collections::HashMap<&str, String> = diffs.iter()
        .map(|d| (d.new_path.as_str(), one([&d.old_path, &d.new_path, &d.old_content, &d.new_content]))).collect();
    let mut files: Vec<String> = current.iter().filter(|(path, k)| open.get(**path) != Some(*k)).map(|(path, _)| path.to_string())
        .chain(open.keys().filter(|path| !current.contains_key(path.as_str())).cloned()).collect();
    files.sort();
    Ok(Now { signature, key, files })
}

/// Two files on disk (or one missing, for added/deleted).
fn file_pair(cli: &Cli) -> Result<Vec<git::GitFileDiff>, String> {
    let (Some(old_path), Some(new_path)) = (&cli.old_file, &cli.new_file) else {
        eprintln!("Usage: perspica <old_file> <new_file>");
        eprintln!("       perspica [--branch [<base>]] | --staged | --git [<range>] | --pr <number>");
        eprintln!("Run `perspica --help` for all options.");
        std::process::exit(1);
    };
    let read = |p: &PathBuf| std::fs::read(p).map_err(|e| format!("reading {}: {e}", p.display()));
    let (old_bytes, new_bytes) = (read(old_path)?, read(new_path)?);
    let binary = old_bytes.contains(&0) || new_bytes.contains(&0);
    let language = match &cli.language {
        Some(l) => parse_language(l),
        None => Language::from_path(&new_path.display().to_string()),
    };
    let raw = git::no_index_diff(&old_path.display().to_string(), &new_path.display().to_string()).unwrap_or_default();
    if old_bytes == new_bytes {
        return Ok(vec![]);
    }
    Ok(vec![git::GitFileDiff {
        old_path: old_path.display().to_string(),
        new_path: new_path.display().to_string(),
        old_content: if binary { String::new() } else { String::from_utf8_lossy(&old_bytes).into_owned() },
        new_content: if binary { String::new() } else { String::from_utf8_lossy(&new_bytes).into_owned() },
        language: if binary { Language::Unknown } else { language },
        raw_unified_diff: raw,
        status: 'M',
        binary,
        // Comparing two files directly means reviewing them as code, wherever they live.
        role: Some(perspica_core::roles::FileRole::Source),
    }])
}
