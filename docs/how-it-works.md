# How perspica works

`perspica-core` is a library that takes source text and returns structured results. It doesn't read files or use the network.

It parses the old and new versions of each file with tree-sitter and gives every function, type and import a fingerprint that ignores formatting and comments. Items are matched between versions by name. For renames, perspica compares their structure, and how similar they are if the code changed too. Each difference is then linked to the lines it covers. Generated, vendored and very large files aren't parsed.

A second pass finds code that moved between files, names that were removed but are still used, and calls that no longer match a changed signature. It also builds the call graph behind the reading order and the test paths.

`perspica` is the command-line tool. It reads the change from Git, prints it or serves the viewer, and runs the LLM features. If the model refers to a change that doesn't exist, that part is dropped. perspica can't check whether the rest of what it writes is correct.

## Accuracy

perspica builds the call graph from names and imports. It can miss a call or link the wrong function.

We compared it with compiler indexes on 241 merged pull requests from public Go, Rust, Python, TypeScript and JavaScript projects. The indexes came from rust-analyzer, the Go and TypeScript type checkers, and Pyright. They confirmed 973 of the 1,061 calls perspica used in its reading order and test paths (92%).

This doesn't measure how many calls perspica missed, or the accuracy of the other findings. Java, Kotlin, Scala, C#, C, PHP and Ruby weren't part of the comparison.

## Code layout

| Path | Contents |
|---|---|
| `crates/perspica-core/src` | Parsing, matching, classification, cross-file passes and language support |
| `crates/perspica-cli/src` | Git, terminal output, the web server, Preview, LLM features and GitHub |
| `crates/perspica-cli/web` | The viewer, with no build step |
| `crates/perspica-cli/prompts` | Learn's prompts, shared with [teach-me](https://github.com/sshah03/teach-me) through `scripts/teach-me-sync.py` |
| `tests/viewer` | Tests that open the viewer in Chrome |
| `tests/fixtures` | Small cases for each kind of change, and real pull requests in `real` |

## Development

`cargo test` runs all the tests, including real pull requests from [Flask](https://github.com/pallets/flask/pull/5928) and [ky](https://github.com/sindresorhus/ky/pull/881).

The viewer's files are compiled into the binary, so run `cargo build` after changing them. The viewer's own tests run in Chrome and need Node:

```bash
cargo build && node --test tests/viewer/*.test.mjs
```

Syntax highlighting uses a bundled copy of [highlight.js](https://highlightjs.org) (BSD-3-Clause).
