# Preview

Preview runs your code from before and after a change and shows you what each version does. It covers pages, API answers and what a command prints.

It's new, so expect rough edges. If it gets something wrong in your project, please [open an issue](https://github.com/sshah03/perspica/issues).

Open the viewer with `perspica --web` and switch to Preview at the top, or press `x`. Nothing runs until you press a button.

## What you need

- A branch or local changes. Preview isn't offered with `--pr`, because it would run someone else's code. If you trust a pull request, check it out and open it from there.
- Chrome, for checks that open a page. Set `CHROME` to its path if perspica doesn't find it.
- macOS or Linux for those same checks. They don't work on Windows yet.
- Room on your disk for two copies of the project and what they build.

## Checks

A check is one thing someone does with your product, such as adding a payment or calling an endpoint. Checks live in `.perspica/preview.json`, together with how your app is built and started.

"Write checks" has Claude Code write that file. This uses your tokens, usually more than a lesson in Learn does, and it stops by itself at $5 of usage. If you use another agent, copy the prompt and paste it there. You can also write the file yourself.

perspica shows you every command in the file before it runs them for the first time, and again when they change. Read them first. They run on your machine and can do anything a command you type can do.

"Run all checks" uses no tokens. The old version runs twice, so perspica can leave out what differs every time, like clock times and random ids. The new version runs once, and some checks that come out different or fail get a second try. A quick command whose output varies runs three more times in each version, when the checks don't need your app to be running. When something differs that wasn't meant to, the old version runs once more as well, in case the page picks something at random. After a check that saves something, both versions start again with fresh data.

The results are grouped by whether you wanted the difference. The ones nobody expected come first, then checks that only the old version can finish. For each difference, answer whether it's what you want. What you turn down can be copied as a prompt for your agent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/preview-dark.jpg">
  <img alt="Preview with a chart before and after a change. The bars are missing before it and drawn after it." src="images/preview-light.jpg">
</picture>

<sub>[chartjs/Chart.js#12704](https://github.com/chartjs/Chart.js/pull/12704)</sub>

Differences you haven't answered are also listed under "Before merging" in Review.

## App and API

App shows the old and the new version next to each other, so you can click around in both. API sends a request you write to both and compares the answers. Neither needs any checks, only how the app starts.

You can also open a check in App, and have its steps done for you.

## The file

```json
{
  "setup": ["npm ci", "npm run build"],
  "share": [".env"],
  "start": { "run": "npm start", "ready": "/" },
  "logins": {
    "member": {
      "page": "/login",
      "steps": [{ "fill": "#user", "with": "ada" }, { "fill": "#password", "with": "test" }, { "click": "button" }, { "wait": ".account" }]
    }
  },
  "checks": [
    { "title": "Ask for a refund", "as": "member", "expect": "change", "page": "/refunds/12", "steps": [{ "fill": "#reason", "with": "Broken" }, { "click": "button.submit" }, { "wait": "text=on its way" }] },
    { "title": "Pay with an expired card", "expect": "same", "request": { "method": "POST", "path": "/api/pay", "body": { "card": "expired" } } },
    { "title": "Export orders", "expect": "same", "command": "node cli.js export" }
  ]
}
```

| Key | What it's for |
|---|---|
| `setup` | Commands that install and build the project |
| `share` | Files Git ignores that the app needs. Each version gets its own copy |
| `start` | `run` starts the app, `ready` is a path that answers once it's up (503 counts as not yet), and `stop` is a command for afterwards |
| `logins` | Who a check can be signed in as, with a page and steps or with a `request` |
| `checks` | A `title`, and a `page`, a `request` or a `command` |

Checks can also have `expect` (`change` or `same`), `as` for a login, `about` for a sentence of explanation, and `size` for how big the page is, like `[390, 844]`.

A page's steps are `click`, `fill`, `press`, `wait` and `command`. They take CSS selectors, or `text=` for the words on something. If a step doesn't find what it looks for in 5 seconds, the check stops there and shows you the page.

Your app has to listen on `$PORT`. It doesn't have to be a web app when all your checks are commands. These are different for each version and each run:

| Variable | What it holds |
|---|---|
| `$PORT`, `$PORT_2`, `$PORT_3` | Ports for the app, and for a database or a second server |
| `$PERSPICA_URL` | Where the app is |
| `$PERSPICA_DATA` | An empty folder for databases and files |
| `$PERSPICA_NAME` | A name for things that live elsewhere, like a database on a server that's already running |

Use test data and test accounts. Don't point it at a production service.

## Where it runs

Each version is a copy of your repository in `~/.cache/perspica/preview`, so nothing in your working folder is built over. Copies you haven't used for two weeks are deleted the next time you use Preview. You can delete them yourself at any time.

## What it can't do yet

- Upload a file, drag something or double-click.
- Sign in through the browser's own password box, or with a code the app prints when it starts.
- Read the words in a frame from another site.
- Notice that a page ended on a different address when it looks the same.

If the clock moves on between the two versions, a time on the page can show up as a difference.
