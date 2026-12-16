# pr-overview

An agent skill for reviewing someone else's GitHub pull request. It runs in Claude Code and in Codex.

The agent reviews the PR and writes its findings as data. A local page then shows each finding on its code line. On the page you:

- raise or drop each finding, and edit its comment,
- add your own comments and questions,
- get answers to questions from a read-only agent session,
- post everything as one GitHub review.

Claude and Codex both review the PR. The page shows which agent found what. When the lead agent disagrees with a finding of the other agent, the page marks it as disputed and shows the reason.

This is a personal tool. Use it if it helps you. I give no support and make no promise about changes.

## Requirements

- macOS (the scripts use `open` to show the page outside T3 Code)
- Node.js 22 or newer
- `git`, `jq`, and the GitHub CLI (`gh`), signed in
- The Claude Code CLI (`claude`), the Codex CLI (`codex`), or both. With only one CLI, the review runs without a second reviewer.

## Install

With the [`skills` CLI](https://github.com/vercel-labs/skills) (Node.js 22.20 or newer), for both agents in one step:

```sh
npx skills add BennetLinden/pr-overview -g -a claude-code -a codex
```

It puts the skill in `~/.agents/skills/pr-overview`, where Codex reads it. It links `~/.claude/skills/pr-overview` to that folder for Claude Code. Remove `-a claude-code` or `-a codex` when you use only one agent. To update, run `npx skills update`.

Or with git:

```sh
git clone https://github.com/BennetLinden/pr-overview ~/.agents/skills/pr-overview

# Claude Code reads skills from ~/.claude/skills
ln -s ~/.agents/skills/pr-overview ~/.claude/skills/pr-overview
```

To update, run `git pull` in `~/.agents/skills/pr-overview`.

The skill works from any folder, so a project install (`npx skills add` without `-g`) works too.

## Use

Start it from a checkout of the PR's repo:

| Claude Code | Codex | What it does |
| --- | --- | --- |
| `/pr-overview 123` | `$pr-overview 123` | Review PR 123 and open its page |
| `/pr-overview 123 solo` | `$pr-overview 123 solo` | The same, without the second reviewer |
| `/pr-overview go over my review for #123` | `$pr-overview go over my review for #123` | Discuss your decisions in the chat |
| `/pr-overview post my review for #123` | `$pr-overview post my review for #123` | Post the review to GitHub |

A PR URL works in place of a number.

In T3 Code, the page opens in the thread's browser panel. In other apps, it opens in your browser.

## How it works

1. `scripts/gather.sh` reads the PR, its diff, its threads and its conversation with `gh` and `git`.
2. The agent writes `findings.json` and `summary.json`. `schemas/` holds the format of both files. `scripts/check.mjs` validates them.
3. The other agent reviews the PR in the background (`scripts/second-review.mjs`). The lead agent then merges both reviews.
4. `scripts/server.mjs` serves the page on `127.0.0.1:3741`. Your decisions are saved in `~/.cache/pr-overview/<owner>/<repo>/pr-<number>/review.json`. The agents read a copy of the PR's code in the same folder. The server removes that copy 3 days after the last change, or when the PR is merged or closed.
5. The agent watches the PR. After new commits or comments, it updates the page.
6. The agent posts the review only after you confirm the exact text in the chat.

The review rules for the agent are in `SKILL.md`. When the reviewed repo has its own code-review skill (`.agents/skills/code-review` or `.claude/skills/code-review`), the agent follows it. Thus the repo's own rules apply, and this skill stays general.

## Safety

- The server accepts requests only from `localhost`.
- The sessions that answer questions and run the second review can only read files. They have no MCP servers, no plugins and no network access (Codex), or only the Read, Grep and Glob tools (Claude).
- Nothing goes to GitHub until you say yes in the chat.

## Settings

| Environment variable | Default | Effect |
| --- | --- | --- |
| `PR_OVERVIEW_PORT` | `3741` | Port of the local server |
| `PR_OVERVIEW_HOME` | `~/.cache/pr-overview` | Folder for all PR data |
| `PR_OVERVIEW_IDLE_MINUTES` | `30` | The server stops after this time without an open page or a waiting session |
| `PR_OVERVIEW_KEEP_HEAD_DAYS` | `3` | The server removes a PR's code copy (about 60 MB) when no file of the PR changed for this time. The rest of the review stays. |
| `PR_OVERVIEW_ANSWER_MODEL` | `sonnet` | Claude model that answers questions |
| `PR_OVERVIEW_CODEX_MODEL` | Codex's configured model | Codex model for answers and for the second review |
| `PR_OVERVIEW_CODEX_EFFORT` | `medium` | Codex effort for answers |
| `PR_OVERVIEW_REVIEW_CLAUDE_MODEL` | `opus` | Claude model for the second review |
| `PR_OVERVIEW_REVIEW_EFFORT` | `high` | Effort for the second review |

## Versions

The latest commit on `main` is the latest version, and `npx skills update` installs it. Tags such as `v0.1.0` mark versions with notable changes. The `metadata` of `SKILL.md` shows the version you have.

To stay on one version:

```sh
npx skills add BennetLinden/pr-overview@v0.3.0 -g -a claude-code -a codex
```

To move to a newer version, run the command again with the newer tag.

Update between reviews, not during one. New versions keep earlier reviews readable: they only add fields to the files in `~/.cache/pr-overview`.

## Credits

The Codex client and the foreground wait loop follow [mex](https://github.com/evilmartians/martian-explainer) by Evil Martians (MIT). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).
