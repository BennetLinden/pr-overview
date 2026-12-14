// The reviewer's work for one PR, in <dir>/review.json (v2, the local server). Same documents as the
// artifact database in v1 (see SKILL.md, "What the page stores"):
//   {format: 1, decisions: {<finding id>: {...}}, comments: {<id>: {...}}, questions: {<id>: {...}}, review: {state: {...}}}
// Every writer (the server, review.mjs, post.mjs, remap.mjs) goes through updateReview, which holds a lock
// while it reads, changes and atomically replaces the file.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const COLLECTIONS = ["decisions", "comments", "questions", "review"]
export const reviewFile = (dir) => join(dir, "review.json")

export function emptyReview() {
	return { format: 1, decisions: {}, comments: {}, questions: {}, review: {} }
}

export function readReview(dir) {
	const path = reviewFile(dir)
	if (!existsSync(path)) return emptyReview()
	const review = JSON.parse(readFileSync(path, "utf8"))
	for (const name of COLLECTIONS) if (typeof review[name] !== "object" || review[name] === null) review[name] = {}
	return review
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function lock(dir) {
	const path = join(dir, ".review.lock")
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			mkdirSync(path)
			return () => rmSync(path, { recursive: true, force: true })
		} catch (error) {
			if (error.code !== "EEXIST") throw error
			try {
				// A writer that died leaves its lock behind. No write takes this long.
				if (Date.now() - statSync(path).mtimeMs > 10000) {
					rmSync(path, { recursive: true, force: true })
					continue
				}
			} catch {}
			if (Date.now() > deadline) throw new Error(`review.json is locked by another writer (${path}). If nothing is writing it, remove that folder.`)
			sleep(20)
		}
	}
}

/** Reads review.json, lets `change` edit it in place, and writes it back. Returns the new review. */
export function updateReview(dir, change) {
	const release = lock(dir)
	try {
		const review = readReview(dir)
		change(review)
		const path = reviewFile(dir)
		const temp = `${path}.${process.pid}.tmp`
		writeFileSync(temp, JSON.stringify(review, null, "\t") + "\n")
		renameSync(temp, path)
		return review
	} finally {
		release()
	}
}

/** Splits "decisions/f-1234abcd" into its collection and id, or throws. */
export function docPath(path) {
	const match = /^([a-z]+)\/([A-Za-z0-9_-]{1,64})$/.exec(path ?? "")
	if (!match || !COLLECTIONS.includes(match[1])) throw new Error(`Not a document path: ${path}. Use <${COLLECTIONS.join(" | ")}>/<id>.`)
	if (match[1] === "review" && match[2] !== "state") throw new Error("The only document in review is review/state.")
	return [match[1], match[2]]
}
