// The page data (data.json) of a gather folder. Shared by build.mjs (the artifact, v1) and server.mjs
// (the local server, v2), so both pages get the same data.

import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { extname, join } from "node:path"
import { readAgent } from "./agent.mjs"
import { parseDiff } from "./diff.mjs"

export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
export const optionalJson = (dir, name) => (existsSync(join(dir, name)) ? readJson(join(dir, name)) : null)
export const repoOf = (pr) => pr.url.match(/github\.com\/([^/]+\/[^/]+)\/pull/)[1]

const languages = {
	".swift": "swift",
	".m": "objectivec",
	".h": "objectivec",
	".json": "json",
	".yml": "yaml",
	".yaml": "yaml",
	".md": "markdown",
	".sh": "bash",
	".rb": "ruby",
	".py": "python",
	".js": "javascript",
	".mjs": "javascript",
	".ts": "typescript",
	".plist": "xml",
	".xml": "xml",
	".entitlements": "xml",
	".strings": "plaintext",
}
const languageOf = (path) => (/(^|\/)(Fastfile|Gemfile|Podfile|Dangerfile)$/.test(path) ? "ruby" : languages[extname(path)] ?? "plaintext")

// GitHub lists the diffs of a PR by path, comparing characters by code (so "pr.go" comes before
// "pr/view/hint.go", and "a.go" before "a_test.go"). Sort explicitly, so the page never depends on the
// order in which `gh pr diff` printed the files. (Only GitHub's file tree in the sidebar puts folders first.)
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/**
 * Builds data.json for a gather folder. The caller decides which findings and summary to show.
 * @param {string} dir the gather folder (pr.json, full.diff, threads.json, conversation.json)
 * @param {{findings?: object|null, summary?: object|null, note?: string|null, builtAt?: string, reviewing?: object}} options
 */
export function pageData(dir, { findings = null, summary = null, note = null, builtAt = new Date().toISOString(), reviewing } = {}) {
	const pr = readJson(join(dir, "pr.json"))
	const threads = optionalJson(dir, "threads.json") ?? []
	const conversation = optionalJson(dir, "conversation.json") ?? []
	const parsed = parseDiff(readFileSync(join(dir, "full.diff"), "utf8"))
	const files = [...parsed.values()].sort(byPath).map((file) => ({
		path: file.path,
		oldPath: file.oldPath !== file.path ? file.oldPath : undefined,
		status: file.status,
		additions: file.additions,
		deletions: file.deletions,
		language: languageOf(file.path),
		hunks: file.hunks.map((hunk) => ({ header: hunk.header, lines: hunk.lines })),
	}))
	const data = {
		format: 1,
		builtAt,
		// The agent that runs the review: the page names it and shows its commands.
		agent: readAgent(dir),
		pr: {
			repo: repoOf(pr),
			number: pr.number,
			title: pr.title,
			url: pr.url,
			author: pr.author.login,
			isDraft: pr.isDraft,
			baseRefName: pr.baseRefName,
			headRefName: pr.headRefName,
			headSha: pr.headRefOid,
			additions: pr.additions,
			deletions: pr.deletions,
			changedFiles: pr.changedFiles,
		},
		files,
		findings: findings?.findings ?? [],
		// A dual review: the agents whose reviews findings.json merges, the lead first. Each finding then has foundBy.
		reviewers: findings?.reviewers ?? null,
		summary,
		// Outdated threads (their code changed) stay: the page shows them at the top of their file.
		threads,
		conversation,
		update: note ? { text: note } : null,
	}
	if (reviewing) data.reviewing = reviewing
	return data
}

// The files a gather writes. A folder is ready to show once all of them are there (snapshot.json is the
// last one gather.sh writes).
export const gatheredFiles = ["pr.json", "full.diff", "snapshot.json"]
export const isGathered = (dir) => gatheredFiles.every((name) => existsSync(join(dir, name)))

/**
 * The findings and summary that the local server shows: what check.mjs last accepted (checked.json), for
 * the current head. A folder without checked.json (made by v1) shows findings.json and summary.json when
 * they would pass build.mjs (ids added, same head).
 */
export function acceptedReview(dir, headSha) {
	const checked = optionalJson(dir, "checked.json")
	if (checked) {
		const pick = (part) => (part?.data?.headSha === headSha ? part.data : null)
		return { findings: pick(checked.findings), summary: pick(checked.summary) }
	}
	const findings = optionalJson(dir, "findings.json")
	const summary = optionalJson(dir, "summary.json")
	return {
		findings: findings?.headSha === headSha && Array.isArray(findings.findings) && findings.findings.every((f) => f.id) ? findings : null,
		summary: summary?.headSha === headSha ? summary : null,
	}
}

/** data.json as the local server serves it, with a version that changes only when the data does. */
export function serverData(dir) {
	const pr = readJson(join(dir, "pr.json"))
	const { findings, summary } = acceptedReview(dir, pr.headRefOid)
	const data = pageData(dir, {
		findings,
		summary,
		builtAt: statSync(join(dir, "pr.json")).mtime.toISOString(),
		reviewing: { findings: !findings, summary: !summary },
	})
	data.version = createHash("sha1").update(JSON.stringify(data)).digest("hex").slice(0, 16)
	return data
}
