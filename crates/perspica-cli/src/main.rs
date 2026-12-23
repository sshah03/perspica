mod git;
mod render_tty;
mod review;
mod preview;
mod writer;
mod browser;
mod door;
mod render_json;
mod intel;
mod llm;
mod web;
mod deep;
mod sessions;
mod start;
mod saved;
mod decisions;
mod learn;
mod learn_cli;
mod github;
mod private;

use clap::Parser;
use perspica_core::cross_file::{BrokenReferenceEntry, CallSite, CrossFileManifest};
use perspica_core::manifest::{Location, Side};
use perspica_core::{DiffResult, Language};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "perspica",
    about = "Review code changes by what they do",
    version,
    after_help = "Examples:\n  perspica                      review the current branch (run inside a repo)\n  perspica old.ts new.ts\n  perspica --staged --web\n  perspica --git main...feature -s\n  perspica --pr 123 --web\n  perspica learn                the concepts behind your change, with a quiz\n  perspica --pr 123 --post      post the review on your pull request\n  perspica github init          add the perspica check to a repository"
)]
struct Cli {
    /// Old file path
    old_file: Option<PathBuf>,

    /// New file path
    new_file: Option<PathBuf>,

    /// Override language detection
    #[arg(short, long)]
    language: Option<String>,

    /// Output format: tty (default), json, web, html (the viewer saved as one file, see --out)
    #[arg(short, long, default_value = "tty")]
    format: String,

    /// Where --format html writes the page
    #[arg(long, default_value = "perspica-review.html")]
    out: PathBuf,

    /// With --format html, include what Preview's checks showed: their pictures, output and commands
    #[arg(long)]
    with_checks: bool,

    /// Shorthand for --format json
    #[arg(long)]
    json: bool,

    /// Open results in browser
    #[arg(long)]
    web: bool,

    /// Port for web viewer (the next free port is used if taken)
    #[arg(long, default_value = "7890")]
    port: u16,

    /// Don't open a browser tab (web mode)
    #[arg(long)]
    no_open: bool,

    /// Disable colored output
    #[arg(long)]
    no_color: bool,

    /// Show mechanical changes (formatting, renames, moves) in full in the terminal
    #[arg(long)]
    show_noise: bool,

    /// Print new and deleted files in full in the terminal (by default the first 40 lines)
    #[arg(long)]
    full_diff: bool,

    /// Set by `perspica learn`.
    #[arg(long, hide = true)]
    learn: bool,

    // -- Git integration --
    /// Diff staged changes
    #[arg(long)]
    staged: bool,

    /// Diff working tree against HEAD, or specify a commit range (a..b, a...b, or a ref)
    #[arg(long, num_args = 0..=1, default_missing_value = "HEAD")]
    git: Option<String>,

    /// Review a GitHub pull request by number (uses the `gh` CLI)
    #[arg(long)]
    pr: Option<u64>,

    /// Review the current branch against its merge-base with <BASE> (default: origin/HEAD,
    /// main or master). What `perspica` does with no arguments
    #[arg(long, num_args = 0..=1, default_missing_value = "", value_name = "BASE")]
    branch: Option<String>,

    // -- LLM analysis --
    /// Group changes by intent, with risk and a summary, using an LLM. Sends the change
    /// list and changed code, never whole files
    #[arg(short, long)]
    summarize: bool,

    /// Thorough analysis: the LLM may first read definitions and small files from the
    /// changed files. Slower. Implies -s
    #[arg(short, long)]
    deep: bool,

    /// LLM API key (better: set it in the environment, see docs/llm.md)
    #[arg(long)]
    api_key: Option<String>,

    /// With --api-key: anthropic (default) or openai. `ollama` needs no key and uses a local model
    #[arg(long)]
    provider: Option<String>,

    /// Model to use instead of the provider's default
    #[arg(long)]
    model: Option<String>,

    /// Don't read the Claude Code or Codex sessions behind your change (your prompts are
    /// shown, and sent with -s and Find decisions). Never read for other people's changes
    #[arg(long)]
    no_sessions: bool,

    /// Run the LLM analysis again even if a saved one matches this diff. With `learn`, look for the concepts again
    #[arg(long)]
    fresh: bool,

    /// Send all of the changed code to the LLM, however large. By default perspica sends up to
    /// 100,000 characters (16,000 for local models)
    #[arg(long)]
    full_context: bool,

    // -- Posting on your pull request --
    /// Post the review as one comment on your pull request, after a preview (uses the `gh` CLI). Posting
    /// again updates it. Nothing from your agent sessions goes in
    #[arg(long)]
    post: bool,

    /// With --post: don't ask before posting
    #[arg(long)]
    yes: bool,

    /// With --post: include Analyze's concerns (=false to leave them out). Remembered for next time
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    concerns: Option<bool>,

    /// With --post: include the lessons and their quiz. Remembered
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    lessons: Option<bool>,

    /// With --post: include your quiz score, once you've answered every question in Learn. Remembered
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    quiz_score: Option<bool>,

    /// With --post: suggest reviewers take the quiz. It's optional for them. Remembered
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    ask_quiz: Option<bool>,

    /// With --post: have the perspica check wait until a reviewer passes the quiz. Make the check
    /// required to keep the PR from merging until then. Needs the check in the repo (`perspica github
    /// init`). Remembered
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    require_quiz: Option<bool>,
}

/// Multi-file analysis output.
#[derive(Debug, Serialize, Deserialize)]
pub struct MultiFileResult {
    pub version: String,
    pub source: SourceInfo,
    pub files: Vec<FileEntry>,
    pub results: Vec<DiffResult>,
    pub cross_file: CrossFileManifest,
    pub intent_groups: Option<Vec<intel::IntentGroup>>,
    pub summary: Option<String>,
    #[serde(default)]
    pub concerns: Vec<String>,
    /// Name of the LLM provider used, if any.
    #[serde(default)]
    pub llm_provider: Option<String>,
    /// Model the intent groups came from.
    #[serde(default)]
    pub llm_model: Option<String>,
    /// When the intent groups were loaded from a saved analysis: when it was made (unix seconds).
    #[serde(default)]
    pub llm_saved_at: Option<u64>,
    /// Why the LLM analysis did not run or failed.
    #[serde(default)]
    pub llm_error: Option<String>,
    /// The Learn outline and the lessons written so far (the viewer's Learn tab).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learn: Option<learn::Learn>,
    /// How the change was decided, from the agent sessions behind it (the viewer's Decisions tab).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decisions: Option<decisions::Decisions>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceInfo {
    /// e.g. "main..feature", "staged changes", "PR #12"
    pub label: String,
    /// The label in full (commit ids, refs, PR URL), for a tooltip.
    #[serde(default)]
    pub detail: Option<String>,
    /// Which repository this is: `owner/name` (or the folder name), and its web URL.
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub repo_url: Option<String>,
    #[serde(default)]
    pub pr_title: Option<String>,
    /// The commit's subject, when the change is one commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub pr_url: Option<String>,
    /// PR description or commit messages, used as author context for the LLM.
    #[serde(default, skip_serializing)]
    pub author_context: Option<String>,
    /// Coding-agent sessions that made the change, and the user's prompts in them.
    #[serde(default)]
    pub sessions: sessions::SessionContext,
    /// Where to read those sessions again in full, for Decisions. Only for the local user's own changes.
    #[serde(skip)]
    pub window: Option<sessions::Window>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub old_path: String,
    pub new_path: String,
    pub language: String,
    pub old_source: String,
    pub new_source: String,
    /// A, M, D, R, C, T
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub binary: bool,
}

impl MultiFileResult {
    pub fn file_sources(&self) -> Vec<(String, String, String)> {
        self.files.iter().map(|f| (f.new_path.clone(), f.old_source.clone(), f.new_source.clone())).collect()
    }
}

/// A page is made to be shared, so it leaves out everything from your own agent sessions: your prompts,
/// Decisions, which groups you asked for, and any sentence the model wrote that quotes or mentions them.
/// Returns how many sentences were left out.
fn for_sharing(multi: &mut MultiFileResult) -> usize {
    let private = private::Private::of(multi);
    private.result(multi);
    multi.source.sessions = Default::default();
    multi.decisions = None;
    if let Some(groups) = multi.intent_groups.as_mut() {
        intel::without_session_links(groups);
    }
    private.dropped()
}

/// The results of the checks for this exact code, for a page that's going to be shared.
fn saved_checks(multi: &MultiFileResult, key: &str) -> Result<serde_json::Value, String> {
    let none = "There are no results of checks to include. Open the viewer with --web and run them under Preview first.";
    let (mut results, earlier) = saved::load_preview(key, &saved::review_key(multi)).ok_or(none)?;
    if earlier { return Err("The results of the checks are from before your latest changes. Run them again under Preview first.".into()); }
    private::Private::of(multi).checks(&mut results);
    let root = git::repo_root().ok_or("The checks need a Git repository.")?;
    // The scripts may have changed since, and then they aren't what ran.
    let scripts = match preview::plan(&root) {
        Ok(Some((plan, id))) if id == results.plan => preview::scripts(&root, &plan),
        _ => vec![],
    };
    Ok(serde_json::json!({ "plan_id": &results.plan, "results": results, "scripts": scripts }))
}

fn parse_language(lang_str: &str) -> Language {
    match lang_str.to_lowercase().as_str() {
        "typescript" | "ts" | "javascript" | "js" => Language::TypeScript,
        "tsx" | "jsx" => Language::Tsx,
        "python" | "py" => Language::Python,
        "rust" | "rs" => Language::Rust,
        "go" => Language::Go,
        "java" => Language::Java,
        "c" => Language::C,
        "scala" => Language::Scala,
        "csharp" | "c#" | "cs" => Language::CSharp,
        "kotlin" | "kt" => Language::Kotlin,
        "php" => Language::Php,
        "ruby" | "rb" => Language::Ruby,
        _ => Language::Unknown,
    }
}

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("perspica: {msg}");
    std::process::exit(1);
}

fn main() {
    // Exit quietly when the reader goes away (`perspica | head`) instead of panicking.
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("github") {
        github::cli(&args[2..]);
        return;
    }
    // `perspica learn [options]` takes the same options as a review.
    let cli = if args.get(1).map(String::as_str) == Some("learn") {
        let mut a = args.clone();
        a[1] = "--learn".into();
        Cli::parse_from(a)
    } else {
        Cli::parse()
    };
    let format = if cli.json { "json" } else if cli.web { "web" } else { cli.format.as_str() }.to_string();

    if !(cli.old_file.is_some() || cli.new_file.is_some()) {
        // git reports root-relative paths; run everything from the root.
        if let Some(root) = git::repo_root() {
            let _ = std::env::set_current_dir(root);
        }
    }
    let review::Loaded { mut multi, target, key } = review::load(&cli).unwrap_or_else(|e| fail(e));
    if multi.files.is_empty() {
        let label = &multi.source.label;
        eprintln!("No changes found{}.", if label.is_empty() { String::new() } else { format!(" ({label})") });
        std::process::exit(0);
    }

    // Optional LLM analysis
    let rt = tokio::runtime::Runtime::new().unwrap_or_else(|e| fail(e));
    let wants_llm = cli.summarize || cli.deep;
    let detect = llm::Detect { api_key: cli.api_key.clone(), provider: cli.provider.clone(), model: cli.model.clone() };
    let provider = if wants_llm || format == "web" || cli.learn {
        rt.block_on(detect.run())
    } else {
        None
    };
    multi.llm_provider = provider.as_ref().map(|p| p.name().to_string());

    // A saved analysis of this exact diff: shown in the viewer, and reused by -s
    // when it came from the same model and depth (unless --fresh).
    let mut reused = false;
    if let Some(s) = saved::load(&key, &multi).filter(|_| !cli.fresh) {
        let matches = cli.model.as_deref().is_none_or(|m| m == s.model) && (!cli.deep || s.depth == "thorough");
        if wants_llm && matches {
            eprintln!("Using the saved analysis of this diff by {} from {}; --fresh to run it again.", s.model, ago(s.saved_at));
            saved::apply(&mut multi, s);
            reused = true;
        } else if !wants_llm && (format == "web" || format == "html" || cli.post) {
            saved::apply(&mut multi, s);
        }
    }
    let wants_llm = wants_llm && !reused;
    if (format == "web" || format == "html" || cli.post) && !cli.fresh {
        multi.learn = saved::load_learn(&key);
        multi.decisions = saved::load_decisions(&key);
    }

    if wants_llm {
        match &provider {
            Some(p) => rt.block_on(run_llm(&mut multi, &**p, cli.deep, cli.full_context)),
            // The viewer explains the setup when Analyze is clicked.
            None if format == "web" => {}
            None => eprintln!("{}\nShowing the analysis without it.\n", rt.block_on(llm::setup()).hint()),
        }
    }

    // Render
    if wants_llm && multi.llm_error.is_none() {
        if let (Some(_), Some(p)) = (&multi.intent_groups, &provider) {
            saved::save(&key, &saved::SavedAnalysis::of(&multi, p.name(), p.model(), cli.deep));
        }
    }

    if cli.learn {
        let Some(p) = provider else {
            fail(format!("Learn needs a model.\n{}", rt.block_on(llm::setup()).hint()));
        };
        let opts = learn_cli::Options { full: cli.full_context, fresh: cli.fresh, color: !cli.no_color };
        learn_cli::run(&mut multi, p, cli.model.as_deref(), &key, opts, &rt);
        return;
    }

    if cli.post {
        let Some(share) = review::share(&cli, target.as_ref()) else { fail("--post shares the review of a pull request. Run it on your PR's branch, or with --pr N.") };
        let mut settings = saved::load_post_settings();
        for (flag, value) in [(cli.concerns, &mut settings.concerns), (cli.lessons, &mut settings.lessons), (cli.quiz_score, &mut settings.quiz_score), (cli.ask_quiz, &mut settings.ask_quiz), (cli.require_quiz, &mut settings.require_quiz)] {
            if let Some(v) = flag { *value = v; }
        }
        if let Err(e) = github::post_cli(&multi, &share, settings, &key, cli.yes) {
            fail(e);
        }
        return;
    }

    match format.as_str() {
        "json" => render_json::render_multi(&multi),
        "html" => {
            let checks = cli.with_checks.then(|| saved_checks(&multi, &key).unwrap_or_else(|e| fail(e)));
            let left_out = for_sharing(&mut multi);
            if left_out > 0 {
                eprintln!("Left out {left_out} {} that quoted or mentioned your agent sessions.", if left_out == 1 { "sentence" } else { "sentences" });
            }
            if let Err(e) = std::fs::write(&cli.out, web::export_html(&multi, checks.as_ref())) {
                fail(format!("could not write {}: {e}", cli.out.display()));
            }
            eprintln!("Wrote {}", cli.out.display());
        }
        "web" => rt.block_on(web::serve(cli, review::Loaded { multi, target, key }, provider, detect)),
        _ => render_tty::render_multi(&multi, !cli.no_color, cli.show_noise, cli.full_diff),
    }
}

/// Search the whole repository (not just changed files) for references to
/// names that vanished and for calls to functions whose signature changed.
fn enrich_with_repo_references(multi: &mut MultiFileResult, target: &git::Target) {
    // Plenty of lines to scan (the per-symbol cap below limits what is reported).
    const MAX_HITS: usize = 3000;
    const MAX_PER_SYMBOL: usize = 10;
    let in_diff: std::collections::HashSet<&str> = multi.files.iter().map(|f| f.new_path.as_str()).collect();
    // A name an import brought in only exists in its own file, which the core already checked.
    let vanished: Vec<perspica_core::cross_file::Vanished> = multi.cross_file.vanished.iter()
        .filter(|v| !v.import_name)
        .map(|v| (v.name.clone(), v.renamed_to.clone(), v.origin.clone(), v.owner.clone()))
        .collect();
    // Exported functions, and private ones in languages where they reach the rest of a package.
    // Local functions are only called from the function they're in, and that's already checked.
    let reaches_out = |s: &perspica_core::cross_file::SignatureImpactEntry| !s.local && (s.exported
        || s.definition.file.as_deref().is_some_and(|f| f.ends_with(".go") || f.ends_with(".rs") || f.ends_with(".py") || f.ends_with(".c")));
    let sig_names: Vec<String> = multi.cross_file.signature_impacts.iter()
        .filter(|s| reaches_out(s))
        .map(|s| perspica_core::cross_file::call_name(&s.name).to_string())
        .filter(|n| n.len() >= 3)
        .collect();
    // Skip multi-line names like a destructuring pattern `{ a, b }`. They can never match a single
    // line, and git grep splits them into patterns like `{` that match almost every line.
    let mut names: Vec<&str> = vanished.iter().map(|v| v.0.as_str()).chain(sig_names.iter().map(String::as_str))
        .filter(|n| !n.contains('\n'))
        .collect();
    names.sort_unstable();
    names.dedup();
    if names.is_empty() {
        return;
    }
    let hits = git::grep_words(target, &names, MAX_HITS);
    // A vanished name that some other code still defines (another type's method
    // of the same name, say) can't be told apart from it by name: drop it.
    let ambiguous: std::collections::HashSet<&str> = hits.iter()
        .filter(|(name, path, _, text)| !in_diff.contains(path.as_str()) && vanished.iter().any(|v| &v.0 == name)
            && Language::from_path(path) != Language::Unknown && (perspica_core::cross_file::looks_like_definition(text, name)
                || (perspica_core::cross_file::overloads(path) && perspica_core::cross_file::defines_function(text, name, path))))
        .map(|(name, ..)| name.as_str())
        .collect();
    // In the method's own file, `this.name` or `self.name` still means the removed method,
    // even if something else in the repo has the same name.
    let origin_of: std::collections::HashMap<&str, &str> = vanished.iter().map(|v| (v.0.as_str(), v.2.as_str())).collect();
    let own_member = |b: &perspica_core::cross_file::BrokenReferenceEntry| {
        origin_of.get(b.symbol_name.as_str()) == Some(&b.reference_file.as_str())
            && ["this.", "self."].iter().any(|q| {
                let pat = format!("{q}{}", b.symbol_name);
                b.line_text.match_indices(&pat).any(|(i, _)| !b.line_text[i + pat.len()..].starts_with(|c: char| c.is_alphanumeric() || c == '_'))
            })
    };
    multi.cross_file.broken_references.retain(|b| !ambiguous.contains(b.symbol_name.as_str()) || own_member(b));
    multi.cross_file.vanished.retain(|v| !ambiguous.contains(v.name.as_str()));
    let file_private: std::collections::HashSet<String> = multi.cross_file.vanished.iter()
        .filter(|v| v.file_private).map(|v| v.name.clone()).collect();
    let mut next_id = max_id(multi) + 1;
    let mut per_symbol: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    // Read the files the checks below may need in one go. A git process per file adds up.
    let mut wanted: Vec<&str> = hits.iter()
        .map(|(_, path, ..)| path.as_str())
        .filter(|p| !in_diff.contains(p) && Language::from_path(p) != Language::Unknown)
        .collect();
    wanted.sort_unstable();
    wanted.dedup();
    let mut sources = git::read_new_many(target, &wanted);
    for (name, path, line, text) in &hits {
        if in_diff.contains(path.as_str()) || ambiguous.contains(name.as_str()) {
            continue; // already scanned precisely by the core, or not a stale name after all
        }
        // Mentions in docs, config or other non-code files aren't references, and vendored or
        // generated code (`.yarn/releases/…cjs`, `vendor/`, `dist/`) isn't the project's to update.
        if Language::from_path(path) == Language::Unknown || perspica_core::roles::is_docs_path(path)
            || perspica_core::roles::is_vendored_path(path) || perspica_core::roles::is_generated_path(path) {
            continue;
        }
        // The cap counts what's reported, not what's looked at (imports and other types' names don't use it up).
        if per_symbol.get(name.as_str()).copied().unwrap_or(0) >= MAX_PER_SYMBOL {
            continue;
        }
        // Something private to its own file isn't used anywhere else.
        if let Some((_, renamed_to, origin, owner)) = vanished.iter().find(|v| &v.0 == name).filter(|_| !file_private.contains(name)) {
            // Same rule as the core: a method's name only counts on its own type.
            if perspica_core::cross_file::scan_references_in(text, name, owner.as_deref(), origin, path).is_empty() {
                continue;
            }
            // A file that declares the name itself (a variable, parameter, field) is using its own.
            let source = sources.entry(path.clone()).or_insert_with(|| git::read_new(target, path));
            if source.as_deref().is_some_and(|src| ((perspica_core::cross_file::declares_name(src, name) || perspica_core::cross_file::imports_name_from_elsewhere(src, path, name, origin)
                    || (perspica_core::cross_file::overloads(path) && perspica_core::cross_file::defines_function(src, name, path)))
                    && !perspica_core::cross_file::qualified_mention(text, name))
                || (path.ends_with(".go") && perspica_core::cross_file::go_package_named(src, name) && perspica_core::cross_file::go_package_mention(text, name))) {
                continue;
            }
            multi.cross_file.broken_references.push(BrokenReferenceEntry {
                id: next_id,
                symbol_name: name.clone(),
                renamed_from: renamed_to.clone(),
                reference_file: path.clone(),
                reference_location: Location { file: Some(path.clone()), line_start: *line, line_end: *line, side: Side::New },
                reason: perspica_core::cross_file::broken_reason(name, renamed_to.as_deref(), origin),
                line_text: text.clone(),
                in_diff: false,
            });
            next_id += 1;
            *per_symbol.entry(name.as_str()).or_default() += 1;
        }
        for impact in multi.cross_file.signature_impacts.iter_mut() {
            let def = impact.definition.file.clone().unwrap_or_default();
            if !impact.exported && !perspica_core::cross_file::private_reaches(&def, path) && !includes_c_file(target, path, &def, 2) {
                continue;
            }
            let callee = perspica_core::cross_file::call_name(&impact.name);
            let callee_sig = if callee != perspica_core::parser::bare_name(&impact.name) { callee.to_string() } else { impact.name.clone() };
            let accept = |q: Option<&str>| perspica_core::cross_file::call_qualifier_ok_from(q, &def, &callee_sig, path);
            if callee != name { continue; }
            // A file that imports this name from another module calls a different function. In C# and
            // Kotlin, so does one with its own method of that name.
            if perspica_core::cross_file::unqualified_call(text, name) {
                let source = sources.entry(path.clone()).or_insert_with(|| git::read_new(target, path));
                if source.as_deref().is_some_and(|src| perspica_core::cross_file::imports_it_elsewhere(src, path, &def, name)
                    || (perspica_core::cross_file::overloads(path) && perspica_core::cross_file::defines_function(src, name, path))) { continue; }
            }
            let masked = perspica_core::cross_file::code_only_in(text, path);
            let Some((_, _, open)) = perspica_core::cross_file::scan_calls_at(text, &masked, name, &accept, path).into_iter().next() else { continue };
            let args = perspica_core::cross_file::call_arguments(&masked[open..], path);
            if let (Some((old, _)), Some(a)) = (&impact.params, &args) {
                if perspica_core::cross_file::other_overload(old, a, &def) { continue; }
            }
            // A call on one line that still fits the new signature has nothing to update.
            let fits = match (&impact.params, &args) {
                (Some((old, new)), Some(args)) => perspica_core::cross_file::still_fits(old, new, args, perspica_core::cross_file::named_args(&def), &def),
                _ => false,
            };
            impact.call_sites.push(CallSite { file: path.clone(), line: *line, text: text.clone(), updated: fits, in_diff: false });
            *per_symbol.entry(name.as_str()).or_default() += 1;
        }
    }
}

/// Whether the C file at `path` compiles in `def` (a `.c` file), directly or through a header of
/// the repo (`#include "common.h"` → `#include "../cJSON.c"`): then it sees `def`'s static functions.
fn includes_c_file(target: &git::Target, path: &str, def: &str, depth: usize) -> bool {
    if !def.ends_with(".c") { return false; }
    let Some(source) = git::read_new(target, path) else { return false };
    if perspica_core::cross_file::includes_file(&source, def) { return true; }
    if depth == 0 { return false; }
    let dir = path.rsplit_once('/').map_or("", |(d, _)| d);
    source.lines().filter_map(|l| l.trim_start().strip_prefix("#include")).filter_map(|r| r.trim().strip_prefix('"')?.split('"').next())
        .filter(|h| h.ends_with(".h"))
        .any(|h| {
            let mut parts: Vec<&str> = if dir.is_empty() { vec![] } else { dir.split('/').collect() };
            for seg in h.split('/') { match seg { ".." => { parts.pop(); } "." => {} s => parts.push(s) } }
            includes_c_file(target, &parts.join("/"), def, depth - 1)
        })
}

/// "3 minutes ago", "2 days ago".
fn ago(unix: u64) -> String {
    let secs = saved::now().saturating_sub(unix);
    let (n, unit) = match secs {
        0..=89 => return "just now".into(),
        90..=5399 => (secs / 60, "minute"),
        5400..=129_599 => (secs / 3600, "hour"),
        _ => (secs / 86_400, "day"),
    };
    format!("{n} {unit}{} ago", if n == 1 { "" } else { "s" })
}

fn max_id(multi: &MultiFileResult) -> u32 {
    let cf = &multi.cross_file;
    multi.results.iter().flat_map(|r| r.manifest.ids())
        .chain(cf.moves.iter().map(|m| m.id))
        .chain(cf.broken_references.iter().map(|b| b.id))
        .chain(cf.signature_impacts.iter().map(|s| s.id))
        .max()
        .unwrap_or(0)
}

async fn run_llm(multi: &mut MultiFileResult, provider: &dyn llm::LlmProvider, deep: bool, full: bool) {
    use std::io::IsTerminal;
    let label = format!("Analyzing with {}{}", provider.name(), if deep { " (thorough)" } else { "" });
    let tty = std::io::stderr().is_terminal();
    eprint!("{label}…{}", if tty { " [0s]" } else { "\n" });
    let start = std::time::Instant::now();
    let timer_label = label.clone();
    let timer = tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            if tty {
                eprint!("\r{timer_label}… [{}s]", start.elapsed().as_secs());
            }
        }
    });

    let sources = multi.file_sources();
    let budget = provider.context_budget();
    let chars = intel::context_chars(&multi.results, &sources);
    if !full && chars > budget {
        eprintln!("\rThis change has {chars} characters of changed code. perspica sends the first {budget}; add --full-context to send all of it.");
    }
    let input = intel::IntelInput {
        results: &multi.results,
        sources: &sources,
        cross_file: &multi.cross_file,
        author_context: multi.source.author_context.as_deref(),
        requirements: &multi.source.sessions.requirements,
        budget: (!full).then_some(budget),
    };
    let result = if deep {
        match deep::deep_analyze(&input, provider).await {
            Ok(d) => {
                eprint!("\r{label}: {} tool calls, {} iterations", d.tool_calls_made, d.iterations);
                Ok(intel::IntelResult { groups: d.groups, summary: d.summary, concerns: d.concerns })
            }
            Err(e) => {
                eprintln!("\rDeep analysis failed: {e}. Falling back to standard.");
                intel::run_analysis(&input, provider).await
            }
        }
    } else {
        intel::run_analysis(&input, provider).await
    };
    timer.abort();
    let secs = start.elapsed().as_secs();
    match result {
        Ok(r) => {
            eprintln!("\r{label} [{secs}s] ✓        ");
            multi.intent_groups = Some(r.groups);
            multi.summary = Some(r.summary).filter(|s| !s.trim().is_empty());
            multi.concerns = r.concerns;
            multi.llm_model = Some(provider.model().to_string());
            multi.llm_saved_at = None;
        }
        Err(e) => {
            eprintln!("\r{label} [{secs}s] ✗        ");
            eprintln!("Analysis failed: {e}");
            eprintln!("Showing the results without it.");
            multi.llm_error = Some(e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_pages_carry_nothing_from_your_sessions() {
        let prompt = "only have the one that's clicked showing";
        let mut multi = MultiFileResult {
            version: "0".into(),
            source: SourceInfo {
                label: "x".into(), detail: None, repo: None, repo_url: None, pr_title: None, title: None, pr_url: None, author_context: None, window: None,
                sessions: sessions::SessionContext {
                    sessions: vec![],
                    requirements: vec![sessions::Requirement { id: "R1".into(), session: "s".into(), timestamp: "t".into(), text: prompt.into() }],
                },
            },
            files: vec![],
            results: vec![],
            cross_file: Default::default(),
            intent_groups: Some(vec![serde_json::from_value(serde_json::json!({
                "label": "Decisions tab", "entry_ids": [1], "origin": "requested", "requirement": {"id": "R1", "quote": prompt}})).unwrap()]),
            summary: Some("Adds tabs. Only have the one that's clicked showing, as asked.".into()),
            concerns: vec![],
            llm_provider: None,
            llm_model: None,
            llm_saved_at: None,
            llm_error: None,
            learn: None,
            decisions: Some(Default::default()),
        };
        assert_eq!(for_sharing(&mut multi), 1, "the sentence quoting the prompt");
        assert_eq!(multi.summary.as_deref(), Some("Adds tabs."));
        let page = web::export_html(&multi, None);
        assert!(!page.contains("clicked showing"), "no prompt text anywhere on the page");
        let tag = r#"<script id="perspica-data" type="application/json">"#;
        let start = page.find(tag).unwrap() + tag.len();
        let data: serde_json::Value = serde_json::from_str(&page[start..start + page[start..].find("</script>").unwrap()]).unwrap();
        let group = &data["intent_groups"][0];
        assert_eq!(group["label"], "Decisions tab", "the analysis itself stays");
        assert!(group.get("origin").is_none() && group.get("requirement").is_none() && data.get("decisions").is_none());
        assert_eq!(data["source"]["sessions"]["requirements"], serde_json::json!([]));
    }
}
