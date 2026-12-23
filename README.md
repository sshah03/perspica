<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" width="380" alt="perspica">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/sshah03/perspica/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/sshah03/perspica/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://crates.io/crates/perspica"><img alt="crates.io" src="https://img.shields.io/crates/v/perspica.svg"></a>
  <a href="https://github.com/sshah03/perspica/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/sshah03/perspica"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Status: beta" src="https://img.shields.io/badge/status-beta-orange.svg">
</p>

perspica is a local code review tool for Git. It identifies what changed in the code and follows the calls between changed functions. It can also flag problems a diff doesn't show, such as a caller that wasn't updated when a function gained a required parameter.

If your project is an app, an API or a command, perspica can also run the versions from before and after a change and show you what's different.

It runs in your terminal or browser and doesn't need an LLM or API key.

## Install

```bash
cargo install perspica
```

Or with Homebrew:

```bash
brew install sshah03/perspica/perspica
```

You can also [download a binary](https://github.com/sshah03/perspica/releases) for macOS, Linux or Windows, or see [other ways to install](docs/usage.md#install).

## Usage

Run `perspica` inside a Git repository to review your current branch, including uncommitted and untracked files.

```bash
perspica                  # review in the terminal
perspica --web            # open the viewer in your browser
perspica --staged --web   # staged changes only
perspica --pr 123 --web   # a GitHub pull request, using the gh CLI
```

You can [try the viewer on real pull requests](https://sshah03.github.io/perspica/) without installing anything.

## Reviewing a change

Reading order starts at the entry points and follows the changed functions they call. Click the function count next to an entry point to see only that part of the diff.

Here `get_pager_file` leads to Click's pager implementations. Each one shows a path from a changed test. perspica traces these calls in the code and doesn't run your tests.

[![Following a change from get_pager_file to _tempfilepager in the perspica viewer](docs/media/perspica-demo.gif)](docs/media/perspica-demo.mp4)

<sub>[pallets/click#3767](https://github.com/pallets/click/pull/3767), also [as an MP4](docs/media/perspica-demo.mp4)</sub>

Formatting, comment-only edits and code that moved without changing are folded or dimmed. If a function moved and was also edited, Compare shows the edits against the old version.

The "Before merging" box lists references to names that no longer exist, calls that don't match a new signature, and code the change left unused. Click one to see the code, even when it's in a file outside the diff.

## Reviewing an update

Mark files or sections as viewed while you read. If you finish a review and the branch changes later, perspica shows what's new and folds the changes you've already seen.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/since-review-dark.jpg">
  <img alt="A review reopened after new commits, showing only the new edits. Six of the nine files are still marked as viewed." src="docs/images/since-review-light.jpg">
</picture>

## Seeing what a change does

Preview runs your code from before and after the change and does the same things in both. It compares pages, API answers and what a command prints, and you say which differences you want. You can also use both versions side by side, or send a request to both.

In this change, listmonk starts asking for your current password before it sets a new one. The old version saves a new password without it.

[![Changing a password in listmonk before and after a change. The old version takes a new password without the current one, and the new version asks for it.](docs/media/perspica-preview-demo.gif)](docs/media/perspica-preview-demo.mp4)

<sub>A change in [knadh/listmonk](https://github.com/knadh/listmonk/commit/4215a1c), also [as an MP4](docs/media/perspica-preview-demo.mp4)</sub>

You or a coding agent write down what to compare, in a file in your repository. Running it uses no tokens, and nothing runs before you press a button. [How Preview works](docs/preview.md).

Preview is new in 0.8, and [feedback is welcome](https://github.com/sshah03/perspica/issues).

## Optional LLM features

These use Claude Code, an Anthropic or OpenAI API key, or a local model through Ollama. See [model setup](docs/llm.md).

Analyze writes a summary and groups the changes by intent. It also suggests what to check, and the viewer keeps those notes separate from what perspica found in the code.

Learn explains the concepts a change depends on, with a short quiz and sometimes an interactive figure. This one is from a Flask change that passes the application context to the dispatch methods.

[![A Learn lesson replaying a Flask request before and after the change](docs/media/perspica-learn-demo.gif)](docs/media/perspica-learn-demo.mp4)

<sub>[pallets/flask#5818](https://github.com/pallets/flask/pull/5818), also [as an MP4](docs/media/perspica-learn-demo.mp4)</sub>

If you made the change with Claude Code or Codex, Decisions reads your local session and separates the choices you made from the ones the agent made. Turn off session reading with `--no-sessions`.

The [privacy page](docs/privacy.md) lists what is sent to the model.

## GitHub Action

The Action runs perspica on every pull request and marks calls and references the change may have broken. It doesn't use a model.

```bash
perspica github init
```

This writes two workflow files for you to commit. You can also post a review on your own pull request with `perspica --pr 123 --post`. [More about both](docs/github.md).

## Languages

TypeScript and JavaScript (including TSX and JSX), Python, Rust, Go, Java, Kotlin, Scala, C#, C, PHP and Ruby. Files in other languages are shown as ordinary line diffs.

## Documentation

- [Command line, shortcuts and file roles](docs/usage.md)
- [Preview](docs/preview.md)
- [LLM setup, Learn and Decisions](docs/llm.md)
- [Pull request comments and the GitHub Action](docs/github.md)
- [Privacy](docs/privacy.md)
- [How it works, accuracy and development](docs/how-it-works.md)

If something looks wrong, please [open an issue](https://github.com/sshah03/perspica/issues).

## License

[MIT](LICENSE)
