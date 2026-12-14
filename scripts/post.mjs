#!/usr/bin/env node
// Turns the saved review into one GitHub review.
// Usage: node post.mjs <dir> [--post | --pending]
//   The saved review is <dir>/review.json when it exists (v2, the local server). Else <dir>/saved/ holds the
//   page's database, exported with ArtifactData (decisions/, comments/, review/) (v1, the artifact).
//   Without a flag it only prints what it would post. --post submits the review with the saved verdict.
//   --pending creates it as a pending review that only the reviewer sees, to finish on GitHub.
// It refuses to post when an anchor is outside the diff or the PR head moved since the review.

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { hunkOf, parseDiff } from "./lib/diff.mjs"
import { readReview, reviewFile, updateReview } from "./lib/review.mjs"

const [dir, flag] = process.argv.slice(2)
if (!dir || (flag && !["--post", "--pending"].includes(flag))) {
	console.error("Usage: node post.mjs <dir> [--post | --pending]")
	process.exit(2)
}
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const readCollection = (name) => {
	const folder = join(dir, "saved", name)
	if (!existsSync(folder)) return {}
	return Object.fromEntries(
		readdirSync(folder)
			.filter((f) => f.endsWith(".json"))
			.map((f) => [f.slice(0, -5), readJson(join(folder, f))]),
	)
}

const pr = readJson(join(dir, "pr.json"))
const repo = pr.url.match(/github\.com\/([^/]+\/[^/]+)\/pull/)[1]
const diff = parseDiff(readFileSync(join(dir, "full.diff"), "utf8"))
const findings = existsSync(join(dir, "findings.json")) ? readJson(join(dir, "findings.json")).findings : []
const fromFile = existsSync(reviewFile(dir))
const saved = fromFile ? readReview(dir) : null
const decisions = fromFile ? saved.decisions : readCollection("decisions")
const own = fromFile ? saved.comments : readCollection("comments")
const review = (fromFile ? saved.review.state : readCollection("review").state) ?? { verdict: "COMMENT", body: "" }
const errors = []

// The PR must still be at the commit that was reviewed.
const liveHead = execFileSync("gh", ["pr", "view", String(pr.number), "--repo", repo, "--json", "headRefOid,state", "--jq", '.headRefOid + " " + .state'], { encoding: "utf8" }).trim()
const [headNow, stateNow] = liveHead.split(" ")
if (headNow !== pr.headRefOid) errors.push(`The PR head moved from ${pr.headRefOid.slice(0, 7)} to ${headNow.slice(0, 7)}. Gather and go over the review again.`)
if (stateNow !== "OPEN") errors.push(`The PR is ${stateNow.toLowerCase()}.`)

function anchor(where, { path, side, line, startLine }) {
	const file = diff.get(path)
	if (!file) return void errors.push(`${where}: ${path} is not in the diff.`)
	if (line == null) return void errors.push(`${where}: file-level comments are not supported yet. Anchor it on a line in the diff.`)
	const hunk = hunkOf(file, side, line)
	if (!hunk) return void errors.push(`${where}: ${path}:${line} (${side}) is outside the diff, so GitHub would reject it.`)
	if (startLine !== undefined && !hunkOf(file, side, startLine)) {
		return void errors.push(`${where}: ${path}:${startLine} (${side}), the start of the range, is outside the diff, so GitHub would reject it.`)
	}
	if (startLine !== undefined && hunkOf(file, side, startLine) !== hunk) {
		return void errors.push(`${where}: ${path}:${startLine}–${line} spans more than one hunk.`)
	}
	const githubSide = side === "old" ? "LEFT" : "RIGHT"
	const result = { path, line, side: githubSide }
	if (startLine !== undefined && startLine < line) Object.assign(result, { start_line: startLine, start_side: githubSide })
	return result
}

const comments = []
const skipped = []
for (const finding of findings) {
	const decision = decisions[finding.id] ?? {}
	if (decision.postedAt) continue // Already on GitHub.
	if (decision.status !== "raise") {
		if (!decision.status) skipped.push(finding)
		continue
	}
	if (finding.outdated) {
		errors.push(`Finding “${finding.title}” is outdated (${finding.outdated}) Drop it, or go over it again against the new code.`)
		continue
	}
	let body = (decision.comment ?? finding.comment).trim()
	if (finding.suggestion !== undefined && decision.useSuggestion !== false) body += `\n\n\`\`\`suggestion\n${finding.suggestion.replace(/\n$/, "")}\n\`\`\``
	const a = anchor(`Finding “${finding.title}”`, finding)
	if (a) comments.push({ ...a, body, source: `finding ${finding.id}` })
}
for (const [id, c] of Object.entries(own)) {
	if (c.postedAt) continue // Already on GitHub.
	if (c.outdated) {
		errors.push(`Your comment ${id} is outdated (${c.outdated}) Move it to the new code or delete it.`)
		continue
	}
	if (c.headSha && c.headSha !== pr.headRefOid) errors.push(`Your comment ${id} was written on ${c.headSha.slice(0, 7)}, not on the reviewed head.`)
	const a = anchor(`Your comment ${id}`, c)
	if (a) comments.push({ ...a, body: c.body.trim(), source: `your comment ${id}` })
}
comments.sort((x, y) => x.path.localeCompare(y.path) || x.line - y.line)

const verdict = review.verdict ?? "COMMENT"
const body = (review.body ?? "").trim()
if (comments.length === 0 && !body && verdict !== "APPROVE") errors.push("Nothing new to post: no raised findings or comments of your own that are not on GitHub yet, and no summary.")

// Preview
const verdictLabel = { COMMENT: "Comment", APPROVE: "Approve", REQUEST_CHANGES: "Request changes" }[verdict]
console.log(`${repo}#${pr.number} at ${pr.headRefOid.slice(0, 7)}`)
console.log(`Saved review: ${fromFile ? reviewFile(dir) : `${join(dir, "saved")} (exported from the page)`}`)
console.log(`Verdict: ${flag === "--pending" ? "pending (you finish it on GitHub)" : verdictLabel}`)
console.log(`Summary: ${body || "(none)"}`)
console.log(`${comments.length} inline comment(s):`)
for (const c of comments) {
	const lines = c.start_line ? `${c.start_line}–${c.line}` : `${c.line}`
	console.log(`\n— ${c.path}:${lines} (${c.side}) · ${c.source}`)
	console.log(c.body.replace(/^/gm, "  "))
}
if (skipped.length) console.log(`\nNot posted, still undecided: ${skipped.map((f) => `“${f.title}”`).join(", ")}`)
for (const error of errors) console.log(`\nerror: ${error}`)
if (errors.length) process.exit(1)
if (!flag) {
	console.log("\nPreview only. Run again with --post or --pending to post.")
	process.exit(0)
}

// Post
const payload = { commit_id: pr.headRefOid, body, comments: comments.map(({ source, ...c }) => c) }
if (flag === "--post") payload.event = verdict
const payloadPath = join(dir, "review-payload.json")
writeFileSync(payloadPath, JSON.stringify(payload, null, "\t"))
const result = JSON.parse(execFileSync("gh", ["api", "--method", "POST", `repos/${repo}/pulls/${pr.number}/reviews`, "--input", payloadPath], { encoding: "utf8" }))
console.log(`\n${flag === "--post" ? "Posted" : "Created pending"} review ${result.id}: ${result.html_url}`)
// What to mark as posted on the page (postedAt), so the page shows the GitHub threads instead, and a
// later post does not send them again.
const postedItems = {
	reviewUrl: result.html_url,
	postedAt: new Date().toISOString(),
	decisions: comments.filter((c) => c.source.startsWith("finding ")).map((c) => c.source.slice(8)),
	comments: comments.filter((c) => c.source.startsWith("your comment ")).map((c) => c.source.slice(13)),
}
writeFileSync(join(dir, "posted.json"), JSON.stringify(postedItems, null, "\t"))
if (fromFile) {
	updateReview(dir, (r) => {
		r.review.state = { ...(r.review.state ?? { verdict, body }), postedReviewUrl: postedItems.reviewUrl, postedAt: postedItems.postedAt }
		for (const id of postedItems.decisions) if (r.decisions[id]) r.decisions[id].postedAt = postedItems.postedAt
		for (const id of postedItems.comments) if (r.comments[id]) r.comments[id].postedAt = postedItems.postedAt
	})
	console.log(`Marked ${postedItems.decisions.length + postedItems.comments.length} comment(s) and the review as posted in ${reviewFile(dir)}. The page shows them as posted.`)
} else console.log(`Mark these as posted on the page: ${join(dir, "posted.json")}`)
