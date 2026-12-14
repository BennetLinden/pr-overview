#!/usr/bin/env node
// Reads and changes the reviewer's work in <dir>/review.json (v2). The local server sees each change and
// shows it on the open page. Change the review only when the reviewer agreed to it in chat.
// Usage:
//   node review.mjs <dir>                                    print the whole review
//   node review.mjs <dir> get <collection>[/<id>]            print a collection or one document
//   node review.mjs <dir> set <collection>/<id> '<json>'     replace (or create) a document
//   node review.mjs <dir> merge <collection>/<id> '<json>'   change some fields of a document (null removes a field)
//   node review.mjs <dir> delete <collection>/<id>
//   node review.mjs <dir> batch '<json>'                     several changes at once:
//                                                            [{"op": "set" | "merge" | "delete", "path": "...", "value": {...}}]
// Collections: decisions, comments, questions, review (only review/state). A JSON argument can also be
// @<file> to read it from a file.

import { readFileSync } from "node:fs"
import { COLLECTIONS, docPath, readReview, updateReview } from "./lib/review.mjs"

const [dir, command, path, arg] = process.argv.slice(2)
const usage = "Usage: node review.mjs <dir> [get <collection>[/<id>] | set|merge <collection>/<id> '<json>' | delete <collection>/<id> | batch '<json>']"
if (!dir) {
	console.error(usage)
	process.exit(2)
}
const parse = (text) => JSON.parse(text?.startsWith("@") ? readFileSync(text.slice(1), "utf8") : text)
const print = (value) => console.log(JSON.stringify(value ?? null, null, "\t"))

function apply(review, { op, path, value }) {
	const [collection, id] = docPath(path)
	if (op === "delete") return void delete review[collection][id]
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path}: the value must be a JSON object.`)
	if (op === "set") return void (review[collection][id] = value)
	if (op === "merge") {
		const doc = { ...(review[collection][id] ?? {}) }
		for (const [key, field] of Object.entries(value)) {
			if (field === null) delete doc[key]
			else doc[key] = field
		}
		return void (review[collection][id] = doc)
	}
	throw new Error(`Unknown op "${op}". Use set, merge or delete.`)
}

try {
	if (!command) print(readReview(dir))
	else if (command === "get") {
		const review = readReview(dir)
		if (COLLECTIONS.includes(path)) print(review[path])
		else {
			const [collection, id] = docPath(path)
			print(review[collection][id])
		}
	} else if (["set", "merge", "delete"].includes(command)) {
		const change = { op: command, path, value: command === "delete" ? undefined : parse(arg) }
		docPath(path)
		updateReview(dir, (review) => apply(review, change))
		console.log(`${command === "delete" ? "Deleted" : "Saved"} ${path}`)
	} else if (command === "batch") {
		const changes = parse(path)
		if (!Array.isArray(changes)) throw new Error("A batch is a JSON array of changes.")
		changes.forEach((c) => docPath(c.path))
		updateReview(dir, (review) => changes.forEach((c) => apply(review, c)))
		console.log(`Saved ${changes.length} change(s)`)
	} else {
		console.error(usage)
		process.exit(2)
	}
} catch (error) {
	console.error(error.message)
	process.exit(1)
}
