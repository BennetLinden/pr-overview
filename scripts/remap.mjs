#!/usr/bin/env node
// After new commits, moves review anchors to the new head by finding the same code again.
// Usage (from a checkout of the PR's repo, after gather.sh wrote the new head into <dir>):
//   node remap.mjs <dir> <old head sha>
// Updates in place: findings.json and summary.json (line numbers, headSha; summary.json gets writtenFor).
// The reviewer's own comments: in <dir>/review.json when it exists (v2), moved there directly. Else the ones
// exported in <dir>/saved/comments (v1). Either way it writes <dir>/remap-comments.json:
//   [{id, line, startLine?, outdated?}] — in v1, apply it to the page's comments with ArtifactData.
// A finding or comment whose code changed, or that is no longer in the diff, gets `outdated` (a reason).

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { hunkOf, parseDiff } from "./lib/diff.mjs"
import { readReview, reviewFile, updateReview } from "./lib/review.mjs"

const [dir, oldHead] = process.argv.slice(2)
if (!dir || !/^[0-9a-f]{40}$/.test(oldHead ?? "")) {
	console.error("Usage: node remap.mjs <dir> <old head sha>")
	process.exit(2)
}
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data, null, "\t") + "\n")
const pr = readJson(join(dir, "pr.json"))
const newHead = pr.headRefOid
const diff = parseDiff(readFileSync(join(dir, "full.diff"), "utf8"))
if (newHead === oldHead) {
	console.log("The head did not change. Nothing to remap.")
	process.exit(0)
}

// Maps line numbers of the old head to the new head, through `git diff` of the file between them.
// A line that a later commit changed or removed maps to null.
const mapCache = new Map()
function lineMap(path) {
	if (!mapCache.has(path)) {
		let hunks = null // null: the file does not exist at one of the two commits.
		try {
			execFileSync("git", ["cat-file", "-e", `${oldHead}:${path}`])
			execFileSync("git", ["cat-file", "-e", `${newHead}:${path}`])
			const out = execFileSync("git", ["diff", "--no-renames", "-U0", oldHead, newHead, "--", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
			hunks = [...out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
				oldStart: Number(m[1]),
				oldCount: m[2] === undefined ? 1 : Number(m[2]),
				newCount: m[4] === undefined ? 1 : Number(m[4]),
			}))
		} catch {}
		mapCache.set(path, (line) => {
			if (!hunks) return null
			let shift = 0
			for (const h of hunks) {
				if (h.oldCount === 0) {
					// Lines inserted after old line oldStart.
					if (h.oldStart < line) shift += h.newCount
					continue
				}
				const last = h.oldStart + h.oldCount - 1
				if (line >= h.oldStart && line <= last) return null
				if (last < line) shift += h.newCount - h.oldCount
			}
			return line + shift
		})
	}
	return mapCache.get(path)
}

// Lines start..end of `path` at the new head, when none of them changed. Else null.
function locate(path, start, end) {
	const map = lineMap(path)
	const mapped = []
	for (let line = start; line <= end; line++) mapped.push(map(line))
	// Every line must still be there, with nothing inserted between them.
	if (mapped.some((l, i) => l === null || l !== mapped[0] + i)) return null
	return { start: mapped[0], end: mapped[mapped.length - 1] }
}

// For summary references: the part of start..end whose lines are still there.
function locateLoosely(path, start, end) {
	const map = lineMap(path)
	let first = null
	let last = null
	for (let line = start; line <= end; line++) {
		const to = map(line)
		if (to === null) continue
		first ??= to
		last = to
	}
	return first === null ? null : { start: first, end: last }
}

const CHANGED = "The code changed in a later commit."
const NOT_IN_DIFF = "The code is the same, but it is no longer part of the diff."

// Returns the anchor's new {line, startLine?} or {outdated}.
function remapAnchor({ path, side, line, startLine }) {
	if (line == null) return {}
	const file = diff.get(path)
	if (side === "old") {
		// A removed line is numbered at the merge base, which new commits on the branch do not move.
		const ok = file && hunkOf(file, "old", line) && (startLine === undefined || hunkOf(file, "old", startLine) === hunkOf(file, "old", line))
		return ok ? { line, ...(startLine !== undefined && { startLine }) } : { outdated: file ? NOT_IN_DIFF : CHANGED }
	}
	const found = locate(path, startLine ?? line, line)
	if (!found) return { outdated: CHANGED }
	const hunk = file && hunkOf(file, "new", found.end)
	if (!hunk || hunkOf(file, "new", found.start) !== hunk) return { outdated: NOT_IN_DIFF }
	return { line: found.end, ...(startLine !== undefined && found.start < found.end && { startLine: found.start }) }
}

const counts = { moved: 0, same: 0, outdated: 0 }
function tally(before, after) {
	if (after.outdated) counts.outdated++
	else if (after.line !== before.line) counts.moved++
	else counts.same++
}

// Findings
const findingsPath = join(dir, "findings.json")
if (existsSync(findingsPath)) {
	const data = readJson(findingsPath)
	if (data.headSha === oldHead) {
		for (const finding of data.findings) {
			if (finding.outdated) continue
			const result = remapAnchor(finding)
			tally(finding, result)
			if (result.outdated) finding.outdated = result.outdated
			else if (result.line !== undefined) {
				finding.line = result.line
				if (result.startLine !== undefined) finding.startLine = result.startLine
			}
		}
		data.headSha = newHead
		writeJson(findingsPath, data)
	}
}

// Summary: keep the refs that still point at the same code, drop the rest.
const summaryPath = join(dir, "summary.json")
let droppedRefs = 0
if (existsSync(summaryPath)) {
	const data = readJson(summaryPath)
	if (data.headSha === oldHead) {
		const remapRefs = (refs) =>
			refs.flatMap((ref) => {
				if ((ref.side ?? "new") === "old") return [ref]
				const found = locateLoosely(ref.path, ref.start, ref.end)
				const file = diff.get(ref.path)
				const overlaps = found && file?.hunks.some((h) => [...h.new].some((l) => l >= found.start && l <= found.end))
				if (!overlaps) {
					droppedRefs++
					return []
				}
				return [{ ...ref, start: found.start, end: found.end }]
			})
		for (const section of data.sections) section.refs = remapRefs(section.refs)
		for (const decision of data.decisions) if (decision.refs) decision.refs = remapRefs(decision.refs)
		data.writtenFor ??= oldHead
		data.headSha = newHead
		writeJson(summaryPath, data)
	}
}

// The reviewer's own comments: in review.json (v2), or exported from the page (v1).
const commentsDir = join(dir, "saved", "comments")
const inReviewFile = existsSync(reviewFile(dir))
const ownComments = inReviewFile
	? Object.entries(readReview(dir).comments)
	: existsSync(commentsDir)
		? readdirSync(commentsDir)
				.filter((f) => f.endsWith(".json"))
				.map((file) => [file.slice(0, -5), readJson(join(commentsDir, file))])
		: []
const commentUpdates = []
for (const [id, comment] of ownComments) {
	if (comment.headSha !== oldHead || comment.outdated || (inReviewFile && comment.postedAt)) continue
	const result = remapAnchor(comment)
	tally(comment, result)
	commentUpdates.push({ id, ...result })
}
writeJson(join(dir, "remap-comments.json"), commentUpdates)
if (inReviewFile && commentUpdates.length) {
	updateReview(dir, (review) => {
		for (const { id, line, startLine, outdated } of commentUpdates) {
			const comment = review.comments[id]
			if (!comment || comment.headSha !== oldHead) continue // Changed since it was read.
			if (outdated) comment.outdated = outdated
			else if (line !== undefined) {
				comment.line = line
				if (startLine !== undefined) comment.startLine = startLine
				else delete comment.startLine
				comment.headSha = newHead
			}
		}
	})
}

console.log(`Remapped from ${oldHead.slice(0, 7)} to ${newHead.slice(0, 7)}: ${counts.same} unchanged, ${counts.moved} moved, ${counts.outdated} outdated.`)
if (droppedRefs) console.log(`The summary lost ${droppedRefs} code reference(s) whose code changed.`)
if (commentUpdates.length) {
	console.log(
		inReviewFile
			? `${commentUpdates.length} of your comment(s) moved in ${reviewFile(dir)}.`
			: `${commentUpdates.length} of your comment(s) to update on the page: ${join(dir, "remap-comments.json")}`,
	)
}
