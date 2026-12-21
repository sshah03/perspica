# LLM features

Analyze, Learn and Decisions need a model.

## Setup

If perspica doesn't find any of these, Analyze shows the steps, and "Check again" picks up a new login or Ollama without a restart.

### Claude Code

perspica uses your Claude Code login, so you don't need an API key. Install [Claude Code](https://claude.com/claude-code) and run `claude auth login`. If you log in with a Claude plan, requests count toward its usage.

### An API key

Add the key to your shell profile and open a new terminal:

```bash
export ANTHROPIC_API_KEY="your-key"    # or OPENAI_API_KEY
```

You can also pass `--api-key`, but that leaves the key in your shell history.

### Ollama

Install [Ollama](https://ollama.com), download a model and keep Ollama running:

```bash
ollama pull gemma4:12b
```

If you've downloaded several models, perspica picks one, and you can choose another in the viewer or with `--model`. `gemma4:12b` needs about 16 GB of RAM, and `qwen3-coder:30b` needs about 32 GB. Set `OLLAMA_HOST` if Ollama runs on another machine.

### Provider order

If you have more than one, perspica uses the first it finds in this order:

1. `--api-key`, which is an Anthropic key unless you add `--provider openai`
2. `--provider ollama`, which doesn't need a key
3. `PERSPICA_API_KEY`, which is an Anthropic key unless you set `PERSPICA_PROVIDER`
4. `ANTHROPIC_AUTH_TOKEN`
5. `ANTHROPIC_API_KEY`
6. `OPENAI_API_KEY`
7. Claude Code
8. Ollama

## Analyze

Click Analyze in the viewer, or pass `-s` in the terminal. The model writes a summary and groups the changes by intent. Most groups get a risk level and something to verify. The viewer marks the model's notes as unverified.

Thorough (`-d`) takes longer. With Claude, the model can ask for definitions and small files from the change before it answers. Other models get an outline of the changed files and the smallest ones in full.

The default Claude model is `claude-opus-5-5`. You can choose another in the viewer or with `--model`:

```bash
perspica -s --model claude-sonnet-5-5
```

By default perspica sends up to about 100,000 characters of code, or 16,000 to a local model. If your change is larger, the viewer tells you how large it is and offers to send all of it. `--full-context` does the same in the terminal. Otherwise the model is told which files it can't see.

Results are saved in `.git/perspica/`, so opening the same diff again doesn't make another request. `--fresh` runs the analysis again, and so does asking for a different model or switching to Thorough.

## Learn

Learn picks up to three concepts that you need to understand the change, such as an algorithm or a protocol rule. If the change doesn't need any background, it says there's nothing to learn.

A lesson explains the concept and shows where it appears in the change, with links to the code and to documentation. Some lessons have an interactive figure. Most end with a quiz of up to three questions.

Lessons are written when you first open a concept, then saved with the analysis. The model also checks each lesson against the code, so one with a figure can take a few minutes. Choose "Text only" to skip the figures. "Rewrite" generates another version.

Learn uses Claude Sonnet by default when it's available.

In the terminal, `perspica learn` prints the lessons as text and then asks the questions one at a time. It accepts the same options as a review, for example `perspica learn --pr 123`. The lessons and your answers also show up in the viewer. When it isn't run in an interactive terminal, it prints the questions you haven't answered, without the answers.

## Agent sessions

If you made a change with Claude Code or Codex on this machine, perspica can read the sessions that edited those files and show the prompts you wrote.

Analyze can then mark a group of changes as "asked", "partly asked" or "agent's call", with a quote from your prompt where there is one.

"Find decisions" in the Decisions tab sends the session and the changed code to your model in one request. It groups the choices by topic and shows who made each one, with a timeline of how they were made. Quotes that aren't in the session are dropped.

This only works for your own changes, meaning uncommitted work or commits you authored. Decisions are left out of HTML exports and GitHub comments. Pass `--no-sessions` to turn off session reading.
