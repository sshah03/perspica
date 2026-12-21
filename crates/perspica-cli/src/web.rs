use crate::{decisions, deep, git, github, intel, learn, llm, review, sessions, Cli, MultiFileResult};
use axum::{extract::{Request, State}, http::{header, Method, StatusCode}, middleware::{self, Next}, response::{Html, IntoResponse, Response}, routing::{get, post}, Json, Router};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

struct AppState {
    result: RwLock<MultiFileResult>,
    /// None until the user sets one up (see `/api/llm/check`).
    provider: RwLock<Option<Box<dyn llm::LlmProvider>>>,
    detect: llm::Detect,
    /// Serializes deep-analysis runs (one at a time).
    deep_lock: Mutex<()>,
    /// What to review, for doing it again when the code changes.
    cli: Arc<Cli>,
    about: std::sync::RwLock<Arc<About>>,
    /// How the code looked when the viewer last asked.
    now: Mutex<Option<review::Now>>,
    progress_lock: Mutex<()>,
    /// Learn jobs running now ("outline", or a concept id while its lesson is written), and what each is
    /// doing: "writing", or "checking" while the lesson is checked against the code.
    learn_busy: std::sync::Mutex<HashMap<String, &'static str>>,
    /// Whether the Decisions tab's topics are being found now.
    decisions_busy: std::sync::atomic::AtomicBool,
    /// What GitHub said last about the pull request this review can be posted to.
    pr: Mutex<Option<github::PrState>>,
}

/// Which review is open. Replaced together with the result when it's refreshed.
struct About {
    /// Identifies this diff for saved analyses.
    key: String,
    /// Identifies what's being reviewed, whatever its code is now, for saved progress.
    review: String,
    target: Option<git::Target>,
    /// The pull request this review can be posted to, if any.
    share: Option<github::Share>,
}

impl About {
    fn of(cli: &Cli, loaded: &review::Loaded) -> Arc<About> {
        Arc::new(About {
            key: loaded.key.clone(),
            review: crate::saved::review_key(&loaded.multi),
            target: loaded.target.clone(),
            share: review::share(cli, loaded.target.as_ref()),
        })
    }
}

impl AppState {
    fn about(&self) -> Arc<About> {
        self.about.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Whether a model is working on this review. Its answer would be about the code from before a refresh.
    fn model_working(&self) -> bool {
        !self.learn_busy.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
            || self.decisions_busy.load(std::sync::atomic::Ordering::SeqCst)
    }
}

pub async fn serve(cli: Cli, loaded: review::Loaded, provider: Option<Box<dyn llm::LlmProvider>>, detect: llm::Detect) {
    let (port, open_browser) = (cli.port, !cli.no_open);
    let about = About::of(&cli, &loaded);
    let state = Arc::new(AppState {
        result: RwLock::new(loaded.multi),
        provider: RwLock::new(provider),
        detect,
        deep_lock: Mutex::new(()),
        cli: Arc::new(cli),
        about: std::sync::RwLock::new(about),
        now: Mutex::new(None),
        progress_lock: Mutex::new(()),
        learn_busy: Default::default(),
        decisions_busy: Default::default(),
        pr: Mutex::new(None),
    });

    // Use the requested port, or the next free one.
    let mut listener = None;
    for p in port..port.saturating_add(20) {
        if let Ok(l) = tokio::net::TcpListener::bind(("127.0.0.1", p)).await {
            listener = Some(l);
            break;
        }
    }
    let listener = match listener {
        Some(l) => l,
        None => match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("perspica: could not start web server: {e}");
                std::process::exit(1);
            }
        },
    };

    // Only this machine's own pages may talk to the server (see `local_only`).
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    let allowed: Arc<Vec<String>> = Arc::new(["127.0.0.1", "localhost", "[::1]"].iter().map(|h| format!("{h}:{port}")).collect());
    let app = Router::new()
        .route("/", get(index_handler))
        .route("/style.css", get(style_handler))
        .route("/app.js", get(js_handler))
        .route("/highlight.js", get(highlight_handler))
        .route("/favicon.svg", get(favicon_handler))
        .route("/api/diff", get(api_handler))
        .route("/api/changed", get(changed_handler))
        .route("/api/refresh", post(refresh_handler))
        .route("/api/analyze", post(analyze_handler))
        .route("/api/llm/check", post(check_handler))
        .route("/api/learn", post(learn_handler))
        .route("/api/learn/status", get(learn_status_handler))
        .route("/api/learn/layout", post(learn_layout_handler))
        .route("/api/decisions", post(decisions_handler))
        .route("/api/quiz", post(quiz_handler))
        .route("/api/progress", post(progress_handler))
        .route("/api/pr", post(pr_handler))
        .route("/api/pr/preview", post(pr_preview_handler))
        .route("/api/pr/post", post(pr_post_handler))
        .layer(middleware::from_fn_with_state(state.clone(), same_code))
        .layer(middleware::from_fn(move |req, next| local_only(allowed.clone(), req, next)))
        .with_state(state);
    let url = format!("http://{}", listener.local_addr().map(|a| a.to_string()).unwrap_or_default());
    eprintln!("Serving {url}  (Ctrl+C to stop)");

    if open_browser {
        let url_clone = url.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            let _ = open::that(&url_clone);
        });
    }

    if let Err(e) = axum::serve(listener, app).await {
        eprintln!("perspica: server error: {e}");
    }
}

/// Reject anything that isn't the viewer itself talking to its own server:
/// - a Host other than localhost:<port> (DNS rebinding: a web page whose domain
///   now resolves to 127.0.0.1 would otherwise read the diff, file contents included);
/// - a POST from another origin, or without a JSON body (cross-site forms can't
///   send JSON without a CORS preflight, which this server never answers), so
///   no other page can start an analysis on the user's account.
async fn local_only(allowed: Arc<Vec<String>>, req: Request, next: Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    if !allowed.iter().any(|a| a == host) {
        return (StatusCode::FORBIDDEN, "perspica only answers requests for localhost").into_response();
    }
    if req.method() == Method::POST {
        let origin_ok = req.headers().get(header::ORIGIN)
            .and_then(|o| o.to_str().ok())
            .is_none_or(|o| allowed.iter().any(|a| o == format!("http://{a}")));
        let json = req.headers().get(header::CONTENT_TYPE)
            .and_then(|c| c.to_str().ok())
            .is_some_and(|c| c.starts_with("application/json"));
        if !origin_ok {
            return (StatusCode::FORBIDDEN, "cross-origin requests are not allowed").into_response();
        }
        if !json {
            return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "expected application/json").into_response();
        }
    }
    next.run(req).await
}

/// A tab opened before a refresh shows different code, with different change ids. It can still save its
/// place, but nothing it asks a model or GitHub for would fit, so it's told to refresh too.
async fn same_code(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let sent = req.headers().get("x-perspica-key").and_then(|k| k.to_str().ok()).filter(|k| !k.is_empty());
    let saves = ["/api/progress", "/api/quiz", "/api/refresh"].contains(&req.uri().path());
    if !saves && sent.is_some_and(|k| k != state.about().key) {
        return (StatusCode::CONFLICT, Json(serde_json::json!({ "error": "The review was refreshed in another tab. Reload this one first." }))).into_response();
    }
    next.run(req).await
}

// The viewer ships inside the binary: after an upgrade the browser must not
// keep running a cached copy of the old one.
const NO_CACHE: (header::HeaderName, &str) = (header::CACHE_CONTROL, "no-cache");

/// The viewer as one self-contained page, with the result embedded, for `--format html`.
pub fn export_html(result: &MultiFileResult) -> String {
    let mut v = serde_json::to_value(result).unwrap_or_default();
    // Only the model names, so the page can say which model wrote the analysis.
    v["capabilities"] = serde_json::json!({ "models": llm::claude_models() });
    // `</script>` inside a string would end the script tag early.
    let data = serde_json::to_string(&v).unwrap_or_default().replace("</", "<\\/").replace("<!--", "<\\u0021--");
    let favicon = format!("data:image/svg+xml,{}", include_str!("../web/favicon.svg").replace('#', "%23").replace('"', "'").replace('\n', " "));
    let title = match (&result.source.repo, &result.source.pr_title) {
        (Some(repo), Some(t)) => format!("{repo}: {t} · perspica"),
        _ => format!("{} · perspica", result.source.label),
    };
    include_str!("../web/index.html")
        .replace("<title>perspica</title>", &format!("<title>{}</title>", html_escape(&title)))
        .replace("href=\"/favicon.svg\"", &format!("href=\"{favicon}\""))
        .replace("<link rel=\"stylesheet\" href=\"/style.css\">", &format!("<style>\n{}\n</style>", include_str!("../web/style.css")))
        .replace("<script src=\"/highlight.js\"></script>", &format!("<script>\n{}\n</script>", HIGHLIGHT_JS.replace("</script", "<\\/script")))
        .replace("<script src=\"/app.js\"></script>", &format!(
            "<script id=\"perspica-data\" type=\"application/json\">{data}</script>\n<script>\n{}\n</script>",
            include_str!("../web/app.js").replace("</script", "<\\/script")))
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

async fn index_handler() -> impl IntoResponse {
    ([NO_CACHE], Html(include_str!("../web/index.html")))
}

async fn style_handler() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8"), NO_CACHE], include_str!("../web/style.css"))
}

async fn favicon_handler() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml"), (header::CACHE_CONTROL, "max-age=86400")], include_str!("../web/favicon.svg"))
}

/// highlight.js 11.11.1, its common languages plus Scala, so the viewer and its pages work offline.
/// BSD-3-Clause, see web/highlight.LICENSE.
const HIGHLIGHT_JS: &str = include_str!("../web/highlight.min.js");

async fn highlight_handler() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "application/javascript; charset=utf-8"), (header::CACHE_CONTROL, "max-age=86400")], HIGHLIGHT_JS)
}

async fn js_handler() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "application/javascript; charset=utf-8"), NO_CACHE], include_str!("../web/app.js"))
}

async fn api_handler(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let result = state.result.read().await;
    let mut v = serde_json::to_value(&*result).unwrap_or_default();
    v["copyable_concerns"] = crate::private::Private::of(&result).notes(&result.concerns).into();
    let about = state.about();
    drop(result);
    v["key"] = about.key.clone().into();
    v["review"] = about.review.clone().into();
    // A pull request is reviewed at the commit it was at. Anything else can change on this machine.
    v["can_change"] = state.cli.pr.is_none().into();
    v["capabilities"] = capabilities(&state).await;
    // Answers given elsewhere, like in `perspica learn`, so the viewer can show them.
    let About { key, review, .. } = &*about;
    let (key, review) = (key.clone(), review.clone());
    v["progress"] = tokio::task::spawn_blocking(move || crate::saved::load_progress(&review)).await.ok().flatten().unwrap_or_default();
    v["quiz_answers"] = serde_json::to_value(tokio::task::spawn_blocking(move || crate::saved::load_quiz(&key)).await.unwrap_or_default()).unwrap_or_default();
    Json(v)
}

/// An id a page sent for something it saves, or the current one.
fn saved_id(sent: Option<String>, current: &str) -> String {
    sent.filter(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit())).unwrap_or_else(|| current.to_string())
}

/// The code as it is now, against the review that's open.
async fn look(state: &Arc<AppState>) -> Result<review::Now, String> {
    let mut last = state.now.lock().await;
    let (st, before) = (state.clone(), last.clone());
    let now = tokio::task::spawn_blocking(move || {
        review::now(&st.cli, before, || st.result.blocking_read().files.iter()
            .map(|f| (f.new_path.clone(), crate::saved::key_of(std::iter::once([&f.old_path, &f.new_path, &f.old_source, &f.new_source])))).collect())
    }).await.map_err(|e| e.to_string())??;
    *last = Some(now.clone());
    Ok(now)
}

async fn changed_handler(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    if state.cli.pr.is_some() {
        return Json(serde_json::json!({ "key": state.about().key, "files": [] }));
    }
    match look(&state).await {
        Ok(now) => Json(serde_json::json!({ "key": now.key, "files": now.files })),
        // Git can fail for a moment, in the middle of a rebase for example. The viewer asks again soon.
        Err(e) => Json(serde_json::json!({ "error": e })),
    }
}

/// Reviews the code as it is now, in place of what's open.
async fn refresh_handler(State(state): State<Arc<AppState>>) -> (StatusCode, Json<serde_json::Value>) {
    const BUSY: &str = "A model is still working on this review. Refresh when it's done.";
    let fail = |code: StatusCode, msg: &str| (code, Json(serde_json::json!({ "error": msg })));
    if state.cli.pr.is_some() {
        return fail(StatusCode::BAD_REQUEST, "Run perspica again to review the pull request's latest commit.");
    }
    let Ok(_no_analysis) = state.deep_lock.try_lock() else { return fail(StatusCode::CONFLICT, BUSY) };
    if state.model_working() {
        return fail(StatusCode::CONFLICT, BUSY);
    }
    let cli = state.cli.clone();
    // Parsing deeply nested code needs the room the main thread has, which the server's threads don't.
    let (tx, rx) = tokio::sync::oneshot::channel();
    let started = std::thread::Builder::new().stack_size(16 << 20).spawn(move || {
        let _ = tx.send(review::load(&cli).map(|mut l| {
            crate::saved::restore(&l.key, &mut l.multi);
            l
        }));
    });
    let loaded = match started {
        Ok(_) => rx.await.unwrap_or_else(|_| Err("perspica couldn't analyze the new code.".into())),
        Err(e) => Err(e.to_string()),
    };
    let mut loaded = match loaded {
        Ok(l) if l.multi.files.is_empty() => return fail(StatusCode::CONFLICT, "There's nothing left to review. The changes are gone."),
        Ok(l) => l,
        Err(e) => return fail(StatusCode::INTERNAL_SERVER_ERROR, &e),
    };
    if loaded.multi.llm_provider.is_none() {
        loaded.multi.llm_provider = state.provider.read().await.as_ref().map(|p| p.name().to_string());
    }
    let about = About::of(&state.cli, &loaded);
    let mut now = state.now.lock().await;
    {
        let mut result = state.result.write().await;
        // A lesson may have been started meanwhile. It reads the result after saying it's busy, so either
        // it's seen here or it gets the new code.
        if state.model_working() {
            return fail(StatusCode::CONFLICT, BUSY);
        }
        *result = loaded.multi;
        *state.about.write().unwrap_or_else(|e| e.into_inner()) = about;
        *now = None;
    }
    drop(now);
    *state.pr.lock().await = None;
    (StatusCode::OK, Json(serde_json::json!({ "ok": true })))
}

/// What the Analyze button can do, or, without a provider, what the user can do to set one up.
async fn capabilities(state: &AppState) -> serde_json::Value {
    let (entries, units, chars) = {
        let result = state.result.read().await;
        let sources = result.file_sources();
        let (entries, units) = intel::llm_item_counts(&intel::IntelInput {
            results: &result.results,
            sources: &sources,
            cross_file: &result.cross_file,
            author_context: None,
            requirements: &result.source.sessions.requirements,
            budget: None,
        });
        (entries, units, intel::context_chars(&result.results, &sources))
    };
    let provider = state.provider.read().await;
    let setup = match &*provider {
        Some(_) => None,
        None => Some(llm::setup().await),
    };
    serde_json::json!({
        "llm": provider.as_ref().map(|p| p.name()),
        "model": provider.as_ref().map(|p| p.model()),
        "learn_model": provider.as_ref().map(|p| llm::learn_model(&**p, state.detect.model.as_deref())),
        "models": provider.as_ref().map(|p| p.model_options()).unwrap_or_default(),
        "thorough": provider.is_some(),
        "llm_setup": setup,
        "llm_entries": entries,
        "llm_units": units,
        // The dialog offers to send everything when the change is bigger than the budget.
        "context_chars": chars,
        "context_budget": provider.as_ref().map(|p| p.context_budget()),
    })
}

/// Look for a provider again: after logging in to Claude Code or starting
/// Ollama, analysis works without restarting perspica. (Environment variables
/// can't change under a running process, so a new API key still needs a restart.)
async fn check_handler(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    if state.provider.read().await.is_none() {
        if let Some(p) = state.detect.run().await {
            *state.provider.write().await = Some(p);
        }
    }
    Json(capabilities(&state).await)
}

#[derive(Deserialize, Default)]
struct AnalyzeRequest {
    /// Model id; the provider's default when absent.
    #[serde(default)]
    model: Option<String>,
    /// "standard" (one request) or "thorough" (the model may read definitions first).
    #[serde(default)]
    depth: Option<String>,
    /// Send all of the changed code, not just the provider's budget.
    #[serde(default)]
    full: bool,
}

async fn analyze_handler(State(state): State<Arc<AppState>>, Json(req): Json<AnalyzeRequest>) -> impl IntoResponse {
    analyze(state, req).await
}

async fn analyze(state: Arc<AppState>, req: AnalyzeRequest) -> (StatusCode, Json<serde_json::Value>) {
    let deep_mode = req.depth.as_deref() == Some("thorough");
    let base = state.provider.read().await;
    let Some(base) = &*base else {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({
            "error": "No LLM set up yet. Log in to Claude Code, set ANTHROPIC_API_KEY or OPENAI_API_KEY, or run Ollama."
        })));
    };
    let Ok(_guard) = state.deep_lock.try_lock() else {
        return (StatusCode::CONFLICT, Json(serde_json::json!({"error": "An analysis is already running."})));
    };
    let chosen = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty() && *m != base.model()).map(|m| base.with_model(m));
    let provider: &dyn llm::LlmProvider = chosen.as_deref().unwrap_or(&**base);
    let started = std::time::Instant::now();

    let outcome = {
        let result = state.result.read().await;
        let sources = result.file_sources();
        let input = intel::IntelInput {
            results: &result.results,
            sources: &sources,
            cross_file: &result.cross_file,
            author_context: result.source.author_context.as_deref(),
            requirements: &result.source.sessions.requirements,
            budget: (!req.full).then_some(provider.context_budget()),
        };
        if deep_mode {
            deep::deep_analyze(&input, provider).await
        } else {
            intel::run_analysis(&input, provider).await.map(|r| deep::DeepResult {
                groups: r.groups,
                summary: r.summary,
                concerns: r.concerns,
                tool_calls_made: 0,
                iterations: 1,
            })
        }
    };

    match outcome {
        Ok(d) => {
            let mut result = state.result.write().await;
            result.intent_groups = Some(d.groups.clone());
            result.summary = Some(d.summary.clone()).filter(|s| !s.trim().is_empty());
            result.concerns = d.concerns.clone();
            result.llm_error = None;
            result.llm_provider = Some(provider.name().to_string());
            result.llm_model = Some(provider.model().to_string());
            result.llm_saved_at = None;
            crate::saved::save(&state.about().key, &crate::saved::SavedAnalysis::of(&result, provider.name(), provider.model(), deep_mode));
            (StatusCode::OK, Json(serde_json::json!({
                "groups": d.groups,
                "summary": d.summary,
                "copyable_concerns": crate::private::Private::of(&result).notes(&d.concerns),
                "concerns": d.concerns,
                "tool_calls_made": d.tool_calls_made,
                "iterations": d.iterations,
                "model": provider.model(),
                "seconds": started.elapsed().as_secs(),
            })))
        }
        Err(e) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e}))),
    }
}

#[derive(Deserialize, Default)]
struct LearnRequest {
    /// Model id; the provider's default when absent.
    #[serde(default)]
    model: Option<String>,
    /// Send all of the changed code, not just the provider's budget.
    #[serde(default)]
    full: bool,
    /// The concept whose lesson to write. Without it, find the concepts.
    #[serde(default)]
    concept: Option<String>,
    /// Write the lesson as text and links, with no interactive figure. Faster.
    #[serde(default)]
    text_only: bool,
}

/// Marks a Learn job as running until it's dropped.
struct LearnJob<'a>(&'a AppState, String);

impl LearnJob<'_> {
    fn set(&self, phase: &'static str) {
        self.0.learn_busy.lock().unwrap_or_else(|e| e.into_inner()).insert(self.1.clone(), phase);
    }
}

impl Drop for LearnJob<'_> {
    fn drop(&mut self) {
        self.0.learn_busy.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
    }
}

async fn learn_handler(State(state): State<Arc<AppState>>, Json(req): Json<LearnRequest>) -> impl IntoResponse {
    learn_run(state, req).await
}

#[derive(Deserialize)]
struct LayoutRequest {
    concept: String,
    /// What the viewer's layout check found when it drew the figure.
    #[serde(default)]
    problems: Vec<String>,
    /// The figure to fix, when it's a fix of a fix. Otherwise the saved one.
    #[serde(default)]
    html: Option<String>,
    /// Save `html` as the lesson's figure instead of fixing anything. The viewer saves a fix only after its
    /// own check shows it helped. `saved_at` names the lesson it was made for.
    #[serde(default)]
    save: bool,
    #[serde(default)]
    saved_at: u64,
    #[serde(default)]
    model: Option<String>,
}

/// Fixes what the viewer's layout check found in a lesson's figure, with small edits to its HTML, or saves a fix
/// the viewer has checked. The checking pass reads the figure as text, so it can't see these.
async fn learn_layout_handler(State(state): State<Arc<AppState>>, Json(req): Json<LayoutRequest>) -> (StatusCode, Json<serde_json::Value>) {
    let fail = |code: StatusCode, msg: &str| (code, Json(serde_json::json!({ "error": msg })));
    if req.save {
        let Some(html) = req.html.filter(|h| !h.trim().is_empty()) else {
            return fail(StatusCode::BAD_REQUEST, "No figure to save.");
        };
        let mut result = state.result.write().await;
        let Some(learn) = result.learn.as_mut() else {
            return fail(StatusCode::CONFLICT, "The lesson changed while its figure was fixed.");
        };
        // The lesson may have been rewritten meanwhile; then this fix is for an old figure.
        let Some(lesson) = learn.concepts.iter_mut().find(|c| c.id == req.concept).and_then(|c| c.lesson.as_mut()).filter(|l| l.saved_at == req.saved_at) else {
            return fail(StatusCode::CONFLICT, "The lesson changed while its figure was fixed.");
        };
        let Some(figure) = lesson.interactive.as_mut() else {
            return fail(StatusCode::NOT_FOUND, "That lesson has no figure.");
        };
        figure.html = html;
        let lesson = lesson.clone();
        crate::saved::save_learn(&state.about().key, learn);
        return (StatusCode::OK, Json(serde_json::json!({ "concept": req.concept, "lesson": lesson })));
    }

    let problems: Vec<String> = req.problems.iter().take(12).map(|p| p.chars().take(200).collect()).collect();
    if problems.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "No layout problems were given.");
    }
    let base = state.provider.read().await;
    let Some(base) = &*base else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "No LLM set up yet.");
    };
    let job = format!("layout:{}", req.concept);
    if state.learn_busy.lock().unwrap_or_else(|e| e.into_inner()).insert(job.clone(), "layout").is_some() {
        return fail(StatusCode::CONFLICT, "That figure is already being fixed.");
    }
    let _job = LearnJob(&state, job);
    let chosen = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty() && *m != base.model()).map(|m| base.with_model(m));
    let provider: &dyn llm::LlmProvider = chosen.as_deref().unwrap_or(&**base);

    let html = match req.html {
        Some(h) => h,
        None => {
            let result = state.result.read().await;
            let lesson = result.learn.as_ref().and_then(|l| l.concepts.iter().find(|c| c.id == req.concept)).and_then(|c| c.lesson.as_ref());
            match lesson.and_then(|l| l.interactive.as_ref()) {
                Some(i) => i.html.clone(),
                None => return fail(StatusCode::NOT_FOUND, "That lesson has no figure."),
            }
        }
    };
    let reply = match provider.complete(&learn::layout_prompt(&html, &problems)).await {
        Ok(r) => r,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
    };
    let (fixed, used, skipped) = if reply.trim() == learn::NO_CHANGES { (html, 0, 0) } else { learn::apply_fixes(&html, &reply, |t| !t.trim().is_empty()) };
    eprintln!("perspica: suggested layout fixes for the figure: {used} applied, {skipped} skipped");
    (StatusCode::OK, Json(serde_json::json!({ "concept": req.concept, "html": fixed, "fixes": used })))
}

/// What each running Learn job is doing, so the viewer can say when a lesson is being checked.
async fn learn_status_handler(State(state): State<Arc<AppState>>) -> Json<HashMap<String, &'static str>> {
    Json(state.learn_busy.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

#[derive(Deserialize)]
struct DecisionsRequest {
    /// Model id; the provider's default when absent.
    #[serde(default)]
    model: Option<String>,
    /// Send all of the changed code, not just the provider's budget.
    #[serde(default)]
    full: bool,
}

/// Clears the Decisions busy flag when the run ends, however it ends.
struct DecisionsJob(Arc<AppState>);

impl Drop for DecisionsJob {
    fn drop(&mut self) {
        self.0.decisions_busy.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// The run goes on, and is saved, even if the page is reloaded while the model works.
async fn decisions_handler(State(state): State<Arc<AppState>>, Json(req): Json<DecisionsRequest>) -> (StatusCode, Json<serde_json::Value>) {
    tokio::spawn(decisions_run(state, req)).await
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": "The run stopped unexpectedly." }))))
}

/// Reads the agent sessions behind the change again, in full, and asks the model how it was decided.
async fn decisions_run(state: Arc<AppState>, req: DecisionsRequest) -> (StatusCode, Json<serde_json::Value>) {
    let fail = |code: StatusCode, msg: &str| (code, Json(serde_json::json!({ "error": msg })));
    let base = state.provider.read().await;
    let Some(base) = &*base else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "No LLM set up yet. Log in to Claude Code, set ANTHROPIC_API_KEY or OPENAI_API_KEY, or run Ollama.");
    };
    if state.decisions_busy.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return fail(StatusCode::CONFLICT, "Already looking for the decisions.");
    }
    let _job = DecisionsJob(state.clone());
    let chosen = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty() && *m != base.model()).map(|m| base.with_model(m));
    let provider: &dyn llm::LlmProvider = chosen.as_deref().unwrap_or(&**base);
    let Some(w) = state.result.read().await.source.window.clone() else {
        return fail(StatusCode::BAD_REQUEST, "Decisions come from your own Claude Code or Codex sessions, so they aren't available for this change.");
    };
    // The session gets about twice the room the code does: it's most of what the model reads.
    let budget = provider.context_budget() * 2;
    let trace = tokio::task::spawn_blocking(move || sessions::trace(&w.root, &w.changed, w.since, w.until, budget)).await.unwrap_or_default();
    if trace.is_empty() {
        return fail(StatusCode::NOT_FOUND, "No Claude Code or Codex session on this machine edited these files.");
    }
    let (prompt, sources) = {
        let result = state.result.read().await;
        let sources = result.file_sources();
        let input = intel::IntelInput {
            results: &result.results,
            sources: &sources,
            cross_file: &result.cross_file,
            author_context: result.source.author_context.as_deref(),
            requirements: &[],
            budget: (!req.full).then_some(provider.context_budget()),
        };
        (decisions::prompt(&input, &trace), sources)
    };
    let started = std::time::Instant::now();
    let reply = match provider.complete(&prompt).await {
        Ok(r) => r,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
    };
    let topics = match decisions::parse(&reply, &trace, &sources) {
        Ok(t) => t,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
    };
    let found = decisions::Decisions {
        provider: provider.name().to_string(),
        model: provider.model().to_string(),
        saved_at: crate::saved::now(),
        seconds: started.elapsed().as_secs(),
        events: trace.len(),
        topics,
    };
    crate::saved::save_decisions(&state.about().key, &found);
    state.result.write().await.decisions = Some(found.clone());
    (StatusCode::OK, Json(serde_json::json!({ "decisions": found })))
}

async fn learn_run(state: Arc<AppState>, req: LearnRequest) -> (StatusCode, Json<serde_json::Value>) {
    let fail = |code: StatusCode, msg: &str| (code, Json(serde_json::json!({ "error": msg })));
    let base = state.provider.read().await;
    let Some(base) = &*base else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "No LLM set up yet. Log in to Claude Code, set ANTHROPIC_API_KEY or OPENAI_API_KEY, or run Ollama.");
    };
    let job = req.concept.clone().unwrap_or_else(|| "outline".into());
    // One run per job. Lessons for different concepts can be written side by side.
    {
        let mut busy = state.learn_busy.lock().unwrap_or_else(|e| e.into_inner());
        if busy.contains_key(&job) {
            return fail(StatusCode::CONFLICT, "That's already being written.");
        }
        busy.insert(job.clone(), "writing");
    }
    let _job = LearnJob(&state, job);
    let chosen = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty() && *m != base.model()).map(|m| base.with_model(m));
    let provider: &dyn llm::LlmProvider = chosen.as_deref().unwrap_or(&**base);
    let started = std::time::Instant::now();

    // Build the prompt, then let go of the result while the model works,
    // so other requests (and other lessons finishing) aren't held up.
    let (prompt, paths, concept_title, visual, changed, repo_url) = {
        let result = state.result.read().await;
        let sources = result.file_sources();
        let input = intel::IntelInput {
            results: &result.results,
            sources: &sources,
            cross_file: &result.cross_file,
            author_context: result.source.author_context.as_deref(),
            requirements: &result.source.sessions.requirements,
            budget: (!req.full).then_some(provider.context_budget()),
        };
        let paths: Vec<String> = sources.iter().map(|s| s.0.clone()).collect();
        let changed = learn::changed_lines(&input);
        let repo_url = result.source.repo_url.clone();
        match &req.concept {
            None if learn::mechanical_only(&input) => (None, paths, None, String::new(), changed, repo_url),
            None => (Some(learn::outline_prompt(&input)), paths, None, String::new(), changed, repo_url),
            Some(id) => {
                let Some(learn) = &result.learn else {
                    return fail(StatusCode::BAD_REQUEST, "Find the concepts first.");
                };
                let Some(concept) = learn.concepts.iter().find(|c| &c.id == id) else {
                    return fail(StatusCode::NOT_FOUND, "That concept isn't in the current list. Reload the page.");
                };
                let others: Vec<&str> = learn.concepts.iter().filter(|c| &c.id != id).map(|c| c.title.as_str()).collect();
                let concept = if req.text_only { learn::Concept { visual: "none".into(), ..concept.clone() } } else { concept.clone() };
                (Some(learn::lesson_prompt(&input, &concept, &others, repo_url.as_deref())), paths, Some(concept.title.clone()), concept.visual.clone(), changed, repo_url)
            }
        }
    };
    let response = match &prompt {
        Some(p) => match provider.complete(p).await {
            Ok(r) => Some(r),
            Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
        },
        None => None,
    };

    // A lesson's links are checked before the result is locked: the sites can be slow.
    let lesson = match (&req.concept, &response) {
        (Some(_), Some(r)) => match learn::parse_lesson(r, provider.model(), &visual) {
            Ok(draft) => {
                _job.set("checking");
                let mut l = learn::check(provider, prompt.as_deref().unwrap_or_default(), r, draft, &visual).await;
                learn::check_sources(&mut l, repo_url.as_deref()).await;
                Some(l)
            }
            Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
        },
        _ => None,
    };
    let seconds = started.elapsed().as_secs();
    let mut result = state.result.write().await;
    match (&req.concept, response) {
        (None, response) => {
            let (nothing, concepts) = match response {
                Some(r) => match learn::parse_outline(&r, &paths, changed) {
                    Ok(parsed) => parsed,
                    Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
                },
                None => (Some(learn::NOTHING_MECHANICAL.to_string()), vec![]),
            };
            let found = learn::Learn {
                provider: provider.name().to_string(),
                model: provider.model().to_string(),
                saved_at: crate::saved::now(),
                nothing,
                concepts,
            };
            crate::saved::save_learn(&state.about().key, &found);
            result.learn = Some(found.clone());
            (StatusCode::OK, Json(serde_json::json!({ "learn": found, "seconds": seconds })))
        }
        (Some(id), Some(_)) => {
            let Some(lesson) = lesson else {
                return fail(StatusCode::INTERNAL_SERVER_ERROR, "No lesson was written.");
            };
            // The concepts may have been looked for again while this lesson was written.
            let Some(learn) = result.learn.as_mut() else {
                return fail(StatusCode::CONFLICT, "The concept list changed while this was written.");
            };
            let Some(concept) = learn.concepts.iter_mut().find(|c| &c.id == id && Some(&c.title) == concept_title.as_ref()) else {
                return fail(StatusCode::CONFLICT, "The concept list changed while this was written.");
            };
            concept.lesson = Some(lesson.clone());
            crate::saved::save_learn(&state.about().key, learn);
            (StatusCode::OK, Json(serde_json::json!({ "concept": id, "lesson": lesson, "seconds": seconds })))
        }
        (Some(_), None) => fail(StatusCode::INTERNAL_SERVER_ERROR, "No lesson was written."),
    }
}

#[derive(Deserialize)]
struct QuizRequest {
    answers: Vec<github::QuizAnswer>,
    /// The diff they're about, as the page has it.
    #[serde(default)]
    key: Option<String>,
}

/// The author's quiz answers, kept so a PR comment can carry their score. Only first tries count.
async fn quiz_handler(State(state): State<Arc<AppState>>, Json(req): Json<QuizRequest>) -> Json<serde_json::Value> {
    let key = saved_id(req.key, &state.about().key);
    let _ = tokio::task::spawn_blocking(move || crate::saved::add_quiz(&key, &req.answers)).await;
    Json(serde_json::json!({ "ok": true }))
}

#[derive(Deserialize)]
struct ProgressRequest {
    progress: serde_json::Value,
    /// The review the page has open, which another tab may have replaced with a different branch's.
    #[serde(default)]
    review: Option<String>,
}

/// What the viewer has marked as viewed and checked, so another port or browser starts where this one stopped.
async fn progress_handler(State(state): State<Arc<AppState>>, Json(req): Json<ProgressRequest>) -> Json<serde_json::Value> {
    let review = saved_id(req.review, &state.about().review);
    // One write at a time, in the order they came.
    let _one = state.progress_lock.lock().await;
    let _ = tokio::task::spawn_blocking(move || crate::saved::save_progress(&review, &req.progress)).await;
    Json(serde_json::json!({ "ok": true }))
}

#[derive(Deserialize, Default)]
struct PrRequest {
    /// Ask GitHub again rather than use what it said last.
    #[serde(default)]
    fresh: bool,
}

/// The pull request this review can be posted to, from GitHub (through `gh`), with what's needed to post.
async fn pr_state(state: &Arc<AppState>, fresh: bool) -> Result<github::PrState, String> {
    let mut cached = state.pr.lock().await;
    let about = state.about();
    let Some(mut share) = about.share.clone() else {
        return Err("Only the review of a pull request, or of a branch with one, can be posted.".into());
    };
    if let (Some(pr), false) = (cached.as_ref(), fresh) {
        return Ok(pr.clone());
    }
    // Committing the code that's open here doesn't change it, so there's nothing to refresh.
    if share.pr.is_none() && look(state).await.is_ok_and(|now| now.key == about.key) {
        if let Some(t) = about.target.clone() {
            share.head = tokio::task::spawn_blocking(move || git::reviewed_commit(&t)).await.map_err(|e| e.to_string())?;
        }
    }
    let pr = tokio::task::spawn_blocking(move || github::pr_state(&share)).await.map_err(|e| e.to_string())??;
    *cached = Some(pr.clone());
    Ok(pr)
}

async fn score(state: &AppState) -> github::Score {
    let key = state.about().key.clone();
    let answers = tokio::task::spawn_blocking(move || crate::saved::load_quiz(&key)).await.unwrap_or_default();
    github::author_score(state.result.read().await.learn.as_ref(), &answers)
}

async fn pr_handler(State(state): State<Arc<AppState>>, Json(req): Json<PrRequest>) -> (StatusCode, Json<serde_json::Value>) {
    if state.about().share.is_none() {
        return (StatusCode::OK, Json(serde_json::json!({ "available": false })));
    }
    match pr_state(&state, req.fresh).await {
        Ok(pr) => (StatusCode::OK, Json(serde_json::json!({
            "available": true,
            "pr": pr,
            "settings": crate::saved::load_post_settings(),
            "score": score(&state).await,
        }))),
        Err(e) => (StatusCode::OK, Json(serde_json::json!({ "available": false, "error": e }))),
    }
}

#[derive(Deserialize)]
struct PostRequest {
    settings: github::PostSettings,
}

/// The comment these settings make, and how GitHub shows it.
async fn build_comment(state: &Arc<AppState>, settings: &github::PostSettings) -> Result<(github::PrState, github::Stamp, Vec<String>), String> {
    let pr = pr_state(state, false).await?;
    let score = score(state).await;
    let used = github::effective(settings, &pr);
    let result = state.result.read().await;
    let stamp = github::stamp(&result, &used, score, &pr.head, &format!("{}/files", pr.url));
    let notes = github::notes(&pr, settings, &result, score, &stamp);
    Ok((pr, stamp, notes))
}

async fn pr_preview_handler(State(state): State<Arc<AppState>>, Json(req): Json<PostRequest>) -> (StatusCode, Json<serde_json::Value>) {
    match build_comment(&state, &req.settings).await {
        Ok((pr, stamp, notes)) => {
            let markdown = github::preview(&stamp, pr.action);
            let (repo, md) = (pr.repo.clone(), markdown.clone());
            let html = tokio::task::spawn_blocking(move || github::render_html(&repo, &md)).await.ok().flatten();
            (StatusCode::OK, Json(serde_json::json!({
                "markdown": markdown, "html": html, "notes": notes,
                "chars": github::comment(&stamp, pr.action).len(),
                "describe": github::describe(&stamp),
            })))
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e }))),
    }
}

async fn pr_post_handler(State(state): State<Arc<AppState>>, Json(req): Json<PostRequest>) -> (StatusCode, Json<serde_json::Value>) {
    // Ask GitHub again: the branch may have been pushed, or the comment posted, since the page loaded.
    if let Err(e) = pr_state(&state, true).await {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })));
    }
    let (pr, stamp) = match build_comment(&state, &req.settings).await {
        Ok((pr, stamp, _)) => (pr, stamp),
        Err(e) => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e }))),
    };
    if let Some(p) = &pr.problem {
        return (StatusCode::CONFLICT, Json(serde_json::json!({ "error": p })));
    }
    let body = github::comment(&stamp, pr.action);
    let posted = { let pr = pr.clone(); tokio::task::spawn_blocking(move || github::post(&pr, &body)).await };
    match posted {
        Ok(Ok(url)) => {
            crate::saved::save_post_settings(&req.settings);
            let updated = pr.comment.is_some();
            let _ = pr_state(&state, true).await;
            (StatusCode::OK, Json(serde_json::json!({ "url": url, "updated": updated })))
        }
        Ok(Err(e)) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({ "error": e }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": e.to_string() }))),
    }
}

#[cfg(test)]
mod tests {
    use super::HIGHLIGHT_JS;

    /// The viewer only highlights a language the bundle has registered. Anything else shows as plain text,
    /// so a language added to app.js's maps must be in the bundle too.
    #[test]
    fn the_bundle_has_every_grammar_the_viewer_asks_for() {
        let app = include_str!("../web/app.js");
        let mut asked = Vec::new();
        for map in ["const LANG_MAP = {", "const EXT_MAP = {"] {
            let start = app.find(map).unwrap_or_else(|| panic!("{map} not in app.js")) + map.len();
            let body = &app[start..start + app[start..].find('}').unwrap()];
            asked.extend(body.split(',').filter_map(|pair| pair.split(':').nth(1)).map(|v| v.trim().trim_matches('\'').to_string()));
        }
        assert!(asked.len() > 20, "{asked:?}");
        let missing: Vec<&String> = asked.iter()
            .filter(|l| !HIGHLIGHT_JS.contains(&format!("grmr_{l}:")) && !HIGHLIGHT_JS.contains(&format!("registerLanguage(\"{l}\"")))
            .collect();
        assert!(missing.is_empty(), "not in highlight.min.js: {missing:?}");
    }
}
