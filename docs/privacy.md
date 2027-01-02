# Privacy

Terminal reviews run locally. `--pr`, the viewer and the LLM features also use the network.

## What leaves your machine

| Action | What is sent | Where |
|---|---|---|
| Terminal review | Nothing | |
| `--pr` | A request for the pull request, and a `git fetch` | GitHub and your `origin` remote |
| Opening the viewer on a branch or pull request | A lookup of the pull request, its comments and workflow, and your GitHub login, through the `gh` CLI | GitHub |
| Analyze or `-s` | See below | Your model |
| Learn | See below | Your model, and the sites it links to |
| Find decisions | See below | Your model |
| Write checks | See below | Claude Code |
| Running checks, App and API | Nothing from perspica. Your own app and commands may use the network. | |
| "Post to PR" in the viewer | The draft comment, when the preview opens, so GitHub can format it. The comment itself when you confirm. | GitHub |
| `--post` | The comment, when you confirm | GitHub |

The viewer also checks which model providers are available. If you've set `OLLAMA_HOST`, that includes a request to that machine.

[Provider order](llm.md#provider-order) explains which model perspica uses. With Ollama, requests go to your Ollama server, which forwards them if you pick one of its cloud models.

### Analyze

Analyze sends the list of changes, the changed code with some lines around it (all of it for a new or deleted file), and the pull request's title and description or your commit messages. It can include whole functions when they're short, and lines from other files that still use a renamed or removed name. If you made the change with Claude Code or Codex, it also sends your prompts from those sessions.

Thorough can also send definitions, references and whole changed files of up to 200 lines.

### Learn

Learn sends the same things when it looks for concepts. For each lesson it sends them again, usually with only the code of the files the concept appears in. The lesson is then sent back to the model to be checked.

perspica opens each documentation link in a lesson to make sure it works, and may ask GitHub for the project's website. This happens with local models too.

### Decisions

"Find decisions" sends a shortened transcript of the session. It can include your messages, the agent's notes, its commands and their output. It also sends the list of changes, the changed code, and the pull request's description or your commit messages.

### Preview

"Write checks" sends the changed code, the names and places of what changed, and the pull request's description or your commit messages. If you made the change with Claude Code or Codex, it also sends your prompts from those sessions. Claude Code can then read any file in the repository. It can only write in `.perspica/`, and it can't run commands.

`.perspica/preview.json` can quote what you asked for. It's an ordinary file in your repository, so read it before you commit it.

## Agent sessions

perspica looks for sessions in `~/.claude/projects` and `~/.codex/sessions`, or wherever `CLAUDE_CONFIG_DIR` and `CODEX_HOME` point. It only does this when you're reviewing uncommitted changes, or when one of the commits has your Git name or email. It tells you when it finds prompts to use.

`--no-sessions` turns this off. It doesn't remove an analysis or decisions you saved earlier, and a saved analysis can contain quotes from your prompts.

## Sharing a review

HTML exports and GitHub comments leave out your sessions, Decisions and Preview. The exception is `--with-checks`, which puts what the checks in Preview showed in an HTML export, with their pictures, output and commands. The model can see your prompts while it writes an analysis or a lesson, so perspica also removes sentences that quote them or mention what you asked for, and tells you how many it removed. It can miss short quotes and paraphrases. It also only checks against prompts it read in the same run, so don't combine `--no-sessions` with sharing an analysis you made without it. Read the result before you share it.

JSON output can include your prompts. If you plan to share it, use `--no-sessions` and leave out `-s` and `-d`.

HTML and JSON contain the full old and new text of every changed file, and lines from other files that use a renamed or removed name.

A posted comment also has data that the preview doesn't show, such as file names, line numbers and the quiz answers. The Action reads it to update the check. If you include your quiz score, its badge is an image from shields.io. A repository that requires the author's quiz always gets your lessons and score, whatever you chose.

## Where results are saved

Analyses, lessons, decisions and Preview's results, with pictures of the pages, are saved in `.git/perspica/`. If you compare two files outside a repository, they go in your cache directory. Quiz answers and what you've viewed are saved there and in the browser. Claude Code may also keep its own transcript of each request.

Preview keeps its two copies of your repository in `~/.cache/perspica/preview`, with the ignored files you list under `share`. Pictures you copy for an agent go in `.perspica/pictures`, which Git ignores.

## The viewer

The viewer listens on `127.0.0.1` and only accepts requests addressed to it. It blocks requests from other sites that would change something or start an analysis. The viewer and HTML exports come with everything they need. The preview in "Post to PR" can load images, such as the quiz badge.

The interactive figures in Learn are written by the model, so they run in a sandboxed frame that can't read the rest of the page or make network requests.
