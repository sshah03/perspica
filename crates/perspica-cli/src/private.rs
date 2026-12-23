//! Keeps the user's agent sessions out of anything shared. The model reads the user's own prompts while it
//! writes the analysis and the lessons, and it's told never to quote or mention them. This checks that it
//! didn't. A sentence that quotes a prompt or talks about what the user asked for is left out of a PR comment
//! or an exported page.

use std::cell::Cell;
use std::collections::HashSet;

use crate::{github, MultiFileResult};

/// How many words in a row count as a quote.
const QUOTE_WORDS: usize = 5;

/// Phrases that only come up when text talks about the user's requests or the session behind the change.
/// Matched on lowercase words separated by single spaces.
const MENTIONS: &[&str] = &[
    "the user asked", "the user wanted", "the user requested", "the user said", "the user explicitly",
    "the user's request", "the user's requirement", "the user's prompt", "the user's message", "the user's instructions",
    "the developer asked", "the developer requested", "the developer's request",
    "you asked", "your request", "your prompt", "as requested", "as you requested", "unrequested",
    "not requested", "wasn't requested", "never requested", "nobody asked", "no one asked",
    "didn't ask for", "did not ask for", "never asked for", "wasn't asked for", "was not asked for",
    "agent session", "coding session", "claude code session", "codex session",
    "the coding agent", "the agent decided", "the agent chose", "on its own initiative",
];

/// Words too common to make five in a row a quote.
const COMMON: &[&str] = &[
    "a", "an", "the", "and", "or", "but", "if", "then", "so", "to", "of", "in", "on", "at", "for", "with", "by",
    "from", "as", "is", "are", "was", "were", "be", "been", "it", "its", "this", "that", "these", "those", "not",
    "no", "do", "does", "did", "can", "should", "would", "will", "we", "i", "you", "they", "when", "what", "which",
];

/// What counts as private for one result: runs of words from the user's prompts that aren't also in the code,
/// the PR title or the author's description, the prompts' ids (R1, R2…), and talk about requests and sessions,
/// unless the project itself talks that way (a tool that reads agent sessions says "agent session" a lot).
pub struct Private {
    quotes: HashSet<String>,
    /// The phrases from MENTIONS that the code and the PR's own text don't use.
    mentions: Vec<&'static str>,
    ids: HashSet<String>,
    dropped: Cell<usize>,
}

fn words(text: &str) -> Vec<String> {
    text.replace(['\u{2018}', '\u{2019}'], "'")
        .to_lowercase()
        .split(|c: char| !(c.is_alphanumeric() || c == '\''))
        .map(|w| w.trim_matches('\''))
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

impl Private {
    pub fn of(multi: &MultiFileResult) -> Self {
        let public: Vec<&str> = multi.files.iter().flat_map(|f| [f.old_source.as_str(), f.new_source.as_str()])
            .chain(multi.source.pr_title.as_deref())
            .chain(multi.source.author_context.as_deref())
            .collect();
        Self::new(&multi.source.sessions.requirements, &public)
    }

    fn new(reqs: &[crate::sessions::Requirement], public: &[&str]) -> Self {
        let mut quotes = HashSet::new();
        for r in reqs {
            for w in words(&r.text).windows(QUOTE_WORDS) {
                if w.iter().filter(|x| !COMMON.contains(&x.as_str())).count() >= 2 {
                    quotes.insert(w.join(" "));
                }
            }
        }
        // A run or a phrase that's also in public text isn't the user's to keep private.
        let mut mentions = MENTIONS.to_vec();
        let firsts: HashSet<String> = quotes.iter().filter_map(|q| q.split(' ').next().map(str::to_string)).collect();
        for text in public {
            let ws = words(text);
            for (i, w) in ws.iter().enumerate() {
                if i + QUOTE_WORDS <= ws.len() && firsts.contains(w) {
                    quotes.remove(&ws[i..i + QUOTE_WORDS].join(" "));
                }
            }
            let joined = format!(" {} ", ws.join(" "));
            mentions.retain(|m| !joined.contains(&format!(" {m} ")));
        }
        Private { quotes, mentions, ids: reqs.iter().map(|r| r.id.to_lowercase()).collect(), dropped: Cell::new(0) }
    }

    /// How many sentences or items were left out so far.
    pub fn dropped(&self) -> usize {
        self.dropped.get()
    }

    fn leaks(&self, text: &str) -> bool {
        let ws = words(text);
        if ws.iter().any(|w| self.ids.contains(w)) {
            return true;
        }
        let joined = format!(" {} ", ws.join(" "));
        if self.mentions.iter().any(|m| joined.contains(&format!(" {m} "))) {
            return true;
        }
        !self.quotes.is_empty() && ws.windows(QUOTE_WORDS).any(|w| self.quotes.contains(&w.join(" ")))
    }

    /// Keeps a list item, or counts it as left out.
    fn keep(&self, item: &str) -> bool {
        let leaks = self.leaks(item);
        if leaks {
            self.dropped.set(self.dropped.get() + 1);
        }
        !leaks
    }

    /// The text without its private sentences.
    fn text(&self, text: &str) -> String {
        let mut out = String::new();
        for s in sentences(text) {
            if self.keep(s) {
                out.push_str(s);
            }
        }
        // Dropping a sentence can leave a gap or a dangling paragraph break.
        let mut out = out.trim().to_string();
        while out.contains("\n\n\n") {
            out = out.replace("\n\n\n", "\n\n");
        }
        out
    }

    fn list(&self, items: &mut Vec<String>) {
        items.retain(|i| self.keep(i));
    }

    /// The notes that say nothing about the sessions.
    pub fn notes(&self, items: &[String]) -> Vec<String> {
        items.iter().filter(|i| self.keep(i)).cloned().collect()
    }

    /// Cleans what a PR comment says.
    pub fn stamp(&self, s: &mut github::Stamp) {
        s.summary = s.summary.as_deref().map(|t| self.text(t)).filter(|t| !t.is_empty());
        for g in &mut s.groups {
            g.label = self.label(&g.label);
            g.note = g.note.as_deref().map(|t| self.text(t)).filter(|t| !t.is_empty());
        }
        self.list(&mut s.concerns);
        for l in &mut s.lessons {
            l.title = self.label(&l.title);
            l.tldr = self.text(&l.tldr);
            l.in_this_change = self.text(&l.in_this_change);
        }
        s.quiz.retain(|q| self.question(q));
        for q in &mut s.quiz {
            q.explanation = self.text(&q.explanation);
        }
    }

    /// Cleans a result before it's shared as a page.
    pub fn result(&self, multi: &mut MultiFileResult) {
        multi.summary = multi.summary.as_deref().map(|t| self.text(t)).filter(|t| !t.is_empty());
        self.list(&mut multi.concerns);
        for g in multi.intent_groups.iter_mut().flatten() {
            g.label = self.label(&g.label);
            g.review_note = g.review_note.as_deref().map(|t| self.text(t)).filter(|t| !t.is_empty());
            // One description per change, so an empty one keeps the rest in place.
            for d in &mut g.descriptions {
                *d = self.text(d);
            }
            for sg in &mut g.sub_groups {
                sg.label = self.label(&sg.label);
                for d in &mut sg.descriptions {
                    *d = self.text(d);
                }
            }
        }
        if let Some(learn) = multi.learn.as_mut() {
            learn.nothing = learn.nothing.as_deref().map(|t| self.text(t)).filter(|t| !t.is_empty());
            for c in &mut learn.concepts {
                c.title = self.label(&c.title);
                c.why_here = self.text(&c.why_here);
                self.list(&mut c.chosen_over);
                let Some(l) = c.lesson.as_mut() else { continue };
                l.tldr = self.text(&l.tldr);
                l.intuition = self.text(&l.intuition);
                l.explanation = self.text(&l.explanation);
                l.in_this_change = self.text(&l.in_this_change);
                self.list(&mut l.key_points);
                l.quiz.retain(|q| self.question(q));
                for q in &mut l.quiz {
                    q.explanation = self.text(&q.explanation);
                }
                // A figure is one piece, so it goes whole.
                if l.interactive.as_ref().is_some_and(|i| !self.keep(&format!("{}\n{}\n{}", i.title, i.caption, i.html))) {
                    l.interactive = None;
                }
            }
        }
    }

    /// A question goes whole when its question or a choice is private. Its explanation is cleaned after.
    /// What was asked for goes, since it's often in the user's own words.
    pub fn checks(&self, results: &mut crate::preview::Results) {
        for (i, c) in results.checks.iter_mut().enumerate() {
            c.check.asked = None;
            c.check.about = c.check.about.take().map(|a| self.text(&a)).filter(|a| !a.is_empty());
            if !self.keep(&c.check.title) { c.check.title = format!("Check {}", i + 1); }
        }
    }

    fn question(&self, q: &crate::learn::Question) -> bool {
        self.keep(&q.question) && q.choices.iter().all(|c| self.keep(c))
    }

    /// A title can't go, so a private one becomes plain.
    fn label(&self, label: &str) -> String {
        if self.keep(label) { label.to_string() } else { "Other changes".to_string() }
    }
}

/// Splits text after each sentence and at each line break, keeping every character, so the pieces join back
/// into the text. A full stop inside `code` doesn't end a sentence.
fn sentences(text: &str) -> Vec<&str> {
    let mut out = vec![];
    let (mut start, mut code) = (0, false);
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    for (k, &(i, c)) in chars.iter().enumerate() {
        if c == '`' {
            code = !code;
        }
        let next = chars.get(k + 1).map(|&(_, n)| n);
        let end = c == '\n' || (!code && matches!(c, '.' | '!' | '?') && next.is_none_or(char::is_whitespace));
        if end {
            // Take the spaces after a sentence along with it.
            let mut j = i + c.len_utf8();
            if c != '\n' {
                while let Some(n) = text[j..].chars().next().filter(|n| *n == ' ') {
                    j += n.len_utf8();
                }
            }
            if j > start {
                out.push(&text[start..j]);
                start = j;
            }
        }
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn private(prompts: &[&str], public: &str) -> Private {
        let reqs: Vec<crate::sessions::Requirement> = prompts.iter().enumerate()
            .map(|(i, t)| crate::sessions::Requirement { id: format!("R{}", i + 1), session: "s".into(), timestamp: "t".into(), text: t.to_string() })
            .collect();
        Private::new(&reqs, &[public])
    }

    #[test]
    fn sentences_join_back_and_skip_code() {
        let t = "Calls `a.b()` first. Then waits!\n\n- one\n- two. Done";
        let s = sentences(t);
        assert_eq!(s.concat(), t);
        assert_eq!(s[0], "Calls `a.b()` first. ");
    }

    #[test]
    fn quotes_and_mentions_are_left_out() {
        let p = private(&["please make the upload retry three times for our Acme client"], "fn retry() {}");
        assert_eq!(p.text("Uploads now retry. It will retry three times for our Acme client too."), "Uploads now retry.");
        assert_eq!(p.text("The retry count isn't configurable. The user asked for three tries."), "The retry count isn't configurable.");
        assert_eq!(p.text("R1 is not covered by a test."), "");
        assert_eq!(p.dropped(), 3);
        // Ordinary review text stays, even about users and sessions in the code.
        let ok = "The user sees an error when the session cookie expires. Retries use backoff.";
        assert_eq!(p.text(ok), ok);
        assert_eq!(p.dropped(), 3);
    }

    #[test]
    fn a_project_about_sessions_can_say_so() {
        let p = private(&[], "// Reads each agent session behind the change.");
        let t = "Every agent session is read again.";
        assert_eq!(p.text(t), t);
        assert_eq!(p.text("Nobody asked for the cache."), "");
    }

    #[test]
    fn words_that_are_also_public_are_not_quotes() {
        let p = private(&["rename total to subtotal in the report module"], "# rename total to subtotal in the report module");
        let t = "This change does rename total to subtotal in the report module.";
        assert_eq!(p.text(t), t);
    }

    #[test]
    fn checks_say_nothing_you_asked_for() {
        let p = private(&["please make the upload retry three times for our Acme client"], "fn retry() {}");
        let check = |title: &str| serde_json::json!({ "check": { "title": title, "about": "A file is sent. It has to retry three times for our Acme client.", "asked": "retry three times", "command": "true" },
            "before": crate::preview::Output::default(), "again": crate::preview::Output::default(), "after": crate::preview::Output::default() });
        let mut r: crate::preview::Results = serde_json::from_value(serde_json::json!({ "plan": "a", "saved_at": 1, "seconds": 1, "base": "b",
            "checks": [check("Send a file"), check("Make the upload retry three times")] })).unwrap();
        p.checks(&mut r);
        let c = |i: usize| &r.checks[i].check;
        assert_eq!((c(0).title.as_str(), c(0).about.as_deref(), c(1).title.as_str()), ("Send a file", Some("A file is sent."), "Check 2"));
        assert!(!serde_json::to_string(&r).unwrap().to_lowercase().contains("three times"));
    }

    #[test]
    fn comment_and_page_are_cleaned() {
        let p = private(&["keep the old flag around for the Globex migration please"], "");
        let mut s = github::Stamp {
            summary: Some("Adds a flag. Keeps the old flag around for the Globex migration.".into()),
            concerns: vec!["No test covers the flag.".into(), "This was not requested.".into()],
            groups: vec![github::StampGroup { label: "Flag".into(), note: Some("As requested, the flag stays.".into()), ..Default::default() }],
            ..Default::default()
        };
        p.stamp(&mut s);
        assert_eq!(s.summary.as_deref(), Some("Adds a flag."));
        assert_eq!(s.concerns, vec!["No test covers the flag."]);
        assert_eq!(s.groups[0].note, None);
        assert_eq!(p.dropped(), 3);
    }
}
