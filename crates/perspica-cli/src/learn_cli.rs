//! `perspica learn`: the concepts behind a change and their lessons in the terminal, as text, then
//! the quiz. Lessons are saved like the viewer's, so the viewer shows them too, and quiz answers
//! count for the score a PR comment can carry.

use crate::{intel, learn, llm, saved, MultiFileResult};
use colored::Colorize;
use std::io::{BufRead, IsTerminal, Write};
use std::sync::Arc;

pub struct Options {
    /// Send all of the changed code, not just the provider's budget.
    pub full: bool,
    /// Look for the concepts again instead of using saved ones.
    pub fresh: bool,
    pub color: bool,
}

pub fn run(multi: &mut MultiFileResult, provider: Box<dyn llm::LlmProvider>, chosen: Option<&str>, key: &str, opts: Options, rt: &tokio::runtime::Runtime) {
    colored::control::set_override(opts.color);
    let model = llm::learn_model(&*provider, chosen);
    let provider: Arc<dyn llm::LlmProvider> = if model == provider.model() { Arc::from(provider) } else { Arc::from(provider.with_model(&model)) };
    let sources = multi.file_sources();
    let input = intel::IntelInput {
        results: &multi.results,
        sources: &sources,
        cross_file: &multi.cross_file,
        author_context: multi.source.author_context.as_deref(),
        requirements: &multi.source.sessions.requirements,
        budget: (!opts.full).then_some(provider.context_budget()),
    };
    let repo_url = multi.source.repo_url.clone();

    let mut found = if opts.fresh { None } else { saved::load_learn(key) };
    if found.is_none() {
        let started = std::time::Instant::now();
        let (nothing, concepts) = if learn::mechanical_only(&input) {
            (Some(learn::NOTHING_MECHANICAL.to_string()), vec![])
        } else {
            let paths: Vec<String> = sources.iter().map(|s| s.0.clone()).collect();
            let reply = rt.block_on(waiting(&format!("Finding concepts with {model}"), provider.complete(&learn::outline_prompt(&input))))
                .unwrap_or_else(|e| crate::fail(e));
            learn::parse_outline(&reply, &paths, learn::changed_lines(&input)).unwrap_or_else(|e| crate::fail(e))
        };
        eprintln!("Found {} in {}s.", match concepts.len() { 0 => "nothing to learn".to_string(), 1 => "1 concept".to_string(), n => format!("{n} concepts") }, started.elapsed().as_secs());
        let l = learn::Learn { provider: provider.name().to_string(), model: model.clone(), saved_at: saved::now(), nothing, concepts };
        saved::save_learn(key, &l);
        found = Some(l);
    }
    let mut l = found.expect("found or made above");

    // Lessons not written yet, all at once. Text only, since a terminal can't run a figure.
    let todo: Vec<(String, String, String)> = l.concepts.iter().filter(|c| c.lesson.is_none()).map(|c| {
        let others: Vec<&str> = l.concepts.iter().filter(|o| o.id != c.id).map(|o| o.title.as_str()).collect();
        let text = learn::Concept { visual: "none".into(), ..c.clone() };
        (c.id.clone(), c.title.clone(), learn::lesson_prompt(&input, &text, &others, repo_url.as_deref()))
    }).collect();
    if !todo.is_empty() {
        let n = todo.len();
        let started = std::time::Instant::now();
        let label = format!("Writing {} with {model}", if n == 1 { "the lesson".to_string() } else { format!("{n} lessons") });
        let done = rt.block_on(waiting(&label, async {
            let mut jobs = tokio::task::JoinSet::new();
            for (id, title, prompt) in todo {
                let (provider, repo_url) = (provider.clone(), repo_url.clone());
                jobs.spawn(async move {
                    let reply = provider.complete(&prompt).await?;
                    let draft = learn::parse_lesson(&reply, provider.model(), "none")?;
                    let mut lesson = learn::check(&*provider, &prompt, &reply, draft, "none").await;
                    learn::check_sources(&mut lesson, repo_url.as_deref()).await;
                    Ok::<_, String>((id, title, lesson))
                });
            }
            let mut done = vec![];
            while let Some(r) = jobs.join_next().await {
                done.push(r.map_err(|e| e.to_string()).and_then(|r| r));
            }
            Ok::<_, String>(done)
        })).unwrap_or_default();
        for r in done {
            match r {
                Ok((id, title, lesson)) => {
                    if let Some(c) = l.concepts.iter_mut().find(|c| c.id == id && c.title == title) {
                        c.lesson = Some(lesson);
                    }
                }
                Err(e) => eprintln!("perspica: a lesson wasn't written: {e}"),
            }
        }
        eprintln!("Done in {}s.", started.elapsed().as_secs());
        saved::save_learn(key, &l);
    }

    print_lessons(&l);
    quiz(&l, key);
}

/// Shows a ticking timer on stderr while `work` runs.
async fn waiting<T>(label: &str, work: impl std::future::Future<Output = Result<T, String>>) -> Result<T, String> {
    let tty = std::io::stderr().is_terminal();
    eprint!("{label}…{}", if tty { " [0s]" } else { "\n" });
    let start = std::time::Instant::now();
    let shown = label.to_string();
    let timer = tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            if tty {
                eprint!("\r{shown}… [{}s]", start.elapsed().as_secs());
            }
        }
    });
    let out = work.await;
    timer.abort();
    if tty {
        eprintln!("\r{label} [{}s]        ", start.elapsed().as_secs());
    }
    out
}

fn print_lessons(l: &learn::Learn) {
    println!();
    if let Some(n) = &l.nothing {
        println!("  {} {}", "◆".green().bold(), "Nothing to learn".bold());
        for line in wrap(n, 74) {
            println!("    {line}");
        }
        println!();
        return;
    }
    let n = l.concepts.len();
    println!("  {} {}  {}", "◆".green().bold(), "Learn".bold(), format!("{n} concept{} behind this change", if n == 1 { "" } else { "s" }).dimmed());
    println!("  {}", "────────────────────────────────────────────────────────────".dimmed());
    for (i, c) in l.concepts.iter().enumerate() {
        println!();
        println!("  {}  {}  {}", format!("{}.", i + 1).cyan().bold(), c.title.white().bold(), c.kind.dimmed());
        let Some(lesson) = &c.lesson else {
            println!("     {}", "No lesson yet.".dimmed());
            continue;
        };
        if !lesson.tldr.is_empty() {
            para("", &lesson.tldr, true);
        }
        para("", &lesson.intuition, false);
        para("How it works", &lesson.explanation, false);
        for k in &lesson.key_points {
            para("", &format!("- {k}"), false);
        }
        para("In this change", &lesson.in_this_change, false);
        if let Some(f) = &lesson.interactive {
            println!("     {}", format!("It has an interactive piece, \"{}\". Run perspica --web to see it.", f.title).dimmed());
        }
        if !lesson.sources.is_empty() {
            println!("     {}", "Read more".dimmed());
            for s in &lesson.sources {
                println!("       {}  {}", s.title, s.url.dimmed());
            }
        }
    }
    println!();
    println!("  {}", format!("Written by {}. Model-written, so check it against the code.", l.model).dimmed());
    println!();
}

fn para(label: &str, text: &str, bold: bool) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if !label.is_empty() {
        println!("     {}", label.dimmed());
    }
    for line in wrap(text, 72) {
        println!("     {}", if bold { line.bold().to_string() } else { line });
    }
    println!();
}

/// Asks the questions not answered yet, one at a time, and saves each answer. Without a terminal
/// it lists them with no answers, so nothing gives them away.
fn quiz(l: &learn::Learn, key: &str) {
    let answers = saved::load_quiz(key);
    let asked = |c: &learn::Concept, q: &learn::Question| answers.iter().any(|a| a.concept == format!("{}|{}", c.id, c.title) && a.question == q.question);
    let all: Vec<(&learn::Concept, &learn::Question)> = l.concepts.iter()
        .flat_map(|c| c.lesson.iter().flat_map(|lesson| &lesson.quiz).map(move |q| (c, q)))
        .collect();
    if all.is_empty() {
        return;
    }
    let todo: Vec<_> = all.iter().filter(|(c, q)| !asked(c, q)).collect();
    if todo.is_empty() {
        let score = crate::github::author_score(Some(l), &answers);
        println!("  {}", format!("Quiz: you've answered all {}, {} right on the first try. Start over on a concept in the viewer to retake it.", score.total, score.right).dimmed());
        println!();
        return;
    }
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    println!("  {} {}  {}", "◆".magenta().bold(), "Quiz".bold(), format!("{} question{}", todo.len(), if todo.len() == 1 { "" } else { "s" }).dimmed());
    println!("  {}", "────────────────────────────────────────────────────────────".dimmed());
    let letters = ['a', 'b', 'c', 'd', 'e', 'f'];
    let stdin = std::io::stdin();
    for (i, (c, q)) in todo.iter().enumerate() {
        println!();
        for (k, line) in wrap(&q.question, 72).into_iter().enumerate() {
            if k == 0 { println!("  {} {line}", format!("{}.", i + 1).magenta().bold()); } else { println!("     {line}"); }
        }
        for (k, choice) in q.choices.iter().enumerate() {
            println!("     {}  {choice}", letters.get(k).copied().unwrap_or('?'));
        }
        if !interactive {
            continue;
        }
        let choice = loop {
            print!("     Your answer: ");
            let _ = std::io::stdout().flush();
            let mut line = String::new();
            if stdin.lock().read_line(&mut line).unwrap_or(0) == 0 {
                println!();
                return;
            }
            let t = line.trim().to_lowercase();
            if t.is_empty() || t == "q" {
                println!("     {}", "Stopped. Run perspica learn again to finish.".dimmed());
                return;
            }
            match t.chars().next().and_then(|ch| letters.iter().position(|l| *l == ch)).filter(|k| *k < q.choices.len()) {
                Some(k) if t.len() == 1 => break k,
                _ => println!("     {}", format!("Type a letter from a to {}, or q to stop.", letters[q.choices.len().saturating_sub(1).min(5)]).dimmed()),
            }
        };
        saved::add_quiz(key, &[crate::github::QuizAnswer { concept: format!("{}|{}", c.id, c.title), question: q.question.clone(), choice }]);
        if choice == q.answer {
            println!("     {}", "Right.".green().bold());
        } else {
            println!("     {} {}", "Not quite. It's".red().bold(), format!("{}.", letters.get(q.answer).copied().unwrap_or('?')).red().bold());
        }
        for line in wrap(&q.explanation, 72) {
            println!("     {}", line.dimmed());
        }
    }
    println!();
    if interactive {
        let score = crate::github::author_score(Some(l), &saved::load_quiz(key));
        println!("  {}", format!("{} of {} right on the first try.", score.right, score.total).bold());
    } else {
        println!("  {}", "Run perspica learn in a terminal to answer them.".dimmed());
    }
    println!();
}

fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut lines = Vec::new();
    for para in text.split('\n') {
        let mut current = String::new();
        for word in para.split_whitespace() {
            if current.chars().count() + word.chars().count() + 1 > width && !current.is_empty() {
                lines.push(std::mem::take(&mut current));
            }
            if !current.is_empty() { current.push(' '); }
            current.push_str(word);
        }
        if !current.is_empty() { lines.push(current); }
    }
    lines
}
