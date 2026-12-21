//! A review on its GitHub pull request, and the Action that turns it into a check.
//!
//! The author posts one comment from their own machine, with `perspica --pr N --post` or Post in the
//! viewer. It's short, with the details folded away, and it ends with the data the Action reads: the
//! changes and what each is for, the concerns, the lessons and the quiz. Nothing from the author's agent sessions goes in.
//!
//! The Action (`perspica github action`) never runs code from the pull request. It reads the comments
//! through the API, grades quiz answers that reviewers reply with, and keeps one check up to date. A pull
//! request with no comment still gets perspica's structural review, which needs no model.

use crate::{learn, MultiFileResult};
use serde::{Deserialize, Serialize};
use std::process::Command;

/// Marks perspica's comment, so posting again updates it.
const MARK: &str = "<!-- perspica:comment -->";
const DATA: &str = "<!-- perspica:data ";
const GRADED: &str = "<!-- perspica:graded ";
/// The commit status that gates merging. Branch protection can require it. It's a status, not a check run:
/// GitHub shows a PR only the newest run of each workflow, so a check run made by an earlier run drops out
/// of the merge box, and a required one then counts as missing.
pub const CHECK: &str = "perspica";
/// The check run with the summary and the line notes. Informational; the status links to it.
const REVIEW_CHECK: &str = "perspica review";
/// Who the Action's own comments come from. Nobody else can post as it.
const BOT: &str = "github-actions[bot]";
/// GitHub allows 65,536 characters in a comment.
const MAX_COMMENT: usize = 60_000;
const MAX_ANNOTATIONS: usize = 50;
/// Changed lines above which GitHub folds a file's diff until it's loaded, so a link can't reach its lines.
const LARGE_DIFF: usize = 400;
const HOME: &str = "https://github.com/sshah03/perspica";

// --- What the author chooses to post ---

/// What goes in the comment. Saved, so the next post starts from the same choices.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct PostSettings {
    /// Analyze's concerns, folded.
    pub concerns: bool,
    /// The lessons and their quiz.
    pub lessons: bool,
    /// The author's own quiz score, once they've answered every question.
    pub quiz_score: bool,
    /// Ask reviewers to take the quiz. Without `require_quiz` it's a suggestion.
    pub ask_quiz: bool,
    /// Keep the check waiting until a reviewer passes. Needs the Action, which grades the quiz.
    pub require_quiz: bool,
}

impl Default for PostSettings {
    fn default() -> Self {
        PostSettings { concerns: true, lessons: true, quiz_score: true, ask_quiz: false, require_quiz: false }
    }
}

/// One of the author's quiz answers in the viewer. Only the first answer to a question counts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct QuizAnswer {
    /// The concept's id and title, as the viewer keys it.
    pub concept: String,
    pub question: String,
    pub choice: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
pub struct Score {
    /// Right on the first try.
    pub right: usize,
    pub answered: usize,
    pub total: usize,
    /// Right on the latest try, after any retakes.
    #[serde(default)]
    pub latest: usize,
    /// How many times the most retaken question was answered.
    #[serde(default)]
    pub tries: usize,
}

impl Score {
    pub fn complete(&self) -> bool {
        self.total > 0 && self.answered == self.total
    }

    /// Every question right on the latest try.
    pub fn passed(&self) -> bool {
        self.complete() && self.latest == self.total
    }
}

/// The author's score on the lessons written so far: first tries, and the latest tries after retakes.
/// `answers` holds every answer in order; a retake (Start over in Learn) answers a question again.
pub fn author_score(learn: Option<&learn::Learn>, answers: &[QuizAnswer]) -> Score {
    let mut s = Score::default();
    for c in learn.into_iter().flat_map(|l| &l.concepts) {
        let key = format!("{}|{}", c.id, c.title);
        for q in c.lesson.iter().flat_map(|l| &l.quiz) {
            s.total += 1;
            let tries: Vec<usize> = answers.iter().filter(|a| a.concept == key && a.question == q.question).map(|a| a.choice).collect();
            if let (Some(first), Some(last)) = (tries.first(), tries.last()) {
                s.answered += 1;
                s.right += usize::from(*first == q.answer);
                s.latest += usize::from(*last == q.answer);
                s.tries = s.tries.max(tries.len());
            }
        }
    }
    s
}

// --- The data in the comment ---

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Stamp {
    pub v: u32,
    /// The commit this describes.
    pub sha: String,
    pub version: String,
    /// The pull request's Files changed page. Links point into it.
    pub files_url: String,
    pub files: usize,
    pub changed_lines: usize,
    pub mechanical_lines: usize,
    pub test_lines: usize,
    /// The entry point to read first, and how many changed functions it leads to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<(Span, usize)>,
    /// Files whose changes are all mechanical (formatting, renames, moves) or generated.
    pub skim: Vec<String>,
    /// Files with diffs too big for GitHub to show by default. Links to their lines open the file instead.
    pub large: Vec<String>,
    pub summary: Option<String>,
    /// What the change does, from Analyze, in reading order.
    pub groups: Vec<StampGroup>,
    /// Without Analyze: changed signatures, renames and removals.
    pub interface: Vec<Item>,
    pub concerns: Vec<String>,
    /// Code names the concerns mention, and where those changes are.
    pub names: Vec<(String, Span)>,
    pub lessons: Vec<StampLesson>,
    pub quiz: Vec<learn::Question>,
    pub ask_quiz: bool,
    /// The check waits until a reviewer passes.
    pub require_quiz: bool,
    /// Right first try, out of how many.
    pub author_score: Option<(usize, usize)>,
    /// Right on the latest try, and how many tries that took, when the author retook the quiz.
    pub author_latest: Option<(usize, usize)>,
    /// Learn found nothing in this change worth a lesson, so there's no quiz to take.
    pub learn_nothing: bool,
    /// Places the change may have broken: references to removed names, calls not updated.
    pub annotations: Vec<Annotation>,
    /// Sentences left out because they quoted or mentioned the author's agent sessions. Not in the comment.
    #[serde(skip)]
    pub left_out: usize,
}

/// Lines of one file in the diff.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct Span {
    /// The changed function, type or import, when the lines are one.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    pub path: String,
    pub start: usize,
    pub end: usize,
    /// Lines of the old file: removed code.
    pub old: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct StampGroup {
    pub label: String,
    pub risk: Option<String>,
    pub note: Option<String>,
    /// Its changes, by name, where they are.
    pub spans: Vec<Span>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Item {
    pub title: String,
    pub span: Option<Span>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct StampLesson {
    pub title: String,
    pub tldr: String,
    pub in_this_change: String,
    /// Documentation the lesson links to, checked to load.
    pub sources: Vec<learn::Source>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct Annotation {
    pub path: String,
    pub line: usize,
    pub title: String,
    pub message: String,
    /// The line is in a file the pull request changes.
    pub in_diff: bool,
}

/// Each change's lines, by entry id. Paths are the new ones: GitHub names a file's diff by its new path.
fn spans_by_entry(multi: &MultiFileResult) -> std::collections::HashMap<u32, Vec<Span>> {
    let mut out: std::collections::HashMap<u32, Vec<Span>> = Default::default();
    for (f, r) in multi.files.iter().zip(&multi.results) {
        for (id, loc) in r.manifest.locations() {
            if loc.line_start == 0 { continue; }
            let old = matches!(loc.side, perspica_core::manifest::Side::Old);
            out.entry(id).or_default().push(Span { name: String::new(), path: f.new_path.clone(), start: loc.line_start, end: loc.line_end.max(loc.line_start), old });
        }
    }
    out
}

/// Each change's name: the function or type it's about. Imports are left out; they say little on their own.
fn entry_names(multi: &MultiFileResult) -> Vec<(u32, String)> {
    let mut out = vec![];
    for r in &multi.results {
        let m = &r.manifest;
        out.extend(m.logic_changes.iter().map(|e| (e.id, e.name.clone())));
        out.extend(m.signature_changes.iter().map(|e| (e.id, e.name.clone())));
        out.extend(m.renames.iter().map(|e| (e.id, e.new_name.clone())));
        out.extend(m.dead_code.iter().map(|e| (e.id, e.name.clone())));
        out.extend(m.extracted_functions.iter().map(|e| (e.id, e.original_name.clone())));
        out.extend(m.moved_code.iter().map(|e| (e.id, e.name.clone())));
    }
    out
}

/// Nearby lines of the same file become one span.
fn merge(mut spans: Vec<Span>) -> Vec<Span> {
    spans.sort_by(|a, b| (&a.path, a.old, a.start).cmp(&(&b.path, b.old, b.start)));
    let mut out: Vec<Span> = vec![];
    for s in spans {
        match out.last_mut() {
            Some(l) if l.path == s.path && l.old == s.old && s.start <= l.end + 8 => l.end = l.end.max(s.end),
            _ => out.push(s),
        }
    }
    out
}

/// What a comment says about `multi`. Only the analysis goes in: never the author's prompts, Decisions,
/// or which groups they asked for.
pub fn stamp(multi: &MultiFileResult, settings: &PostSettings, score: Score, sha: &str, files_url: &str) -> Stamp {
    let spans = spans_by_entry(multi);
    let names: std::collections::HashMap<u32, String> = entry_names(multi).into_iter().collect();
    // A group's changes by name, in the group's order, each at its first lines.
    let named = |ids: &[u32]| {
        let mut out: Vec<Span> = vec![];
        for id in ids {
            let (Some(name), Some(first)) = (names.get(id), spans.get(id).and_then(|s| merge(s.clone()).into_iter().next())) else { continue };
            let name = name.lines().next().unwrap_or_default().trim().to_string();
            if name.is_empty() || out.iter().any(|o| o.name == name && o.path == first.path) { continue; }
            out.push(Span { name, ..first });
        }
        // The biggest changes first: they're the ones to read.
        out.sort_by_key(|s| std::cmp::Reverse(s.end - s.start));
        out
    };
    let groups = multi.intent_groups.iter().flatten().filter(|g| !g.mechanical)
        .map(|g| StampGroup { label: g.label.clone(), risk: g.risk.clone(), note: g.review_note.clone(), spans: named(&g.entry_ids) })
        .collect();
    // Without Analyze, the changes other code depends on.
    let mut interface: Vec<Item> = vec![];
    if multi.intent_groups.as_ref().is_none_or(|g| g.iter().all(|g| g.mechanical)) {
        let at = |id: u32| spans.get(&id).and_then(|s| merge(s.clone()).into_iter().next());
        for (f, r) in multi.files.iter().zip(&multi.results) {
            if matches!(r.review.role, perspica_core::roles::FileRole::Test) || r.review.generated { continue; }
            let m = &r.manifest;
            interface.extend(m.signature_changes.iter().map(|e| Item { title: format!("`{}`: {}", e.name, e.description), span: at(e.id) }));
            interface.extend(m.renames.iter().map(|e| Item { title: format!("`{}` renamed to `{}`", e.old_name, e.new_name), span: at(e.id) }));
            interface.extend(m.dead_code.iter().map(|e| Item { title: format!("`{}` removed from `{}`", e.name, f.new_path), span: at(e.id) }));
        }
        interface.truncate(25);
    }
    let concerns: Vec<String> = if settings.concerns { multi.concerns.clone() } else { vec![] };
    // Names in backticks the concerns mention, with the change they name.
    let mut names: Vec<(String, Span)> = vec![];
    if !concerns.is_empty() {
        let mut by_name: std::collections::HashMap<String, u32> = Default::default();
        for (id, name) in entry_names(multi) {
            let last = name.rsplit(['.', ':']).next().unwrap_or(&name).to_string();
            by_name.entry(last).or_insert(id);
            by_name.entry(name).or_insert(id);
        }
        for c in &concerns {
            for code in c.split('`').skip(1).step_by(2) {
                let key = code.trim_end_matches("()").trim();
                if names.iter().any(|(n, _)| n == code) { continue; }
                if let Some(span) = by_name.get(key).and_then(|id| spans.get(id)).and_then(|s| merge(s.clone()).into_iter().next()) {
                    names.push((code.to_string(), span));
                }
            }
        }
    }
    let lessons: Vec<(&learn::Concept, &learn::Lesson)> = if settings.lessons {
        multi.learn.iter().flat_map(|l| &l.concepts).filter_map(|c| Some((c, c.lesson.as_ref()?))).collect()
    } else {
        vec![]
    };
    let quiz: Vec<learn::Question> = lessons.iter().flat_map(|(_, l)| l.quiz.iter().cloned()).collect();
    let changed: std::collections::HashSet<&str> = multi.files.iter().map(|f| f.new_path.as_str()).collect();
    let cf = &multi.cross_file;
    let mut annotations: Vec<Annotation> = cf.broken_references.iter().map(|b| Annotation {
        path: b.reference_file.clone(),
        line: b.reference_location.line_start.max(1),
        title: format!("`{}` {}", b.symbol_name, if b.renamed_from.is_some() { "was renamed" } else { "was removed" }),
        message: capitalized(&b.reason),
        in_diff: changed.contains(b.reference_file.as_str()),
    }).collect();
    for s in &cf.signature_impacts {
        for c in s.call_sites.iter().filter(|c| !c.updated) {
            annotations.push(Annotation {
                path: c.file.clone(),
                line: c.line.max(1),
                title: format!("`{}` changed and this call wasn't updated", perspica_core::cross_file::call_name(&s.name)),
                message: s.description.clone(),
                in_diff: changed.contains(c.file.as_str()),
            });
        }
    }
    annotations.dedup();
    let mut s = Stamp {
        v: 1,
        sha: sha.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        files_url: files_url.to_string(),
        files: multi.files.len(),
        changed_lines: multi.results.iter().map(|r| r.review.changed_lines).sum(),
        mechanical_lines: multi.results.iter().map(|r| r.review.mechanical_lines).sum(),
        test_lines: multi.results.iter().map(|r| r.review.test_lines).sum(),
        start: crate::start::entry(multi).and_then(|e| Some((Span { name: e.name.to_string(), path: e.file.to_string(), start: e.line?, end: e.line?, old: false }, e.leads))),
        skim: multi.files.iter().zip(&multi.results)
            .filter(|(_, r)| r.review.changed_lines > 0 && (r.review.generated || r.review.mechanical_lines >= r.review.changed_lines))
            .map(|(f, _)| f.new_path.clone()).collect(),
        large: multi.files.iter().zip(&multi.results).filter(|(_, r)| r.review.changed_lines > LARGE_DIFF).map(|(f, _)| f.new_path.clone()).collect(),
        summary: multi.summary.clone(),
        groups,
        interface,
        concerns,
        names,
        lessons: lessons.iter().map(|(c, l)| StampLesson { title: c.title.clone(), tldr: l.tldr.clone(), in_this_change: l.in_this_change.clone(), sources: l.sources.clone() }).collect(),
        ask_quiz: (settings.ask_quiz || settings.require_quiz) && !quiz.is_empty(),
        require_quiz: settings.require_quiz && !quiz.is_empty(),
        author_score: (settings.quiz_score && score.complete() && !quiz.is_empty()).then_some((score.right, score.total)),
        author_latest: (settings.quiz_score && score.complete() && !quiz.is_empty() && score.tries > 1).then_some((score.latest, score.tries)),
        learn_nothing: multi.learn.as_ref().is_some_and(|l| l.nothing.is_some() && l.concepts.is_empty()),
        quiz,
        annotations,
        left_out: 0,
    };
    // The model read the author's own prompts, and nothing it wrote may quote or mention them here.
    let private = crate::private::Private::of(multi);
    private.stamp(&mut s);
    s.left_out = private.dropped();
    s
}

fn capitalized(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(7)]
}

impl Stamp {
    pub fn headline(&self) -> String {
        let careful = self.groups.iter().filter(|g| matches!(g.risk.as_deref(), Some("high" | "medium"))).count();
        let mut parts = vec![if self.groups.is_empty() {
            format!("{} changed", plural(self.files, "file", "files"))
        } else {
            format!("{} to review, {careful} worth a careful look", plural(self.groups.len(), "change", "changes"))
        }];
        if self.mechanical_lines > 0 {
            parts.push(format!("{} of {} changed lines are mechanical", group_digits(self.mechanical_lines), group_digits(self.changed_lines)));
        }
        if !self.annotations.is_empty() {
            parts.push(format!("{} may need updating", plural(self.annotations.len(), "place", "places")));
        }
        parts.join(" · ")
    }

    /// The check's title when the author posted nothing. What it found comes first, so the checks list
    /// says at a glance whether there's anything to look at.
    pub fn structural_headline(&self) -> String {
        let mut parts = vec![if self.annotations.is_empty() {
            "Nothing to flag".to_string()
        } else {
            format!("{} may need updating", plural(self.annotations.len(), "place", "places"))
        }];
        parts.push(format!("{} changed", plural(self.files, "file", "files")));
        if self.mechanical_lines > 0 {
            parts.push(format!("{} of {} changed lines are mechanical", group_digits(self.mechanical_lines), group_digits(self.changed_lines)));
        }
        parts.join(" · ")
    }

    /// Identifies the quiz, so answers to an older one don't count for a new one.
    pub fn quiz_id(&self) -> String {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for b in serde_json::to_string(&self.quiz).unwrap_or_default().bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        format!("{h:016x}")
    }

    /// Where `s` is in the pull request's diff, as a link.
    fn link(&self, s: &Span) -> String {
        let file = s.path.rsplit('/').next().unwrap_or(&s.path);
        let lines = if s.end > s.start { format!("L{}–{}", s.start, s.end) } else { format!("L{}", s.start) };
        if self.files_url.is_empty() {
            return format!("`{file}` {lines}");
        }
        if !s.old && self.large.contains(&s.path) {
            if let Some((repo, _)) = self.files_url.split_once("/pull/") {
                let end = if s.end > s.start { format!("-L{}", s.end) } else { String::new() };
                return format!("[{file} {lines}]({repo}/blob/{}/{}#L{}{end} \"{}\")", self.sha, s.path, s.start, s.path);
            }
        }
        let side = if s.old { 'L' } else { 'R' };
        let end = if s.end > s.start { format!("-{side}{}", s.end) } else { String::new() };
        format!("[{file} {lines}]({}#diff-{}{side}{}{end} \"{}\")", self.files_url, path_hash(&s.path), s.start, s.path)
    }

    /// Named changes, grouped by file: `github.rs: stamp, render · git.rs: reviewed_commit`.
    fn by_file(&self, spans: &[Span], most: usize) -> String {
        let mut files: Vec<(&str, Vec<String>)> = vec![];
        for s in spans.iter().take(most) {
            let file = s.path.rsplit('/').next().unwrap_or(&s.path);
            let l = self.link(s);
            let url = l.find("](").map(|p| &l[p + 2..l.rfind(" \"").unwrap_or(l.len() - 1)]);
            let name = match url { Some(u) if !self.files_url.is_empty() => format!("[`{}`]({u} \"{}\")", s.name, s.path), _ => format!("`{}`", s.name) };
            match files.iter_mut().find(|(f, _)| *f == file) {
                Some((_, names)) => names.push(name),
                None => files.push((file, vec![name])),
            }
        }
        let mut out = files.into_iter().map(|(f, names)| format!("{f}: {}", names.join(", "))).collect::<Vec<_>>().join(" · ");
        if spans.len() > most { out.push_str(&format!(" · and {} more", spans.len() - most)); }
        out
    }

    fn file_link(&self, path: &str) -> String {
        if self.files_url.is_empty() { return format!("`{path}`"); }
        format!("[{path}]({}#diff-{})", self.files_url, path_hash(path))
    }

    /// A line anywhere in the repository at this commit.
    fn line_link(&self, path: &str, line: usize) -> String {
        match self.files_url.split_once("/pull/") {
            Some((repo, _)) => format!("[{path}:{line}]({repo}/blob/{}/{path}#L{line})", self.sha),
            None => format!("`{path}:{line}`"),
        }
    }

    /// The entry point to read first. Left out with groups, since those are numbered in reading order.
    fn start_line(&self) -> Option<String> {
        if !self.groups.is_empty() { return None; }
        let (s, leads) = self.start.as_ref()?;
        let l = self.link(s);
        let name = match l.split_once("](") { Some((_, url)) => format!("[`{}`]({url}", s.name), None => format!("`{}` in {l}", s.name) };
        Some(format!("**Start with** {name}. {}", crate::start::leads_to(*leads)).trim_end().to_string())
    }

    /// Code names in `text` linked to the changes they name.
    fn linked(&self, text: &str) -> String {
        let mut out = String::new();
        for (i, part) in text.split('`').enumerate() {
            if i % 2 == 0 {
                out.push_str(part);
            } else if let (Some((_, span)), false) = (self.names.iter().find(|(n, _)| n == part), self.files_url.is_empty()) {
                let l = self.link(span);
                let url = &l[l.find("](").map_or(0, |p| p + 2)..l.rfind(" \"").unwrap_or(l.len())];
                out.push_str(&format!("[`{part}`]({url})"));
            } else {
                out.push_str(&format!("`{part}`"));
            }
        }
        out
    }

    /// The parts a reviewer reads, as (title, body). `full`: for the check's page, which has room for more.
    fn sections(&self, full: bool) -> Vec<(String, String)> {
        let mut out = vec![];
        if !self.groups.is_empty() {
            let body = self.groups.iter().enumerate().map(|(i, g)| {
                let risk = g.risk.as_deref().map(|r| format!(" · {r} risk")).unwrap_or_default();
                let mut item = format!("{}. **{}**{risk}", i + 1, g.label.trim_end_matches('.'));
                if let Some(n) = &g.note { item.push_str(&format!("<br>{}", self.linked(n))); }
                if !g.spans.is_empty() {
                    item.push_str(&format!("<br>{}", self.by_file(&g.spans, if full { 12 } else { 6 })));
                }
                item
            }).collect::<Vec<_>>().join("\n");
            out.push((format!("What this changes ({})", self.groups.len()), body));
        } else if !self.interface.is_empty() {
            let body = self.interface.iter().map(|it| match &it.span {
                Some(s) => format!("- {} ({})", it.title, self.link(s)),
                None => format!("- {}", it.title),
            }).collect::<Vec<_>>().join("\n");
            out.push((format!("Signatures, renames and removals ({})", self.interface.len()), body));
        }
        if !self.skim.is_empty() {
            let body = format!("Only mechanical changes (formatting, renames, moved code) or generated files:\n\n{}",
                self.skim.iter().map(|p| format!("- {}", self.file_link(p))).collect::<Vec<_>>().join("\n"));
            out.push((format!("Safe to skim ({})", self.skim.len()), body));
        }
        if !self.concerns.is_empty() {
            out.push((format!("Worth checking ({})", self.concerns.len()), self.concerns.iter().map(|c| format!("- {}", self.linked(c))).collect::<Vec<_>>().join("\n")));
        }
        if !self.annotations.is_empty() {
            let body = self.annotations.iter().map(|a| {
                let at = if a.in_diff { self.link(&Span { name: String::new(), path: a.path.clone(), start: a.line, end: a.line, old: false }) } else { self.line_link(&a.path, a.line) };
                // A removed name's reason already says what happened. A changed call's says how it changed.
                if a.message.contains(&a.title[..a.title.rfind('`').map_or(0, |i| i + 1)]) { format!("- {at}: {}.", a.message.trim_end_matches('.')) } else { format!("- {at}: {}: {}.", a.title, a.message.trim_end_matches('.')) }
            }).collect::<Vec<_>>().join("\n");
            out.push((format!("May need updating ({})", self.annotations.len()), body));
        }
        if !self.lessons.is_empty() {
            let body = self.lessons.iter().map(|l| {
                let mut item = format!("- **{}.** {}", l.title.trim_end_matches('.'), l.tldr);
                if full && !l.in_this_change.is_empty() { item.push_str(&format!("<br>{}", l.in_this_change.replace('\n', " "))); }
                if !l.sources.is_empty() {
                    item.push_str(&format!("<br>Read more: {}", l.sources.iter().map(|s| format!("[{}]({})", s.title, s.url)).collect::<Vec<_>>().join(" · ")));
                }
                item
            }).collect::<Vec<_>>().join("\n");
            out.push((format!("Background ({})", self.lessons.len()), body));
        }
        out
    }
}

/// GitHub's id for a file's diff on a pull request's Files changed page.
fn path_hash(path: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(path.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn group_digits(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

const LETTERS: &[u8] = b"abcde";

/// The comment, ready to post. `graded`: the repo has the Action, so reviewers reply with their answers.
/// Without it, each answer is folded under its question.
pub fn comment(s: &Stamp, graded: bool) -> String {
    let mut s = s.clone();
    // Too long for GitHub: drop the least useful parts first.
    loop {
        let text = render(&s, graded);
        if text.len() <= MAX_COMMENT { return text; }
        if s.annotations.len() > 10 { s.annotations.truncate(10); }
        else if s.skim.len() > 20 { s.skim.truncate(20); }
        else if s.interface.len() > 10 { s.interface.truncate(10); }
        else if s.groups.iter().any(|g| g.spans.len() > 4) { s.groups.iter_mut().for_each(|g| g.spans.truncate(4)); }
        else if s.concerns.len() > 5 { s.concerns.truncate(5); }
        else if s.lessons.iter().any(|l| !l.in_this_change.is_empty()) { s.lessons.iter_mut().for_each(|l| l.in_this_change.clear()); }
        else if s.quiz.iter().any(|q| !q.explanation.is_empty()) { s.quiz.iter_mut().for_each(|q| q.explanation.clear()); }
        else if !s.lessons.is_empty() { s.lessons.clear(); }
        else if s.summary.is_some() { s.summary = None; }
        else { s.groups.truncate(s.groups.len() / 2); s.concerns.clear(); s.annotations.clear(); s.interface.clear(); if s.groups.is_empty() { return render(&s, graded); } }
    }
}

/// The comment without its data, as the author previews it.
pub fn preview(s: &Stamp, graded: bool) -> String {
    let c = comment(s, graded);
    c.lines().filter(|l| !l.starts_with(DATA) && *l != MARK).collect::<Vec<_>>().join("\n").trim().to_string()
}

/// `1a 2b 3c`, for as many questions as there are, up to four.
fn quiz_example(n: usize) -> String {
    (1..=n.min(4)).map(|i| format!("{i}{}", LETTERS[(i - 1) % 4] as char)).collect::<Vec<_>>().join(" ")
}

/// The author's score as a badge, like a repo's build badge. The image has the same words, for when it doesn't load.
/// After a retake it shows the latest try, and the alt text keeps the first.
fn author_badge(s: &Stamp) -> Option<String> {
    let (first, total) = s.author_score?;
    let (words, alt, right) = match s.author_latest {
        Some((latest, tries)) => (format!("{latest} of {total} right on try {tries}"),
            format!("The author took the quiz: {latest} of {total} right on try {tries}, {first} of {total} the first time"), latest),
        None => (format!("{first} of {total} right first try"), format!("The author took the quiz: {first} of {total} right first try"), first),
    };
    let color = if right * 5 >= total * 4 { "2ea44f" } else { "dbab09" };
    Some(format!("![{alt}](https://img.shields.io/badge/author%27s%20quiz%20results-{}-{color})", words.replace(' ', "%20")))
}

impl Stamp {
    /// The author answered every question right, on their latest try. A change with nothing to learn counts.
    pub fn author_passed(&self) -> bool {
        self.learn_nothing || self.author_score.is_some_and(|(first, total)| total > 0 && self.author_latest.map_or(first, |(l, _)| l) == total)
    }

    fn author_title(&self) -> String {
        match (self.author_score, self.author_latest) {
            (Some((_, t)), Some((l, n))) => format!("Author's quiz results {l}/{t} (try {n})"),
            (Some((r, t)), None) => format!("Author's quiz results {r}/{t}"),
            _ => String::new(),
        }
    }
}

fn render(s: &Stamp, graded: bool) -> String {
    let mut out = vec![MARK.to_string(), format!("**perspica** · {}", s.headline())];
    if let Some(sum) = &s.summary {
        out.push(s.linked(sum));
    }
    if let Some(start) = s.start_line() {
        out.push(start);
    }
    if let Some(badge) = author_badge(s) {
        out.push(badge);
    }
    let mut lines = vec![];
    let n = plural(s.quiz.len(), "question", "questions");
    let example = quiz_example(s.quiz.len());
    // How to take it, right where it's asked for: the questions are folded away at the bottom.
    let how = if graded {
        format!("Open **Quiz** at the bottom, then reply to this pull request with `/quiz` and your answers, like `/quiz {example}`. perspica grades them and replies.")
    } else {
        "Open **Quiz** at the bottom. Each question's answer is folded under it.".to_string()
    };
    if s.require_quiz {
        lines.push(format!("**Quiz required.** The author asks a reviewer to pass the quiz ({n}) before this merges. The perspica check waits until one does. {how}"));
    } else if s.ask_quiz {
        lines.push(format!("**Quiz suggested.** The author suggests reviewers take the quiz ({n}) before approving. It's optional. {how}"));
    }
    if !lines.is_empty() {
        out.push(lines.join("\n"));
    }
    let fold = |title: String, body: String| format!("<details><summary>{title}</summary>\n\n{}\n\n</details>", body.trim());
    for (title, body) in s.sections(false) {
        out.push(fold(title, body));
    }
    if !s.quiz.is_empty() {
        let mut body = vec![];
        for (i, q) in s.quiz.iter().enumerate() {
            let choices = q.choices.iter().enumerate().map(|(k, c)| format!("- **{}.** {c}", LETTERS[k] as char)).collect::<Vec<_>>().join("\n");
            let mut item = format!("**{}.** {}\n\n{choices}", i + 1, q.question);
            if !graded {
                let why = if q.explanation.is_empty() { String::new() } else { format!(" {}", q.explanation) };
                item.push_str(&format!("\n\n<details><summary>Answer</summary>\n\n**{}.**{why}\n\n</details>", LETTERS[q.answer] as char));
            }
            body.push(item);
        }
        if graded {
            body.push(format!("Reply to this pull request with `/quiz` and your answers, like `/quiz {}`. perspica grades them and replies. You can answer some now and the rest later.", quiz_example(s.quiz.len())));
        }
        let title = if s.require_quiz { "Quiz, required" } else { "Quiz, optional" };
        out.push(fold(format!("{title} ({})", plural(s.quiz.len(), "question", "questions")), body.join("\n\n")));
    }
    out.push(format!("<sub>Posted with [perspica]({HOME}) from the author's machine. It covers the whole pull request, up to {}.</sub>", short(&s.sha)));
    out.push(format!("{DATA}{} -->", encode(s)));
    out.join("\n\n")
}

/// JSON that can sit inside an HTML comment: without a single `-`, nothing in it can end the comment.
/// Every `-` is in a string (no number is negative), where its `\u002d` escape means the same.
fn encode<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_default().replace('-', "\\u002d")
}

fn decode<T: serde::de::DeserializeOwned>(body: &str, tag: &str) -> Option<T> {
    let start = body.find(tag)? + tag.len();
    let end = body[start..].find(" -->")? + start;
    serde_json::from_str(body[start..end].trim()).ok()
}

// --- Talking to GitHub from the author's machine, with the `gh` CLI ---

fn gh(args: &[&str], input: Option<&str>) -> Result<String, String> {
    use std::io::Write;
    let mut cmd = Command::new("gh");
    cmd.args(args).env_remove("CLICOLOR_FORCE").env_remove("GH_FORCE_TTY").env("NO_COLOR", "1")
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped())
        .stdin(if input.is_some() { std::process::Stdio::piped() } else { std::process::Stdio::null() });
    let mut child = cmd.spawn().map_err(|e| format!("couldn't run gh (install the GitHub CLI from https://cli.github.com): {e}"))?;
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        stdin.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.contains("gh auth login") { "gh isn't logged in. Run `gh auth login` first.".into() } else { format!("gh {}: {err}", args.first().unwrap_or(&"")) });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The pull request a review can be posted to.
#[derive(Debug, Clone)]
pub struct Share {
    /// The PR number, when the review is of `--pr N`. Otherwise the current branch's PR.
    pub pr: Option<u64>,
    /// The commit the review describes, or why it isn't one.
    pub head: Result<String, String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrState {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// `owner/name` of the repo the PR is on (the upstream one, for a fork).
    pub repo: String,
    pub base: String,
    pub author: String,
    pub me: String,
    pub own: bool,
    pub head: String,
    /// Why this review can't be posted to it.
    pub problem: Option<String>,
    /// The repo has the perspica Action, which grades the quiz.
    pub action: bool,
    /// The repo's workflow needs the author to answer every quiz question right.
    pub require_author: bool,
    /// perspica's comment there, if there is one.
    pub comment: Option<u64>,
}

pub fn pr_state(share: &Share) -> Result<PrState, String> {
    let n = share.pr.map(|n| n.to_string());
    let mut args = vec!["pr", "view"];
    if let Some(n) = &n { args.push(n); }
    args.extend(["--json", "number,title,url,author,headRefOid,baseRefName"]);
    let v: serde_json::Value = match gh(&args, None) {
        Ok(out) => serde_json::from_str(&out).map_err(|e| format!("gh output: {e}"))?,
        Err(e) if e.contains("no pull requests found") => return Err("This branch has no pull request on GitHub yet. Open one, then post.".into()),
        Err(e) => return Err(e),
    };
    let url = v["url"].as_str().unwrap_or_default().to_string();
    let repo = url.split("/pull/").next().and_then(|u| u.strip_prefix("https://github.com/")).unwrap_or_default().to_string();
    let me = gh(&["api", "user", "--jq", ".login"], None)?.trim().to_string();
    let author = v["author"]["login"].as_str().unwrap_or_default().to_string();
    let head = v["headRefOid"].as_str().unwrap_or_default().to_string();
    let number = v["number"].as_u64().unwrap_or_default();
    let base = v["baseRefName"].as_str().unwrap_or_default().to_string();
    let own = !me.is_empty() && me.eq_ignore_ascii_case(&author);
    let problem = if !own {
        Some(format!("This is {author}'s pull request. Only its author posts perspica's comment there."))
    } else {
        match &share.head {
            Err(e) => Some(e.clone()),
            Ok(h) if *h != head => Some(format!("PR #{number} is at {}, but this review is of {}. Push your branch, or run perspica --pr {number}.", short(&head), short(h))),
            Ok(_) => None,
        }
    };
    let workflow = if repo.is_empty() { None } else {
        gh(&["api", "-H", "Accept: application/vnd.github.raw", &format!("repos/{repo}/contents/.github/workflows/perspica.yml?ref={base}")], None).ok()
    };
    let action = workflow.is_some();
    let require_author = workflow.as_deref().is_some_and(requires_author_quiz);
    let comment = if repo.is_empty() { None } else {
        gh(&["api", "--paginate", &format!("repos/{repo}/issues/{number}/comments?per_page=100"),
            "--jq", &format!(".[] | select(.user.login == \"{me}\" and (.body | contains(\"{MARK}\"))) | .id")], None)
            .ok().and_then(|out| out.lines().filter_map(|l| l.trim().parse().ok()).next_back())
    };
    Ok(PrState { number, title: v["title"].as_str().unwrap_or_default().to_string(), url, repo, base, author, me, own, head, problem, action, require_author, comment })
}

/// Whether a perspica workflow turns on the author quiz rule.
fn requires_author_quiz(workflow: &str) -> bool {
    workflow.lines().map(str::trim).filter(|l| !l.starts_with('#')).any(|l| {
        // The action's input, or the variable that workflows written by 0.5.0 set.
        l.strip_prefix("require-author-quiz:").or_else(|| l.strip_prefix("PERSPICA_REQUIRE_AUTHOR_QUIZ:"))
            .is_some_and(|v| v.trim().trim_matches(['"', '\'']).eq_ignore_ascii_case("true"))
    })
}

/// The settings as they apply on this pull request: a rule the repo sets wins over the author's choice.
pub fn effective(settings: &PostSettings, pr: &PrState) -> PostSettings {
    let mut used = settings.clone();
    used.require_quiz &= pr.action;
    if pr.require_author {
        used.lessons = true;
        used.quiz_score = true;
    }
    used
}

/// Posts the comment, or updates perspica's comment if there is one. Returns its URL.
pub fn post(pr: &PrState, body: &str) -> Result<String, String> {
    let payload = serde_json::json!({ "body": body }).to_string();
    let out = match pr.comment {
        Some(id) => gh(&["api", "-X", "PATCH", &format!("repos/{}/issues/comments/{id}", pr.repo), "--input", "-"], Some(&payload))?,
        None => gh(&["api", "-X", "POST", &format!("repos/{}/issues/{}/comments", pr.repo, pr.number), "--input", "-"], Some(&payload))?,
    };
    let v: serde_json::Value = serde_json::from_str(&out).map_err(|e| format!("gh output: {e}"))?;
    Ok(v["html_url"].as_str().unwrap_or(&pr.url).to_string())
}

/// The comment as GitHub would show it.
pub fn render_html(repo: &str, markdown: &str) -> Option<String> {
    let payload = serde_json::json!({ "text": markdown, "mode": "gfm", "context": repo }).to_string();
    gh(&["api", "markdown", "--input", "-"], Some(&payload)).ok()
}

/// What's worth saying before the author posts.
pub fn notes(pr: &PrState, settings: &PostSettings, multi: &MultiFileResult, score: Score, s: &Stamp) -> Vec<String> {
    let mut notes = vec![];
    if s.left_out > 0 {
        notes.push(format!("Left out {} that quoted or mentioned your agent sessions.", plural(s.left_out, "sentence", "sentences")));
    }
    if multi.intent_groups.as_ref().is_none_or(|g| g.iter().all(|g| g.mechanical)) {
        notes.push("There's no Analyze result for this diff, so the comment has only the basic summary. Analyze first to add what each change is for, and concerns.".into());
    }
    let lessons = multi.learn.iter().flat_map(|l| &l.concepts).filter(|c| c.lesson.is_some()).count();
    if settings.lessons && lessons == 0 {
        notes.push("No lessons are written yet. Open Learn first to add lessons and a quiz.".into());
    }
    // With the repo's rule on, its own note says this.
    if settings.lessons && settings.quiz_score && score.total > 0 && !score.complete() && !pr.require_author {
        notes.push(if score.answered == 0 {
            "Take the quiz in Learn to add your score.".to_string()
        } else {
            format!("You've answered {} of {} quiz questions. Your score is added once you've answered them all.", score.answered, score.total)
        });
    }
    if pr.require_author {
        if lessons == 0 && multi.learn.as_ref().is_none_or(|l| l.nothing.is_none()) {
            notes.push(format!("{AUTHOR_RULE} Open Learn to write the lessons, then take the quiz."));
        } else if score.total > 0 && !score.complete() {
            notes.push(format!("{AUTHOR_RULE} Take the quiz in Learn: you've answered {} of {}.", score.answered, score.total));
        } else if score.total > 0 && !score.passed() {
            notes.push(format!("{AUTHOR_RULE} You have {} of {} right. In Learn, Start over on a concept to retake it.", score.latest, score.total));
        }
    }
    if settings.require_quiz && !pr.action {
        notes.push(format!("Waiting for a reviewer to pass needs the perspica check in {}, which grades the quiz. Add it with `perspica github init`.", pr.repo));
    }
    notes
}

/// What's in the comment, in a line.
pub fn describe(s: &Stamp) -> String {
    let mut parts = vec!["the counts".to_string()];
    if !s.groups.is_empty() { parts.push(format!("{} with links to their code", plural(s.groups.len(), "change", "changes"))); }
    if !s.concerns.is_empty() { parts.push(plural(s.concerns.len(), "concern", "concerns")); }
    if !s.annotations.is_empty() { parts.push(plural(s.annotations.len(), "place that may need updating", "places that may need updating")); }
    if !s.lessons.is_empty() { parts.push(format!("{} with a {}-question quiz", plural(s.lessons.len(), "lesson", "lessons"), s.quiz.len())); }
    if s.author_score.is_some() { parts.push("your quiz score".into()); }
    let last = parts.pop().unwrap_or_default();
    let list = if parts.is_empty() { last } else { format!("{} and {last}", parts.join(", ")) };
    let ask = if s.require_quiz { " The check waits until a reviewer passes the quiz." } else if s.ask_quiz { " It suggests reviewers take the quiz." } else { "" };
    format!("The comment has {list}.{ask}")
}

/// `perspica --post`: preview, ask, post.
pub fn post_cli(multi: &MultiFileResult, share: &Share, settings: PostSettings, key: &str, yes: bool) -> Result<(), String> {
    use std::io::{BufRead, IsTerminal};
    eprintln!("Looking up the pull request…");
    let pr = pr_state(share)?;
    if let Some(p) = &pr.problem {
        return Err(p.clone());
    }
    let score = author_score(multi.learn.as_ref(), &crate::saved::load_quiz(key));
    let used = effective(&settings, &pr);
    let s = stamp(multi, &used, score, &pr.head, &format!("{}/files", pr.url));
    println!("{}\n", preview(&s, pr.action));
    for n in notes(&pr, &settings, multi, score, &s) {
        eprintln!("Note: {n}");
    }
    eprintln!("{} Change what's in it with --concerns, --lessons, --quiz-score, --ask-quiz or --require-quiz (=false to leave one out). perspica remembers your choice.", describe(&s));
    let verb = if pr.comment.is_some() { "Update" } else { "Post" };
    if !yes {
        if !std::io::stdin().is_terminal() {
            return Err("Nothing posted. Add --yes to post without being asked.".into());
        }
        eprint!("{verb} perspica's comment on {}#{}? [y/N] ", pr.repo, pr.number);
        let mut answer = String::new();
        let _ = std::io::stdin().lock().read_line(&mut answer);
        if !matches!(answer.trim().to_lowercase().as_str(), "y" | "yes") {
            eprintln!("Nothing posted.");
            return Ok(());
        }
    }
    let url = post(&pr, &comment(&s, pr.action))?;
    crate::saved::save_post_settings(&settings);
    eprintln!("{}: {url}", if pr.comment.is_some() { "Updated" } else { "Posted" });
    if !pr.action {
        eprintln!("Tip: `perspica github init` adds the perspica check to {}. It grades the reviewer quiz and gives every pull request a summary.", pr.repo);
    }
    Ok(())
}

// --- The Action ---

/// A reviewer's answers to one quiz, across their replies.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct Graded {
    pub quiz: String,
    pub user: String,
    /// Their first answer to each question.
    pub first: Vec<Option<usize>>,
    /// Whether they've answered it right yet.
    pub right: Vec<bool>,
    /// The replies and reviews graded so far (`c<id>`, `r<id>`), so none is graded twice.
    pub answered: Vec<String>,
}

impl Graded {
    pub fn passed(&self) -> bool {
        !self.right.is_empty() && self.right.iter().all(|r| *r)
    }

    fn first_right(&self, quiz: &[learn::Question]) -> usize {
        quiz.iter().zip(&self.first).filter(|(q, f)| **f == Some(q.answer)).count()
    }
}

/// `/quiz 1a 2c 3b`: question numbers from 1, letters from a. Words that aren't answers are skipped.
pub fn parse_answers(body: &str) -> Option<Vec<(usize, usize)>> {
    let rest = body.trim_start().strip_prefix("/quiz")?;
    if rest.starts_with(|c: char| c.is_alphanumeric()) { return None; }
    let words: Vec<String> = rest.split(|c: char| c.is_whitespace() || c == ',').filter(|w| !w.is_empty()).map(str::to_ascii_lowercase).collect();
    let letter = |l: &str| (l.len() == 1).then(|| LETTERS.iter().position(|c| l.starts_with(*c as char))).flatten();
    let mut answers = vec![];
    let mut i = 0;
    while i < words.len() {
        let w = &words[i];
        i += 1;
        let digits = w.find(|c: char| !c.is_ascii_digit()).unwrap_or(w.len());
        let Some(n) = w[..digits].parse::<usize>().ok().filter(|n| *n > 0) else { continue };
        let rest = w[digits..].trim_start_matches(['.', ':', ')']);
        // "2b", or "2" then "b".
        let k = if rest.is_empty() { words.get(i).and_then(|l| letter(l)).inspect(|_| i += 1) } else { letter(rest) };
        if let Some(k) = k { answers.push((n - 1, k)); }
    }
    (!answers.is_empty()).then_some(answers)
}

/// Adds a reply's answers to what the reviewer answered before.
pub fn grade(prev: Option<Graded>, quiz: &[learn::Question], quiz_id: &str, user: &str, answers: &[(usize, usize)]) -> Graded {
    let mut g = prev.filter(|g| g.quiz == quiz_id && g.first.len() == quiz.len())
        .unwrap_or_else(|| Graded { quiz: quiz_id.into(), user: user.into(), first: vec![None; quiz.len()], right: vec![false; quiz.len()], answered: vec![] });
    for &(i, k) in answers {
        let Some(q) = quiz.get(i) else { continue };
        if k >= q.choices.len() { continue; }
        g.first[i].get_or_insert(k);
        g.right[i] |= k == q.answer;
    }
    g
}

/// The reply to answers from someone who had already passed. They change nothing, so it says only that.
pub fn after_passing(g: &Graded) -> String {
    format!("@{} already passed the quiz, so these answers don't change anything.\n\n{GRADED}{} -->", g.user, encode(g))
}

/// The Action's note when someone approves before passing a quiz the author required.
pub fn approved_early(user: &str) -> String {
    format!("@{user} approved, but hasn't passed the quiz yet, so the perspica check is still waiting. Reply with `/quiz` and your answers to approve it.")
}

/// The Action's reply to a reviewer's answers.
pub fn reply(g: &Graded, quiz: &[learn::Question], answers: &[(usize, usize)]) -> String {
    let total = quiz.len();
    let mut out = vec![];
    let right = g.right.iter().filter(|r| **r).count();
    out.push(if g.passed() {
        match g.first_right(quiz) {
            n if n == total => format!("@{} passed the quiz: all {total} right on the first try.", g.user),
            n => format!("@{} passed the quiz: all {total} right now. On the first try, {n} of {total} were right.", g.user),
        }
    } else {
        format!("@{} {right} of {total} right so far.", g.user)
    });
    for &(i, k) in answers {
        let Some(q) = quiz.get(i) else {
            out.push(format!("There's no question {}.", i + 1));
            continue;
        };
        if k >= q.choices.len() {
            out.push(format!("**{}.** has no choice {}.", i + 1, LETTERS[k] as char));
        } else if k != q.answer && !g.right[i] {
            out.push(format!("**{}.** Not quite. {}", i + 1, q.explanation).trim_end().to_string());
        }
    }
    let left: Vec<String> = g.right.iter().enumerate().filter(|(_, r)| !**r).map(|(i, _)| (i + 1).to_string()).collect();
    if !left.is_empty() {
        out.push(format!("Still to answer right: {}. Reply with `/quiz` again, the question number and your letter.", left.join(", ")));
    }
    out.push(format!("{GRADED}{} -->", encode(g)));
    out.join("\n\n")
}

#[derive(Debug, Clone)]
pub struct IssueComment {
    /// `c<id>` for a comment, `r<id>` for a review.
    pub key: String,
    pub user: String,
    pub body: String,
    /// When it was posted (ISO 8601, so it sorts as text).
    pub at: String,
}

/// The newest comment perspica posted for the PR's author.
pub fn latest_stamp(comments: &[IssueComment], author: &str) -> Option<Stamp> {
    comments.iter().rev().filter(|c| c.user.eq_ignore_ascii_case(author) && c.body.contains(MARK)).find_map(|c| decode(&c.body, DATA))
}

/// Quiz answers nobody has graded yet, oldest first: in replies and in reviews, from anyone but the Action,
/// and from anyone but the author unless `author_too`. Grading them all on every run means an answer whose
/// event was missed (a review on a fork, say) is still graded on the next one.
pub fn ungraded<'a>(sources: &'a [IssueComment], comments: &[IssueComment], author: &str, author_too: bool) -> Vec<&'a IssueComment> {
    let marks: Vec<(Graded, &str)> = comments.iter().filter(|c| c.user == BOT).filter_map(|c| Some((decode::<Graded>(&c.body, GRADED)?, c.at.as_str()))).collect();
    let done = |src: &IssueComment| marks.iter().any(|(g, at)| g.answered.contains(&src.key)
        // Gradings from before replies were tracked cover everything that person posted until then.
        || (g.answered.is_empty() && g.user == src.user && src.at.as_str() <= *at));
    let mut out: Vec<&IssueComment> = sources.iter()
        .filter(|c| c.user != BOT && (author_too || !c.user.eq_ignore_ascii_case(author)) && parse_answers(&c.body).is_some() && !done(c))
        .collect();
    out.sort_by(|a, b| a.at.cmp(&b.at));
    out
}

/// Each reviewer's latest grading for this quiz, from the Action's own replies.
pub fn gradings(comments: &[IssueComment], quiz_id: &str) -> Vec<Graded> {
    let mut out: Vec<Graded> = vec![];
    for g in comments.iter().filter(|c| c.user == BOT).filter_map(|c| decode::<Graded>(&c.body, GRADED)).filter(|g| g.quiz == quiz_id) {
        out.retain(|o| o.user != g.user);
        out.push(g);
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct CheckRun {
    /// "completed" (always with "success"), or "in_progress" while it waits on a quiz.
    pub status: &'static str,
    pub conclusion: Option<&'static str>,
    pub title: String,
    pub summary: String,
    pub annotations: Vec<Annotation>,
}

/// What the repo's workflow asks of every pull request.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct RepoRules {
    /// The author must answer every question in perspica's quiz right before the check passes.
    pub author_quiz: bool,
}

impl RepoRules {
    fn from_env() -> RepoRules {
        RepoRules { author_quiz: std::env::var("PERSPICA_REQUIRE_AUTHOR_QUIZ").is_ok_and(|v| v.trim().eq_ignore_ascii_case("true")) }
    }
}

const AUTHOR_RULE: &str = "This repo needs a pull request's author to answer every question in perspica's quiz right before it merges.";
const AUTHOR_NOTE: &str = "<!-- perspica:author ";

/// What the Action last told the author about the repo's quiz rule, so it says each thing once.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct AuthorNote {
    pub quiz: String,
    pub right: Option<usize>,
    pub passed: bool,
}

/// A reply telling the author where they stand with the repo's quiz rule, when that has changed since the last
/// one: no perspica comment yet, no score, a score short of all right, or all right after being told it wasn't.
pub fn author_note(stamp: Option<&Stamp>, comments: &[IssueComment], author: &str, pr: u64) -> Option<String> {
    let last: Option<AuthorNote> = comments.iter().rev().filter(|c| c.user == BOT).find_map(|c| decode(&c.body, AUTHOR_NOTE));
    let (note, text) = match stamp {
        None => (AuthorNote::default(), format!("@{author} {AUTHOR_RULE} To take it, run `perspica --pr {pr} --web`, take the quiz in Learn, then Post to this pull request.")),
        Some(s) if s.author_passed() => {
            // Worth saying only to someone who was told it wasn't enough.
            if last.as_ref().is_none_or(|l| l.passed) { return None; }
            (AuthorNote { quiz: s.quiz_id(), right: Some(s.quiz.len()), passed: true }, format!("@{author} All {} right now, so the perspica check passes.", s.quiz.len()))
        }
        Some(s) => match s.author_score {
            None => (AuthorNote { quiz: s.quiz_id(), right: None, passed: false },
                format!("@{author} {AUTHOR_RULE} perspica's comment here has no quiz score yet, so the perspica check is waiting. In perspica, take the quiz in Learn, then update the comment.")),
            Some((first, total)) => {
                let right = s.author_latest.map_or(first, |(l, _)| l);
                (AuthorNote { quiz: s.quiz_id(), right: Some(right), passed: false },
                    format!("@{author} {AUTHOR_RULE} You have {right} of {total} right, so the perspica check is waiting. In perspica's Learn tab, Start over on the concepts you missed, then update this pull request's perspica comment."))
            }
        },
    };
    if last.as_ref() == Some(&note) { return None; }
    Some(format!("{text}\n\n{AUTHOR_NOTE}{} -->", encode(&note)))
}

/// The check for the PR's latest commit. `own`: perspica's structural review of that commit, made by the
/// Action, for when the author's comment is missing or describes an older commit.
pub fn check_run(stamp: Option<&Stamp>, head: &str, graded: &[Graded], own: Option<&Stamp>, pr: u64, rules: RepoRules) -> Option<CheckRun> {
    let fresh = stamp.filter(|s| s.sha == head);
    let section = |out: &mut Vec<String>, (title, body): (String, String)| {
        out.push(format!("### {title}\n\n{body}\n"));
    };
    let Some(s) = stamp else {
        let own = own?;
        let mut out = vec!["perspica's structural review of this pull request. It uses no model and sends nothing anywhere.\n".to_string()];
        if own.annotations.is_empty() {
            out.push("Nothing to flag. No reference or call in the repository looks broken by this change.\n".to_string());
        }
        out.push(glance(own));
        out.extend(own.start_line().map(|l| format!("{l}\n")));
        for sec in own.sections(true) { section(&mut out, sec); }
        out.push(format!("The author can add what each change is for, risks, lessons and a quiz by running `perspica --pr {pr} --post` on their machine. [About perspica]({HOME})"));
        if rules.author_quiz {
            out.insert(0, format!("> {AUTHOR_RULE} To take it, run `perspica --pr {pr} --web`, take the quiz in Learn, then Post to the pull request.\n"));
            return Some(CheckRun { status: "in_progress", conclusion: None, title: format!("Waiting on the author's quiz · {}", own.structural_headline()), summary: fit_summary(out.join("\n")), annotations: cap(&own.annotations) });
        }
        return Some(CheckRun { status: "completed", conclusion: Some("success"), title: own.structural_headline(), summary: fit_summary(out.join("\n")), annotations: cap(&own.annotations) });
    };
    let passed: Vec<&Graded> = graded.iter().filter(|g| g.passed()).collect();
    let by = if passed.is_empty() { String::new() } else { format!("Quiz passed by {}", passed.iter().map(|g| g.user.clone()).collect::<Vec<_>>().join(", ")) };
    let author_wait = rules.author_quiz && !s.author_passed();
    let reviewer_wait = s.require_quiz && passed.is_empty();
    let lead = match (author_wait, reviewer_wait) {
        (true, true) => "Waiting on the author's quiz and a reviewer's".to_string(),
        (true, false) => ["Waiting on the author's quiz".to_string(), by].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" · "),
        (false, true) => "Waiting on a reviewer's quiz".to_string(),
        (false, false) => by,
    };
    // Done means success. Branch protection doesn't count "neutral" as passing, so a required check that
    // finished neutral would block every pull request.
    let (status, conclusion) = if author_wait || reviewer_wait { ("in_progress", None) } else { ("completed", Some("success")) };
    // Counts and lines describe the latest commit when the comment is older.
    let mut shown = s.clone();
    if fresh.is_none() {
        if let Some(own) = own {
            shown.sha = own.sha.clone();
            shown.files = own.files;
            shown.changed_lines = own.changed_lines;
            shown.mechanical_lines = own.mechanical_lines;
            shown.test_lines = own.test_lines;
            shown.skim = own.skim.clone();
            shown.annotations = own.annotations.clone();
            shown.start = own.start.clone();
        } else {
            shown.annotations.clear();
            shown.start = None;
        }
    }
    let title = [lead, s.author_title(), shown.headline()].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" · ");
    let mut out = vec![];
    if author_wait {
        out.push(match (s.author_score, s.author_latest) {
            (None, _) => format!("> {AUTHOR_RULE} The author's comment has no quiz score yet. In perspica, take the quiz in Learn, then post again.\n"),
            (Some((first, total)), latest) => format!("> {AUTHOR_RULE} The author has {} of {total} right. In perspica's Learn tab, Start over on a concept to retake it, then post again.\n",
                latest.map_or(first, |(l, _)| l)),
        });
    }
    if let Some(badge) = author_badge(s) {
        out.push(format!("{badge}\n"));
    }
    if fresh.is_none() {
        out.push(format!("> The author posted this when the pull request went up to {}. It has newer commits since, so parts of it may be out of date.\n", short(&s.sha)));
    }
    if let Some(sum) = &s.summary {
        out.push(format!("{}\n", shown.linked(sum)));
    }
    out.push(glance(&shown));
    out.extend(shown.start_line().map(|l| format!("{l}\n")));
    for sec in shown.sections(true) { section(&mut out, sec); }
    if !s.quiz.is_empty() {
        let mut q = vec![format!("{} in the perspica comment{}. Reviewers answer by replying with `/quiz` and their answers.\n",
            plural(s.quiz.len(), "question", "questions"),
            if s.require_quiz { ". The author asks a reviewer to pass it before this merges" } else if s.ask_quiz { ", which the author suggests reviewers take" } else { ", optional" })];
        if let Some((r, t)) = s.author_score { q.push(format!("- The author: {r} of {t} right first try")); }
        for g in graded {
            let first = g.first_right(&s.quiz);
            let total = s.quiz.len();
            let right = g.right.iter().filter(|r| **r).count();
            q.push(match (g.passed(), first == total) {
                (true, true) => format!("- {}: passed, all on the first try", g.user),
                (true, false) => format!("- {}: passed. On the first try, {first} of {total} were right", g.user),
                (false, _) => format!("- {}: not finished, {right} of {total} right so far", g.user),
            });
        }
        section(&mut out, ("Quiz".into(), q.join("\n")));
    }
    out.push(format!("<sub>perspica {}, posted from the author's machine. It covers the whole pull request, up to {}.</sub>", s.version, short(&s.sha)));
    Some(CheckRun { status, conclusion, title, summary: fit_summary(out.join("\n")), annotations: cap(&shown.annotations) })
}

/// A check's summary holds 65,535 characters.
fn fit_summary(mut summary: String) -> String {
    if summary.len() > 65_000 {
        let mut end = 64_000;
        while !summary.is_char_boundary(end) { end -= 1; }
        summary.truncate(end);
        summary.push_str("\n\n…");
    }
    summary
}

/// Counts a reviewer can plan by, for the check's page.
fn glance(s: &Stamp) -> String {
    let mut out = plural(s.files, "file changed", "files changed");
    if s.changed_lines > 0 {
        out.push_str(&format!(". {} of {} changed lines are mechanical (formatting, renames, moved code), and {} are tests.\n",
            group_digits(s.mechanical_lines), group_digits(s.changed_lines), group_digits(s.test_lines)));
    }
    out
}

fn cap(a: &[Annotation]) -> Vec<Annotation> {
    a.iter().take(MAX_ANNOTATIONS).cloned().collect()
}

struct Api {
    client: reqwest::Client,
    base: String,
    token: String,
    repo: String,
}

impl Api {
    async fn send(&self, method: reqwest::Method, path: &str, body: Option<serde_json::Value>) -> Result<serde_json::Value, String> {
        let url = if path.starts_with("http") { path.to_string() } else { format!("{}/repos/{}/{path}", self.base, self.repo) };
        let mut req = self.client.request(method, &url)
            .bearer_auth(&self.token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "perspica");
        if let Some(b) = body { req = req.json(&b); }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("{status} from {url}: {}", text.chars().take(300).collect::<String>()));
        }
        Ok(serde_json::from_str(&text).unwrap_or(serde_json::Value::Null))
    }

    async fn comments(&self, pr: u64) -> Result<Vec<IssueComment>, String> {
        let mut out = vec![];
        for page in 1..=30 {
            let v = self.send(reqwest::Method::GET, &format!("issues/{pr}/comments?per_page=100&page={page}"), None).await?;
            let items = v.as_array().cloned().unwrap_or_default();
            out.extend(items.iter().map(|c| IssueComment {
                key: format!("c{}", c["id"]),
                user: c["user"]["login"].as_str().unwrap_or_default().to_string(),
                body: c["body"].as_str().unwrap_or_default().to_string(),
                at: c["created_at"].as_str().unwrap_or_default().to_string(),
            }));
            if items.len() < 100 { break; }
        }
        Ok(out)
    }

    /// Reviews with a message: a reviewer can answer the quiz as they approve.
    async fn reviews(&self, pr: u64) -> Result<Vec<IssueComment>, String> {
        let mut out = vec![];
        for page in 1..=10 {
            let v = self.send(reqwest::Method::GET, &format!("pulls/{pr}/reviews?per_page=100&page={page}"), None).await?;
            let items = v.as_array().cloned().unwrap_or_default();
            out.extend(items.iter().filter(|r| r["body"].as_str().is_some_and(|b| !b.trim().is_empty())).map(|r| IssueComment {
                key: format!("r{}", r["id"]),
                user: r["user"]["login"].as_str().unwrap_or_default().to_string(),
                body: r["body"].as_str().unwrap_or_default().to_string(),
                at: r["submitted_at"].as_str().unwrap_or_default().to_string(),
            }));
            if items.len() < 100 { break; }
        }
        Ok(out)
    }
}

/// `perspica github action`: what the workflow runs on each pull request event.
pub fn action() -> Result<(), String> {
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(run_action())
}

async fn run_action() -> Result<(), String> {
    let env = |k: &str| std::env::var(k).map_err(|_| format!("{k} isn't set. This runs in the perspica GitHub workflow (see `perspica github init`)."));
    let api = Api {
        client: reqwest::Client::builder().timeout(std::time::Duration::from_secs(30)).build().map_err(|e| e.to_string())?,
        base: std::env::var("GITHUB_API_URL").unwrap_or_else(|_| "https://api.github.com".into()),
        token: env("GITHUB_TOKEN")?,
        repo: env("GITHUB_REPOSITORY")?,
    };
    let event_name = env("GITHUB_EVENT_NAME")?;
    let event: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(env("GITHUB_EVENT_PATH")?).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    // On a pull request from a fork, these events get a token that can't write. perspica-fork.yml runs when
    // this run finishes, with one that can, and does the work then.
    if matches!(event_name.as_str(), "pull_request" | "pull_request_review") && from_fork(&event["pull_request"], &api.repo) {
        println!("perspica: this pull request is from a fork, so this run can't write to it. The perspica-fork workflow updates it when this run finishes.");
        return Ok(());
    }
    let number = match event_name.as_str() {
        "pull_request" | "pull_request_target" | "pull_request_review" => event["pull_request"]["number"].as_u64(),
        "issue_comment" if !event["issue"]["pull_request"].is_null() => event["issue"]["number"].as_u64(),
        "workflow_run" => relayed_pr(&api, &event).await?,
        _ => None,
    };
    let Some(number) = number else {
        println!("perspica: nothing to do for {event_name} events outside pull requests.");
        return Ok(());
    };
    let pr = api.send(reqwest::Method::GET, &format!("pulls/{number}"), None).await?;
    if event_name == "workflow_run" && !from_fork(&pr, &api.repo) {
        println!("perspica: pull request #{number} isn't from a fork, so the perspica workflow has updated it already.");
        return Ok(());
    }
    let head = pr["head"]["sha"].as_str().unwrap_or_default().to_string();
    let author = pr["user"]["login"].as_str().unwrap_or_default().to_string();
    let files_url = format!("{}/files", pr["html_url"].as_str().unwrap_or_default());
    let mut comments = api.comments(number).await?;
    let stamp = latest_stamp(&comments, &author);

    let say = |text: String| {
        let api = &api;
        async move { api.send(reqwest::Method::POST, &format!("issues/{number}/comments"), Some(serde_json::json!({ "body": text }))).await.map(|_| text) }
    };
    // Quiz answers this event brings that can't be graded get a short note instead.
    if event_name == "issue_comment" && event["action"] == "created" {
        let c = &event["comment"];
        let user = c["user"]["login"].as_str().unwrap_or_default();
        if parse_answers(c["body"].as_str().unwrap_or_default()).is_some() && user != BOT {
            let note = match &stamp {
                None => Some("There's no perspica quiz on this pull request yet."),
                Some(s) if s.quiz.is_empty() => Some("The perspica comment on this pull request has no quiz."),
                Some(_) if user.eq_ignore_ascii_case(&author) => Some("The quiz here is for reviewers. Your own score comes from perspica on your machine when you post."),
                _ => None,
            };
            if let Some(n) = note { say(n.to_string()).await?; }
        }
    }
    // Every answer not graded yet, in replies and reviews, oldest first.
    if let Some(s) = stamp.as_ref().filter(|s| !s.quiz.is_empty()) {
        let id = s.quiz_id();
        let mut sources = comments.clone();
        sources.extend(api.reviews(number).await?);
        let todo: Vec<IssueComment> = ungraded(&sources, &comments, &author, false).into_iter().cloned().collect();
        for src in todo {
            let Some(answers) = parse_answers(&src.body) else { continue };
            let prev = gradings(&comments, &id).into_iter().find(|g| g.user == src.user);
            let already = prev.as_ref().is_some_and(Graded::passed);
            let mut g = grade(prev, &s.quiz, &id, &src.user, &answers);
            g.answered.push(src.key.clone());
            let text = if already { after_passing(&g) } else { reply(&g, &s.quiz, &answers) };
            let text = say(text).await?;
            comments.push(IssueComment { key: String::new(), user: BOT.into(), body: text, at: src.at.clone() });
        }
        // Approving before passing a required quiz is allowed, but the check keeps waiting. Say so.
        if event_name == "pull_request_review" && event["review"]["state"] == "approved" && s.require_quiz {
            let user = event["review"]["user"]["login"].as_str().unwrap_or_default();
            if !gradings(&comments, &id).iter().any(|g| g.user == user && g.passed()) {
                say(approved_early(user)).await?;
            }
        }
    }

    let rules = RepoRules::from_env();
    if rules.author_quiz {
        if let Some(text) = author_note(stamp.as_ref(), &comments, &author, number) {
            let text = say(text).await?;
            comments.push(IssueComment { key: String::new(), user: BOT.into(), body: text, at: String::new() });
        }
    }
    let graded = stamp.as_ref().map(|s| gradings(&comments, &s.quiz_id())).unwrap_or_default();
    // Our own look at the latest commit, when the author's comment doesn't describe it. Only when the
    // workflow checked out the repository (pull request events).
    let own = if stamp.as_ref().is_none_or(|s| s.sha != head) && std::path::Path::new(".git").exists() {
        match review_pr(number, &head, &files_url) {
            Ok(s) => Some(s),
            Err(e) => { eprintln!("perspica: couldn't review the pull request itself: {e}"); None }
        }
    } else {
        None
    };
    let Some(check) = check_run(stamp.as_ref(), &head, &graded, own.as_ref(), number, rules) else {
        println!("perspica: no comment and no review of our own, so no check to update.");
        return Ok(());
    };
    update_check(&api, &head, &check).await?;
    println!("perspica: {} ({})", check.title, check.conclusion.unwrap_or(check.status));
    Ok(())
}

/// Whether a pull request comes from another repository. A fork that's since been deleted counts.
fn from_fork(pr: &serde_json::Value, repo: &str) -> bool {
    pr["head"]["repo"]["full_name"].as_str().is_none_or(|r| !r.eq_ignore_ascii_case(repo))
}

/// For perspica-fork.yml: the open pull request that the perspica run it follows was for. GitHub doesn't
/// say for a fork's run, and on a review it even gives this repository as the head, so this looks for the
/// run's commit among the open pull requests.
async fn relayed_pr(api: &Api, event: &serde_json::Value) -> Result<Option<u64>, String> {
    let mut open = vec![];
    for page in 1..=10 {
        let v = api.send(reqwest::Method::GET, &format!("pulls?state=open&per_page=100&page={page}"), None).await?;
        let items = v.as_array().cloned().unwrap_or_default();
        let full = items.len() == 100;
        open.extend(items);
        if !full { break; }
    }
    let run = &event["workflow_run"];
    Ok(pick_relayed(&open, run["head_sha"].as_str().unwrap_or_default(), run["head_repository"]["full_name"].as_str(), run["head_branch"].as_str()))
}

/// The pull request at the run's commit, or else the one on the run's branch, which has moved on since.
fn pick_relayed(prs: &[serde_json::Value], sha: &str, repo: Option<&str>, branch: Option<&str>) -> Option<u64> {
    prs.iter().find(|p| !sha.is_empty() && p["head"]["sha"] == sha)
        .or_else(|| prs.iter().find(|p| repo.is_some() && p["head"]["repo"]["full_name"].as_str() == repo && p["head"]["ref"].as_str() == branch))
        .and_then(|p| p["number"].as_u64())
}

/// perspica's structural review of the PR, run by this same binary. It reads the code and runs none of it.
fn review_pr(number: u64, head: &str, files_url: &str) -> Result<Stamp, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let out = Command::new(exe).args(["--pr", &number.to_string(), "--json", "--no-sessions"]).env("NO_COLOR", "1").output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let multi: MultiFileResult = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    Ok(stamp(&multi, &PostSettings { concerns: false, lessons: false, quiz_score: false, ask_quiz: false, require_quiz: false }, Score::default(), head, files_url))
}

/// The summary as a check run, then the gate as a commit status that links to it.
async fn update_check(api: &Api, head: &str, check: &CheckRun) -> Result<(), String> {
    let annotations: Vec<serde_json::Value> = check.annotations.iter().map(|a| serde_json::json!({
        "path": a.path, "start_line": a.line, "end_line": a.line, "annotation_level": "warning", "title": a.title, "message": a.message,
    })).collect();
    // A new run each time: it lands with this run's checks, and its line notes don't pile up on an old one.
    let mut body = serde_json::json!({ "name": REVIEW_CHECK, "head_sha": head, "status": check.status, "output": { "title": check.title, "summary": check.summary } });
    if let Some(c) = check.conclusion { body["conclusion"] = c.into(); }
    if !annotations.is_empty() { body["output"]["annotations"] = annotations.into(); }
    let run = api.send(reqwest::Method::POST, "check-runs", Some(body)).await?;
    let status = serde_json::json!({
        "state": if check.status == "completed" { "success" } else { "pending" },
        "context": CHECK,
        "description": status_description(&check.title),
        "target_url": run["html_url"],
    });
    api.send(reqwest::Method::POST, &format!("statuses/{head}"), Some(status)).await?;
    Ok(())
}

/// A commit status's description holds 140 characters.
fn status_description(title: &str) -> String {
    if title.chars().count() <= 140 { return title.to_string(); }
    format!("{}…", title.chars().take(139).collect::<String>().trim_end())
}

// --- Setting up the Action ---

/// What reviews pull requests and grades the quiz, in `.github/workflows/perspica.yml`.
pub fn workflow(author_quiz: bool) -> String {
    let v = env!("CARGO_PKG_VERSION");
    format!(r#"# perspica: a summary check on every pull request, and the reviewer quiz when an author asks for one.
# Written by `perspica github init`, with perspica-fork.yml.
name: perspica
on:
  pull_request:
    types: [opened, synchronize, reopened]
  issue_comment:
    types: [created, edited]
  # Reviewers can answer the quiz as they approve.
  pull_request_review:
    types: [submitted]
permissions:
  contents: read
  # Replies to quiz answers. Commenting on a pull request needs this, not just issues: write.
  pull-requests: write
  issues: write
  checks: write
  # The perspica status, which a branch rule can require.
  statuses: write
concurrency:
  group: perspica-${{{{ github.event.pull_request.number || github.event.issue.number }}}}
jobs:
  update:
    # Comments only matter on pull requests: perspica's own, and quiz answers.
    if: >-
      github.event_name == 'pull_request' || github.event_name == 'pull_request_review' ||
      (github.event.issue.pull_request && (contains(github.event.comment.body, 'perspica:data') || contains(github.event.comment.body, '/quiz')))
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      # Installs perspica {v} and updates the check. It reads the pull request's code but never runs it.
      - uses: sshah03/perspica@v{v}
        with:
          # "true": the check waits until the pull request's author has answered every question in
          # perspica's quiz right. They can retake it. Make the check required to block merging until then.
          require-author-quiz: "{author_quiz}"
"#)
}

/// What updates the check on pull requests from forks, in `.github/workflows/perspica-fork.yml`.
pub fn fork_workflow(author_quiz: bool) -> String {
    let v = env!("CARGO_PKG_VERSION");
    format!(r#"# perspica: the check on pull requests from forks.
# Written by `perspica github init`, with perspica.yml.
#
# On a pull request from a fork, GitHub gives perspica.yml a token that can't write, so it can't update
# the check. This runs when perspica.yml finishes, from your default branch, with a token that can. It
# reads the pull request through GitHub's API and runs none of its code.
name: perspica-fork
on:
  workflow_run:
    workflows: [perspica]
    types: [completed]
permissions:
  contents: read
  pull-requests: write
  issues: write
  checks: write
  statuses: write
concurrency:
  group: perspica-fork-${{{{ github.event.workflow_run.head_repository.full_name }}}}-${{{{ github.event.workflow_run.head_branch }}}}
jobs:
  update:
    # Only for a fork's pull request, which is when GitHub lists no pull request for the run. Otherwise
    # perspica.yml has done it already, and this is skipped.
    if: >-
      toJSON(github.event.workflow_run.pull_requests) == '[]' &&
      (github.event.workflow_run.event == 'pull_request' || github.event.workflow_run.event == 'pull_request_review')
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: sshah03/perspica@v{v}
        with:
          # Keep this the same as in perspica.yml.
          require-author-quiz: "{author_quiz}"
"#)
}

/// `perspica github <command>`.
pub fn cli(args: &[String]) {
    match args.first().map(String::as_str) {
        Some("action") => {
            if let Err(e) = action() {
                eprintln!("perspica: {e}");
                std::process::exit(1);
            }
        }
        Some("init") if args[1..].iter().all(|a| a == "--require-author-quiz") => init(args.len() > 1),
        _ => {
            eprintln!("Usage: perspica github init     add the perspica check to this repository");
            eprintln!("         --require-author-quiz  and have it wait until a PR's author has the whole quiz right");
            eprintln!("       perspica github action   what that check runs (in GitHub Actions only)");
            std::process::exit(if args.is_empty() { 0 } else { 1 });
        }
    }
}

fn init(author_quiz: bool) {
    let Some(root) = crate::git::repo_root() else {
        eprintln!("perspica: run this inside the repository");
        std::process::exit(1);
    };
    for (name, text) in [("perspica.yml", workflow(author_quiz)), ("perspica-fork.yml", fork_workflow(author_quiz))] {
        let path = root.join(".github/workflows").join(name);
        let before = std::fs::read_to_string(&path).ok();
        if before.as_deref() == Some(text.as_str()) {
            println!(".github/workflows/{name} is already up to date.");
            continue;
        }
        if let Err(e) = std::fs::create_dir_all(path.parent().expect("has a parent")).and_then(|_| std::fs::write(&path, &text)) {
            eprintln!("perspica: couldn't write {}: {e}", path.display());
            std::process::exit(1);
        }
        println!("{} .github/workflows/{name}.", if before.is_some() { "Updated" } else { "Wrote" });
    }
    let settings = crate::git::repo_identity().and_then(|(_, url)| url).map(|u| format!("{u}/settings/branches")).unwrap_or_else(|| "the repository's Settings, under Branches".into());
    println!("
Next:
  1. Commit both and merge them into your default branch. Pull requests get the check from there.
  2. Post from your machine with `perspica --pr <number> --post`, or Post in the viewer.

Every pull request then gets a perspica check with a summary. perspica-fork.yml is what updates it
on pull requests from forks. When an author asks reviewers to take the quiz, the check waits until
one passes. To keep a pull request from merging until then, make `{CHECK}` a required check in
{settings}.");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn question(text: &str, answer: usize) -> learn::Question {
        learn::Question { question: text.into(), choices: vec!["one".into(), "two".into(), "three".into()], answer, explanation: format!("Because {answer}.") }
    }

    fn sample() -> Stamp {
        Stamp {
            v: 1, sha: "abcdef1234567890".into(), version: "0.5.0".into(), files_url: "https://github.com/o/r/pull/7/files".into(), files: 4, changed_lines: 1326, mechanical_lines: 218, test_lines: 300, start: Some((Span { name: "run".into(), path: "src/a.rs".into(), start: 10, end: 10, old: false }, 3)), skim: vec!["Cargo.lock".into()], large: vec![],
            summary: Some("Adds a Decisions tab.".into()),
            groups: vec![
                StampGroup { label: "Session detection".into(), risk: Some("medium".into()), note: Some("Check read-only sessions".into()),
                    spans: vec![Span { name: "detect".into(), path: "src/a.rs".into(), start: 10, end: 20, old: false }, Span { name: "old_reader".into(), path: "src/b.rs".into(), start: 4, end: 4, old: true }] },
                StampGroup { label: "Viewer tab".into(), risk: Some("low".into()), note: None, spans: vec![] },
            ],
            interface: vec![],
            concerns: vec!["`defines()` matches substrings.".into()],
            names: vec![("defines()".into(), Span { path: "src/a.rs".into(), start: 12, end: 14, ..Default::default() })],
            lessons: vec![StampLesson { title: "Trace budget".into(), tldr: "Trims oldest first.".into(), in_this_change: "`fit` drops events.".into(),
                sources: vec![learn::Source { title: "Rust book".into(), url: "https://doc.rust-lang.org/book/".into() }] }],
            quiz: vec![question("What does `fit` drop -- first?", 1), question("Why?", 0)],
            ask_quiz: true,
            require_quiz: true,
            author_score: Some((2, 2)),
            author_latest: None,
            learn_nothing: false,
            annotations: vec![Annotation { path: "src/c.rs".into(), line: 3, title: "`foo` was removed".into(), message: "still called here".into(), in_diff: false }],
            left_out: 0,
        }
    }

    #[test]
    fn the_comment_carries_its_data_safely() {
        let s = sample();
        let c = comment(&s, true);
        assert!(c.starts_with(MARK));
        let data_line = c.lines().find(|l| l.starts_with(DATA)).unwrap();
        // Nothing in the data can end the HTML comment early, even text with `--` or `-->` in it.
        assert_eq!(data_line.matches("-->").count(), 1);
        assert!(!data_line[DATA.len()..data_line.len() - 4].contains('-'));
        let back: Stamp = decode(&c, DATA).unwrap();
        assert_eq!(back.quiz[0].question, "What does `fit` drop -- first?");
        assert_eq!(back.sha, s.sha);
        assert!(c.contains("**perspica** · 2 changes to review, 1 worth a careful look · 218 of 1,326 changed lines are mechanical · 1 place may need updating"));
        assert!(!c.contains("**Start with**"), "the groups are already in order");
        let mut plain = sample();
        plain.groups.clear();
        let c2 = render(&plain, true);
        let start = c2.lines().find(|l| l.starts_with("**Start with** ")).unwrap();
        assert!(start.starts_with("**Start with** [`run`](https://github.com/o/r/pull/7/files#diff-"), "{start}");
        assert!(start.ends_with("R10 \"src/a.rs\"). It leads to 3 more changed functions."), "{start}");
        assert!(c.contains("**Quiz required.**"));
        let top = c.lines().find(|l| l.starts_with("**Quiz required.**")).unwrap();
        assert!(top.contains("reply to this pull request with `/quiz` and your answers, like `/quiz 1a 2b`"), "the ask says how: {top}");
        assert!(c.contains("It covers the whole pull request, up to abcdef1."), "the commit marks how far the review goes, not what it's about");
        assert!(c.contains("![The author took the quiz: 2 of 2 right first try](https://img.shields.io/badge/author%27s%20quiz%20results-2%20of%202%20right%20first%20try-2ea44f)"), "{c}");
        assert!(c.contains("/quiz 1a 2b"), "graded quizzes ask for a reply");
        assert!(!c.contains("<summary>Answer</summary>"), "and don't show the answers");
        let p = preview(&s, true);
        assert!(!p.contains(DATA) && !p.contains(MARK));
    }

    #[test]
    fn without_the_action_answers_are_folded_under_each_question() {
        let mut s = sample();
        s.ask_quiz = false;
        s.require_quiz = false;
        let c = comment(&s, false);
        assert_eq!(c.matches("<summary>Answer</summary>").count(), 2);
        assert!(c.contains("Quiz, optional (2 questions)") && !c.contains("/quiz 1a"));
    }

    #[test]
    fn long_comments_fit_on_github() {
        let mut s = sample();
        s.concerns = (0..400).map(|i| format!("concern {i} {}", "x".repeat(200))).collect();
        s.lessons = (0..20).map(|i| StampLesson { title: format!("L{i}"), tldr: "t".repeat(300), in_this_change: "y".repeat(3000), sources: vec![] }).collect();
        let c = comment(&s, true);
        assert!(c.len() <= MAX_COMMENT, "{}", c.len());
        assert!(decode::<Stamp>(&c, DATA).is_some(), "the data survives trimming");
    }

    #[test]
    fn nothing_from_the_sessions_goes_in() {
        let prompt = "only have the one that's clicked showing";
        let multi: MultiFileResult = serde_json::from_value(serde_json::json!({
            "version": "0", "files": [], "results": [], "cross_file": serde_json::to_value(perspica_core::cross_file::CrossFileManifest::default()).unwrap(),
            "source": { "label": "PR #1", "sessions": { "sessions": [], "requirements": [{ "id": "R1", "session": "s", "timestamp": "t", "text": prompt }] } },
            "intent_groups": [{ "label": "Decisions tab", "entry_ids": [1], "risk": "medium", "origin": "requested", "requirement": { "id": "R1", "quote": prompt } }],
            "summary": "A summary. Tabs now only have the one that's clicked showing.", "concerns": ["R1 has no test.", "`open` is never closed."],
            "decisions": { "provider": "p", "model": "m", "saved_at": 0, "seconds": 0, "events": 1, "topics": [{ "id": "t1", "title": prompt, "summary": prompt, "decisions": [], "timeline": [], "open": [] }] },
        })).unwrap();
        let s = stamp(&multi, &PostSettings { concerns: true, ..Default::default() }, Score::default(), "abc", "");
        let c = comment(&s, true);
        assert!(c.contains("Decisions tab") && c.contains("A summary.") && c.contains("is never closed"));
        assert!(!c.contains("clicked showing") && !c.contains("requested") && !c.contains("R1"), "{c}");
        assert_eq!(s.left_out, 2, "the quoting sentence and the concern naming R1");
    }

    #[test]
    fn sections_link_into_the_pull_request() {
        let s = sample();
        let c = comment(&s, true);
        let hash = "bdfc5619650b795d1ffec5e8af3154a9a4b1833e5ed458694907d33709d12825";
        assert!(c.contains(&format!("a.rs: [`detect`](https://github.com/o/r/pull/7/files#diff-{hash}R10-R20 \"src/a.rs\") · b.rs: [`old_reader`](")), "{c}");
        assert!(c.contains("L4 \"src/b.rs\")"), "removed lines link to the old side");
        assert!(c.contains("Adds a Decisions tab."), "the summary is at the top");
        assert!(c.contains("<summary>What this changes (2)</summary>") && !c.contains("Reading order"));
        assert!(c.contains(&format!("[`defines()`](https://github.com/o/r/pull/7/files#diff-{hash}R12-R14) matches substrings.")), "{c}");
        assert!(c.contains("[src/c.rs:3](https://github.com/o/r/blob/abcdef1234567890/src/c.rs#L3)"), "a line outside the diff links to the file");
        assert!(c.contains("Read more: [Rust book](https://doc.rust-lang.org/book/)"));
        assert!(c.contains("<summary>Safe to skim (1)</summary>"));
        let mut big = s.clone();
        big.large = vec!["src/a.rs".into()];
        assert!(comment(&big, true).contains("[`detect`](https://github.com/o/r/blob/abcdef1234567890/src/a.rs#L10-L20 \"src/a.rs\")"), "a folded diff links to the file");
        assert!(!preview(&s, true).contains("`fit` drops events"), "the comment keeps lessons to one line");
        let check = check_run(Some(&s), &s.sha, &[], None, 7, RepoRules::default()).unwrap();
        assert!(check.summary.contains("### What this changes (2)") && check.summary.contains("`fit` drops events"));
    }

    #[test]
    fn without_analyze_the_interface_changes_stand_in() {
        let mut s = sample();
        s.groups.clear();
        s.interface = vec![Item { title: "`parse`: added param `strict`".into(), span: Some(Span { path: "src/a.rs".into(), start: 5, end: 5, ..Default::default() }) }];
        let c = comment(&s, true);
        assert!(c.contains("<summary>Signatures, renames and removals (1)</summary>"));
        assert!(c.contains("- `parse`: added param `strict` ([a.rs L5]("), "{c}");
    }

    #[test]
    fn quiz_replies_parse() {
        assert_eq!(parse_answers("/quiz 1a 2C, 3.b 4)a"), Some(vec![(0, 0), (1, 2), (2, 1), (3, 0)]));
        assert_eq!(parse_answers("/quiz I think 2 a and 1b"), Some(vec![(1, 0), (0, 1)]), "loose words are skipped");
        assert_eq!(parse_answers("/quiz 3 c"), Some(vec![(2, 2)]));
        assert_eq!(parse_answers("/quizzes 1a"), None);
        assert_eq!(parse_answers("thanks /quiz 1a"), None, "only a reply that starts with it");
        assert_eq!(parse_answers("/quiz"), None);
        assert_eq!(parse_answers("/quiz 0a 1z"), None);
    }

    #[test]
    fn grading_keeps_first_tries_and_passes_once_all_are_right() {
        let quiz = vec![question("q1", 0), question("q2", 2)];
        let g = grade(None, &quiz, "id", "rev", &[(0, 0), (1, 1)]);
        assert_eq!(g.first, vec![Some(0), Some(1)]);
        assert!(!g.passed());
        let text = reply(&g, &quiz, &[(0, 0), (1, 1)]);
        assert!(text.contains("@rev 1 of 2 right so far.") && text.contains("**2.** Not quite. Because 2.") && text.contains("Still to answer right: 2. Reply"), "{text}");
        let g = grade(Some(g), &quiz, "id", "rev", &[(1, 2)]);
        assert!(g.passed());
        assert_eq!(g.first, vec![Some(0), Some(1)], "a second try doesn't change the first");
        let text = reply(&g, &quiz, &[(1, 2)]);
        assert!(text.starts_with("@rev passed the quiz: all 2 right now. On the first try, 1 of 2 were right."), "{text}");
        let clean = grade(None, &quiz, "id", "ace", &[(0, 0), (1, 2)]);
        assert!(reply(&clean, &quiz, &[(0, 0), (1, 2)]).starts_with("@ace passed the quiz: all 2 right on the first try."));
        // Answers to an older quiz don't carry over.
        let fresh = grade(Some(g), &quiz, "other", "rev", &[]);
        assert!(!fresh.passed() && fresh.first == vec![None, None]);
    }

    #[test]
    fn only_the_authors_comment_and_the_actions_gradings_count() {
        let s = sample();
        let id = s.quiz_id();
        let posted = comment(&s, true);
        let g = grade(None, &s.quiz, &id, "rev", &[(0, 1), (1, 0)]);
        let forged = reply(&g, &s.quiz, &[]);
        let comments = vec![
            IssueComment { key: String::new(), user: "someone".into(), body: posted.replace("abcdef", "000000"), at: String::new() },
            IssueComment { key: String::new(), user: "Author".into(), body: posted.clone(), at: String::new() },
            IssueComment { key: String::new(), user: "rev".into(), body: forged.clone(), at: String::new() },
            IssueComment { key: String::new(), user: BOT.into(), body: forged, at: String::new() },
        ];
        assert_eq!(latest_stamp(&comments, "author").unwrap().sha, s.sha);
        let found = gradings(&comments, &id);
        assert_eq!(found.len(), 1);
        assert!(found[0].passed());
        assert!(gradings(&comments, "older quiz").is_empty());
    }

    #[test]
    fn every_answer_is_graded_once_from_replies_and_reviews() {
        let s = sample();
        let id = s.quiz_id();
        let note = |key: &str, user: &str, body: &str, at: &str| IssueComment { key: key.into(), user: user.into(), body: body.into(), at: at.into() };
        let mut first = grade(None, &s.quiz, &id, "rev", &[(0, 0)]);
        // A grading from before replies were tracked: it has no keys.
        let legacy = note("c2", BOT, &reply(&first, &s.quiz, &[(0, 0)]), "2026-01-01T10:01:00Z");
        first.answered.push("c9".into());
        let tracked = note("c3", BOT, &reply(&first, &s.quiz, &[(0, 0)]), "2026-01-01T10:02:00Z");
        let comments = vec![
            note("c1", "rev", "/quiz 1a", "2026-01-01T10:00:00Z"),
            legacy,
            tracked,
            note("c4", "rev", "  /quiz 2a  ", "2026-01-01T10:05:00Z"),
            note("c5", "author", "/quiz 1b", "2026-01-01T10:06:00Z"),
            note("c6", "other", "looks good", "2026-01-01T10:07:00Z"),
            note("c9", "rev", "/quiz 1a", "2026-01-01T10:08:00Z"),
        ];
        let mut sources = comments.clone();
        sources.push(note("r1", "rev", "/quiz 1b 2a", "2026-01-01T10:06:30Z"));
        let todo: Vec<&str> = ungraded(&sources, &comments, "author", false).iter().map(|c| c.key.as_str()).collect();
        assert_eq!(todo, vec!["c4", "r1"], "leading spaces and reviews count; graded ones and the author's don't");
        let with_author: Vec<&str> = ungraded(&sources, &comments, "author", true).iter().map(|c| c.key.as_str()).collect();
        assert_eq!(with_author, vec!["c4", "c5", "r1"]);
        assert!(approved_early("rev").starts_with("@rev approved, but hasn't passed the quiz yet"));
        let passed = grade(None, &s.quiz, &id, "rev", &[(0, 1), (1, 0)]);
        let later = after_passing(&passed);
        assert!(later.starts_with("@rev already passed the quiz, so these answers don't change anything."));
        assert_eq!(decode::<Graded>(&later, GRADED).unwrap().user, "rev", "it still records the reply as graded");
    }

    #[test]
    fn the_check_waits_on_a_requested_quiz() {
        let s = sample();
        let waiting = check_run(Some(&s), &s.sha, &[], None, 7, RepoRules::default()).unwrap();
        assert_eq!((waiting.status, waiting.conclusion), ("in_progress", None));
        assert!(waiting.title.starts_with("Waiting on a reviewer's quiz · Author's quiz results 2/2 · 2 changes"), "{}", waiting.title);
        assert_eq!(waiting.annotations.len(), 1);
        let g = grade(None, &s.quiz, &s.quiz_id(), "rev", &[(0, 1), (1, 0)]);
        let done = check_run(Some(&s), &s.sha, &[g], None, 7, RepoRules::default()).unwrap();
        assert_eq!((done.status, done.conclusion), ("completed", Some("success")));
        assert!(done.title.starts_with("Quiz passed by rev"));
        assert!(done.summary.contains("- rev: passed, all on the first try"), "{}", done.summary);

        let mut optional = s.clone();
        optional.require_quiz = false;
        let plain = check_run(Some(&optional), &s.sha, &[], None, 7, RepoRules::default()).unwrap();
        assert_eq!((plain.status, plain.conclusion), ("completed", Some("success")), "a suggested quiz never holds the check");
        let g = grade(None, &s.quiz, &s.quiz_id(), "rev", &[(0, 1), (1, 0)]);
        let passed = check_run(Some(&optional), &s.sha, &[g], None, 7, RepoRules::default()).unwrap();
        assert_eq!(passed.conclusion, Some("success"));
        assert!(passed.title.starts_with("Quiz passed by rev · Author's quiz results 2/2 · "), "{}", passed.title);
        assert!(comment(&optional, true).contains("**Quiz suggested.**"));
    }

    #[test]
    fn an_older_comment_is_marked_and_its_lines_left_out() {
        let s = sample();
        let c = check_run(Some(&s), "fffffff", &[], None, 7, RepoRules::default()).unwrap();
        assert!(c.summary.contains("The author posted this when the pull request went up to abcdef1."));
        assert!(c.annotations.is_empty(), "line numbers from another commit would point at the wrong lines");
        let own = Stamp { sha: "fffffff".into(), files: 5, changed_lines: 10, annotations: vec![Annotation { path: "b.rs".into(), line: 9, ..Default::default() }], ..Default::default() };
        let c = check_run(Some(&s), "fffffff", &[], Some(&own), 7, RepoRules::default()).unwrap();
        assert_eq!(c.annotations[0].path, "b.rs");
    }

    #[test]
    fn without_a_comment_the_check_is_perspicas_own_review() {
        assert!(check_run(None, "h", &[], None, 7, RepoRules::default()).is_none());
        let own = Stamp { sha: "h".into(), files: 3, changed_lines: 40, mechanical_lines: 12, ..Default::default() };
        let c = check_run(None, "h", &[], Some(&own), 7, RepoRules::default()).unwrap();
        assert_eq!(c.conclusion, Some("success"), "a required check that only informs mustn't block");
        assert_eq!(c.title, "Nothing to flag · 3 files changed · 12 of 40 changed lines are mechanical");
        assert!(c.summary.contains("Nothing to flag."));
        assert!(c.summary.contains("perspica --pr 7 --post"));
        assert!(c.summary.contains("3 files changed. 12 of 40 changed lines are mechanical (formatting, renames, moved code), and 0 are tests."), "{}", c.summary);

        let flagged = Stamp { annotations: vec![Annotation { path: "b.rs".into(), line: 9, ..Default::default() }; 2], ..own };
        let c = check_run(None, "h", &[], Some(&flagged), 7, RepoRules::default()).unwrap();
        assert_eq!(c.title, "2 places may need updating · 3 files changed · 12 of 40 changed lines are mechanical");
        assert!(!c.summary.contains("Nothing to flag"));
    }

    #[test]
    fn the_authors_score_counts_first_answers_on_written_lessons() {
        let learn: learn::Learn = serde_json::from_value(serde_json::json!({
            "provider": "p", "model": "m", "saved_at": 0,
            "concepts": [
                { "id": "c1", "title": "A", "kind": "k", "why_here": "", "lesson": { "model": "m", "saved_at": 0, "explanation": "", "quiz": [
                    { "question": "q1", "choices": ["x", "y"], "answer": 1 }, { "question": "q2", "choices": ["x", "y"], "answer": 0 } ] } },
                { "id": "c2", "title": "B", "kind": "k", "why_here": "" },
            ],
        })).unwrap();
        let a = |q: &str, choice| QuizAnswer { concept: "c1|A".into(), question: q.into(), choice };
        assert_eq!(author_score(Some(&learn), &[a("q1", 1)]), Score { right: 1, answered: 1, total: 2, latest: 1, tries: 1 });
        let done = author_score(Some(&learn), &[a("q1", 1), a("q2", 1), a("old question", 0)]);
        assert_eq!(done, Score { right: 1, answered: 2, total: 2, latest: 1, tries: 1 });
        assert!(done.complete());
    }

    #[test]
    fn retakes_count_toward_the_author_rule_and_show_on_the_badge() {
        let learn: learn::Learn = serde_json::from_value(serde_json::json!({
            "provider": "p", "model": "m", "saved_at": 0,
            "concepts": [{ "id": "c1", "title": "A", "kind": "k", "why_here": "", "lesson": { "model": "m", "saved_at": 0, "explanation": "", "quiz": [
                { "question": "q1", "choices": ["x", "y"], "answer": 1 }, { "question": "q2", "choices": ["x", "y"], "answer": 0 } ] } }],
        })).unwrap();
        let a = |q: &str, choice| QuizAnswer { concept: "c1|A".into(), question: q.into(), choice };
        // q2 wrong, then retaken right.
        let score = author_score(Some(&learn), &[a("q1", 1), a("q2", 1), a("q1", 1), a("q2", 0)]);
        assert_eq!(score, Score { right: 1, answered: 2, total: 2, latest: 2, tries: 2 });
        assert!(score.passed());

        let mut s = sample();
        s.author_score = Some((1, 2));
        s.author_latest = Some((2, 2));
        let c = comment(&s, true);
        assert!(c.contains("![The author took the quiz: 2 of 2 right on try 2, 1 of 2 the first time](https://img.shields.io/badge/author%27s%20quiz%20results-2%20of%202%20right%20on%20try%202-2ea44f)"), "{c}");

        let rule = RepoRules { author_quiz: true };
        s.require_quiz = false;
        let ok = check_run(Some(&s), &s.sha, &[], None, 7, rule).unwrap();
        assert_eq!((ok.status, ok.conclusion), ("completed", Some("success")), "a retake that gets them all right passes");
        assert!(ok.title.starts_with("Author's quiz results 2/2 (try 2) · "), "{}", ok.title);

        s.author_latest = Some((1, 3));
        let waiting = check_run(Some(&s), &s.sha, &[], None, 7, rule).unwrap();
        assert_eq!((waiting.status, waiting.conclusion), ("in_progress", None));
        assert!(waiting.title.starts_with("Waiting on the author's quiz · "));
        assert!(waiting.summary.contains("The author has 1 of 2 right. In perspica's Learn tab, Start over"), "{}", waiting.summary);

        s.require_quiz = true;
        let both = check_run(Some(&s), &s.sha, &[], None, 7, rule).unwrap();
        assert!(both.title.starts_with("Waiting on the author's quiz and a reviewer's"));

        let off = check_run(Some(&s), &s.sha, &[grade(None, &s.quiz, &s.quiz_id(), "rev", &[(0, 1), (1, 0)])], None, 7, RepoRules::default()).unwrap();
        assert_eq!(off.conclusion, Some("success"), "with the rule off, the author's score never holds the check");

        let mut nothing = sample();
        nothing.author_score = None;
        nothing.require_quiz = false;
        assert_eq!(check_run(Some(&nothing), &nothing.sha, &[], None, 7, rule).unwrap().status, "in_progress", "no score yet: waiting");
        nothing.learn_nothing = true;
        assert_eq!(check_run(Some(&nothing), &nothing.sha, &[], None, 7, rule).unwrap().conclusion, Some("success"), "nothing to learn: nothing to wait for");

        let own = Stamp { sha: "h".into(), files: 1, ..Default::default() };
        let none = check_run(None, "h", &[], Some(&own), 7, rule).unwrap();
        assert_eq!(none.status, "in_progress", "without the author's comment there's no quiz to pass");
        assert!(none.summary.contains("perspica --pr 7 --web"));
    }

    #[test]
    fn the_author_hears_where_they_stand_once_per_change() {
        let mut s = sample();
        s.author_score = Some((1, 2));
        let bot = |body: String| IssueComment { key: String::new(), user: BOT.into(), body, at: String::new() };
        let short = author_note(Some(&s), &[], "ana", 6).unwrap();
        assert!(short.starts_with("@ana This repo needs a pull request's author to answer every question in perspica's quiz right before it merges. You have 1 of 2 right, so the perspica check is waiting."), "{short}");
        assert!(author_note(Some(&s), &[bot(short.clone())], "ana", 6).is_none(), "the same thing isn't said twice");
        s.author_latest = Some((2, 2));
        let passed = author_note(Some(&s), &[bot(short)], "ana", 6).unwrap();
        assert!(passed.starts_with("@ana All 2 right now, so the perspica check passes."));
        assert!(author_note(Some(&s), &[], "ana", 6).is_none(), "passing on the first post needs no reply");
        let none = author_note(None, &[], "ana", 6).unwrap();
        assert!(none.contains("run `perspica --pr 6 --web`"));
        s.author_score = None;
        s.author_latest = None;
        assert!(author_note(Some(&s), &[], "ana", 6).unwrap().contains("has no quiz score yet"));
    }

    #[test]
    fn forks_are_left_to_the_relay() {
        let pr = |head: serde_json::Value| serde_json::json!({ "number": 3, "head": { "repo": head } });
        assert!(!from_fork(&pr(serde_json::json!({ "full_name": "Owner/Repo" })), "owner/repo"));
        assert!(from_fork(&pr(serde_json::json!({ "full_name": "someone/repo" })), "owner/repo"));
        assert!(from_fork(&pr(serde_json::Value::Null), "owner/repo"), "a deleted fork");
        let head = |sha: &str, repo: &str, branch: &str| serde_json::json!({ "sha": sha, "ref": branch, "repo": { "full_name": repo } });
        let prs = vec![
            serde_json::json!({ "number": 9, "head": head("new", "someone/repo", "fix") }),
            serde_json::json!({ "number": 4, "head": head("old", "other/repo", "main") }),
        ];
        assert_eq!(pick_relayed(&prs, "old", Some("owner/repo"), Some("main")), Some(4), "a review's run names this repo as the head");
        assert_eq!(pick_relayed(&prs, "gone", Some("someone/repo"), Some("fix")), Some(9), "the branch moved on since the run");
        assert_eq!(pick_relayed(&prs, "gone", Some("owner/repo"), Some("fix")), None);
        assert_eq!(pick_relayed(&[], "old", None, None), None);
    }

    #[test]
    fn the_workflow_pins_this_version() {
        let v = env!("CARGO_PKG_VERSION");
        let w = workflow(false);
        assert!(w.contains(&format!("uses: sshah03/perspica@v{v}")));
        // GitHub blocks pull_request_target on public repos by default, so a run would fail before it starts.
        assert!(w.contains("  pull_request:\n") && !w.contains("pull_request_target") && w.contains("pull_request_review:"));
        let f = fork_workflow(false);
        assert!(f.contains(&format!("uses: sshah03/perspica@v{v}")) && f.contains("workflows: [perspica]") && w.contains("\nname: perspica\n"),
            "perspica-fork.yml follows perspica.yml by its name");
        assert!(f.contains("statuses: write") && f.contains("checks: write"));
        assert!(!requires_author_quiz(&f) && requires_author_quiz(&fork_workflow(true)));
        assert!(w.contains("pull-requests: write"), "the Action replies to quiz answers on the pull request");
        assert!(w.contains("statuses: write"), "the gate is a commit status");
        assert_eq!(status_description(&"x".repeat(200)).chars().count(), 140);
        assert!(w.contains("contains(github.event.comment.body, '/quiz')") && !w.contains("startsWith"), "a reply with spaces before /quiz still runs it");
        assert!(w.contains("require-author-quiz: \"false\""), "the rule is there to find, and off");
        assert!(!requires_author_quiz(&w) && requires_author_quiz(&workflow(true)));
        assert!(requires_author_quiz("          PERSPICA_REQUIRE_AUTHOR_QUIZ: \"true\""), "workflows written by 0.5.0 still count");
        assert!(!requires_author_quiz("# require-author-quiz: \"true\""), "a commented-out line doesn't count");

        // The action at the repository root is what that workflow runs.
        let a = include_str!("../../../action.yml");
        assert!(a.contains(&format!("PERSPICA_VERSION: \"{v}\"")), "action.yml installs the release it ships with");
        assert!(a.contains("${{ github.token }}") && a.contains("content=eyes"));
        assert!(a.contains("github.event.action == 'created' && github.event.comment.user.type != 'Bot'"), "edits and the bot's own replies get no 👀");
        assert!(a.contains("PERSPICA_REQUIRE_AUTHOR_QUIZ: ${{ inputs.require-author-quiz }}"));
        assert!(!a.contains("ref: ${{ github.event.pull_request.head"), "never checks out the PR's code as the workspace");
        // So do the workflows in the docs that people can copy.
        let docs = include_str!("../../../docs/github.md");
        assert_eq!(docs.matches(&format!("uses: sshah03/perspica@v{v}")).count(), 2, "the workflows in docs/github.md name this release");
    }
}
