# perspica on GitHub

## Posting a review

To post on your own pull request, run `perspica --pr 123 --post` or click "Post to PR" in the viewer. perspica shows you a preview first and posts with the `gh` CLI. Posting again updates the same comment.

Posting doesn't run a model. If you've already run Analyze or Learn on this diff, the comment includes the summary, the model's notes and a short version of the lessons. Otherwise it has perspica's own findings.

perspica remembers these options for next time, and the viewer has the same choices.

| Option | Default | What it does |
|---|---|---|
| `--concerns` | on | Includes the "Worth checking" list from Analyze |
| `--lessons` | on | Includes the lessons and their quiz |
| `--quiz-score` | on | Shows your score, once you've answered every question |
| `--ask-quiz` | off | Suggests that reviewers take the quiz |
| `--require-quiz` | off | Makes the perspica check wait until a reviewer has passed the quiz |

Add `=false` to turn one off, for example `--lessons=false`. If the repository requires the author's quiz, the lessons and score are always included. `--yes` posts without asking.

`--require-quiz` needs the Action. Anyone but the author can answer by starting a comment or review with `/quiz 1a 2c 3b`, and the check replies with what they missed. The correct answers can be found in the comment's source, so a pass isn't proof that someone understood the change.

Your sessions and Decisions aren't posted. See [Privacy](privacy.md) for what else is in the comment.

## Setting up the Action

1. Run `perspica github init` in your repository. It writes `.github/workflows/perspica.yml` and `perspica-fork.yml`, which handles pull requests from forks.
2. Commit both files and merge them into your default branch.
3. If you want the quiz to block merging, open Settings, then Branches, and edit the rule for your default branch. Turn on "Require status checks to pass before merging" and add `perspica`. It appears in the list after the workflow has run once.

<details>
<summary>Manual setup</summary>

Save these two files if you'd rather not install perspica.

`.github/workflows/perspica.yml`:

```yaml
name: perspica
on:
  pull_request:
    types: [opened, synchronize, reopened]
  issue_comment:
    types: [created, edited]
  pull_request_review:
    types: [submitted]
permissions:
  contents: read
  pull-requests: write
  issues: write
  checks: write
  statuses: write
concurrency:
  group: perspica-${{ github.event.pull_request.number || github.event.issue.number }}
jobs:
  update:
    if: >-
      github.event_name == 'pull_request' || github.event_name == 'pull_request_review' ||
      (github.event.issue.pull_request && (contains(github.event.comment.body, 'perspica:data') || contains(github.event.comment.body, '/quiz')))
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: sshah03/perspica@v0.7.0
        with:
          require-author-quiz: "false"
```

`.github/workflows/perspica-fork.yml`:

```yaml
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
  group: perspica-fork-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}
jobs:
  update:
    if: >-
      toJSON(github.event.workflow_run.pull_requests) == '[]' &&
      (github.event.workflow_run.event == 'pull_request' || github.event.workflow_run.event == 'pull_request_review')
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: sshah03/perspica@v0.7.0
        with:
          require-author-quiz: "false"
```

</details>

## What the Action does

It runs when a pull request is opened or updated, when a review is submitted, and when a comment has quiz answers or a posted review. It sets a commit status called `perspica` and a check called `perspica review`.

If the author has posted a review, the check shows it, and says so if there have been commits since. Otherwise perspica runs its own review without a model. The check then lists what's mechanical, what's in tests and which files are safe to skim. Calls and references the change may have broken are marked on their lines.

These findings don't fail the check. Only a quiz requirement keeps it waiting.

The Action needs permission to write comments, checks and statuses. It reads the pull request's code and never runs it.

By default GitHub gives workflows a read-only token on pull requests from forks, so the second workflow runs from your default branch and updates the check.

After upgrading perspica, run `perspica github init` again to update the workflows, or let Dependabot update the `uses` lines. If you require the author's quiz, pass that flag again.

## Requiring the author's quiz

Run `perspica github init --require-author-quiz`, or set `require-author-quiz: "true"` in both workflows.

The check then waits until the author has posted a review with every quiz question answered correctly. To try again, the author clicks "Start over" on the concept in Learn and posts once more. If Learn found nothing to teach, posting that result passes the check. A pass still counts after new commits.
