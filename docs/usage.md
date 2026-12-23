# Using perspica

## Install

```bash
cargo install perspica
```

Or with Homebrew:

```bash
brew install sshah03/perspica/perspica
```

The install script puts the binary in `~/.local/bin`:

```bash
curl -fsSL https://raw.githubusercontent.com/sshah03/perspica/main/install.sh | sh
```

You can download a binary for macOS, Linux or Windows from [Releases](https://github.com/sshah03/perspica/releases), or build from source. The build writes `target/release/perspica`.

```bash
git clone https://github.com/sshah03/perspica && cd perspica
cargo build --release
```

## Choosing what to review

With no arguments, perspica reviews your current branch against the point where it left the repository's default branch. Uncommitted and untracked files are included.

```bash
perspica --branch develop        # compare with another base branch
perspica --staged                # staged changes
perspica --git                   # uncommitted changes only
perspica --git main...feature    # what feature changed since it left main
perspica --git HEAD~3            # the working tree against a commit
perspica --pr 123                # a GitHub pull request, using the gh CLI
perspica old.ts new.ts           # two files
```

Add `--web` to any of these to open the viewer. It uses port 7890, or the next free one, and `--port` picks another. `--no-open` starts it without opening a browser tab. When you compare two files, `--language` sets their language if perspica gets it wrong.

If the code changes while the viewer is open, a notice in the corner offers to refresh. Nothing moves until you do, and what you've marked as viewed stays marked unless that code changed. A pull request opened with `--pr` stays at the commit it was at, so run perspica again for a newer one.

`perspica --help` lists the review options.

## What it recognizes

- renames, including when the code was edited too
- signature changes, and whether a new parameter is required or optional
- code moved within a file or to another one
- functions extracted from other functions
- imports and dependencies added or removed
- logic changes in each function or method
- formatting, comment-only edits and generated files

It also searches the rest of the repository for names that were renamed or removed but are still used, and for calls that no longer match.

## Output

The terminal shows the first 40 lines of new and deleted files. Use `--full-diff` for the rest, and `--show-noise` to expand mechanical changes.

`--format html` saves the viewer as one file you can share. It includes any saved analysis and lessons, and leaves out your agent sessions. The file is called `perspica-review.html` unless you set `--out`. Add `--with-checks` to include what the checks in Preview showed. That puts their pictures, output and commands in the file, so look through them before you share it.

`--json` prints the review as JSON. If you made the change with Claude Code or Codex, the JSON includes your prompts. If you plan to share it, use `--no-sessions` and leave out `-s` and `-d`.

Both contain the full old and new text of every changed file. See [Privacy](privacy.md) before sharing either.

## Viewer shortcuts

| Key | Action |
|---|---|
| `j` / `k` | Next or previous change |
| `n` / `p` | Next or previous file or section |
| `v` | Mark as viewed and go to the next unviewed one |
| `o` | Show only the current file or section |
| `f` / `i` / `r` | By file, by category (by intent after Analyze) or reading order |
| `m` | Show or hide mechanical changes |
| `u` / `s` | Unified or split |
| `b` | Show or hide the sidebar |
| `w` | Wrap long lines |
| `t` | Light or dark theme |
| `/` | Filter files and changes |
| `l` | Switch between Review and Learn |
| `d` | Switch to Decisions and back |
| `x` | Switch between Review and Preview |
| `r` / `w` | Yes or no to a difference, in Preview |
| `e` / `q` | Explanation or quiz, in Learn |
| `?` | All shortcuts |

## Copying findings for an agent

"Copy as a prompt" in the "Before merging" box turns the unchecked findings into a prompt for a coding agent. You can edit it before copying.

## File roles

perspica labels each file as source, test, docs, generated or vendored, based on its path and any markers left by code generators. Generated and vendored files are folded.

You can override the label in `.gitattributes` with `linguist-generated`, `linguist-vendored` or `linguist-documentation`, or with perspica's own attribute:

```
schema/*.ts    perspica-role=generated
e2e/**         perspica-role=test
```

The values are `source`, `test`, `docs`, `generated` and `vendored`.
