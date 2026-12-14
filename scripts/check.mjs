#!/usr/bin/env node
// Checks findings.json and summary.json in a gather folder against their schemas and against the diff.
// When findings.json passes, it adds the missing finding ids (in place).
// Each file that passes is copied into <dir>/checked.json, which the local server (v2) shows on the page:
// the page never shows findings or a summary that the check has not accepted.
// Usage: node check.mjs <dir>
// Exit code 1 when there are errors. No dependencies.

import { createHash } from "node:crypto"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describeHunks, hunkOf, parseDiff } from "./lib/diff.mjs"

const dir = process.argv[2]
if (!dir) {
	console.error("Usage: node check.mjs <dir>")
	process.exit(2)
}
const schemaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "schemas")
const errors = []
const warnings = []
const notes = []
const lineHint = "Line numbers are file lines from the @@ hunk headers, not positions in full.diff."
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const accepted = {} // findings / summary: the data that passed

// --- A small JSON Schema validator: the subset that the two schemas use. ---

function typeOf(value) {
	if (value === null) return "null"
	if (Array.isArray(value)) return "array"
	if (Number.isInteger(value)) return "integer"
	return typeof value
}

function validate(value, schema, root, at, out) {
	if (schema.$ref) {
		const name = schema.$ref.replace("#/$defs/", "")
		return validate(value, root.$defs[name], root, at, out)
	}
	if (schema.type) {
		const types = [schema.type].flat()
		const actual = typeOf(value)
		if (!types.includes(actual) && !(actual === "integer" && types.includes("number"))) {
			out.push(`${at}: is ${actual}, expected ${types.join(" or ")}`)
			return
		}
	}
	if (schema.enum && !schema.enum.includes(value)) {
		out.push(`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`)
	}
	if (typeof value === "string") {
		if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${at}: is empty`)
		if (schema.maxLength !== undefined && value.length > schema.maxLength) {
			out.push(`${at}: is ${value.length} characters, the maximum is ${schema.maxLength}`)
		}
		if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${at}: does not match ${schema.pattern}`)
	}
	if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) {
		out.push(`${at}: is less than ${schema.minimum}`)
	}
	if (Array.isArray(value)) {
		if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${at}: needs at least ${schema.minItems} item(s)`)
		if (schema.items) value.forEach((item, i) => validate(item, schema.items, root, `${at}[${i}]`, out))
	}
	if (typeOf(value) === "object") {
		for (const key of schema.required ?? []) if (!(key in value)) out.push(`${at}: missing "${key}"`)
		for (const [key, child] of Object.entries(value)) {
			const childSchema = schema.properties?.[key]
			if (childSchema) validate(child, childSchema, root, `${at}.${key}`, out)
			else if (schema.additionalProperties === false) out.push(`${at}: unknown field "${key}"`)
		}
	}
}

// --- Checks ---

const prPath = join(dir, "pr.json")
const diffPath = join(dir, "full.diff")
if (!existsSync(prPath) || !existsSync(diffPath)) {
	console.error(`${dir} has no pr.json or full.diff. Run gather.sh first.`)
	process.exit(2)
}
const pr = readJson(prPath)
const diff = parseDiff(readFileSync(diffPath, "utf8"))

function checkHeader(name, data) {
	if (data.pr !== undefined && data.pr !== pr.number) errors.push(`${name}.pr: is ${data.pr}, the PR is ${pr.number}`)
	if (data.headSha && data.headSha !== pr.headRefOid) {
		errors.push(`${name}.headSha: is ${data.headSha}, the PR head is ${pr.headRefOid}. Gather again and review the new commits.`)
	}
}

function checkFile(name, path) {
	const file = diff.get(path)
	if (!file) {
		const renamed = [...diff.values()].find((f) => f.oldPath === path && f.path !== path)
		errors.push(`${name}: ${path} is not in the diff${renamed ? ` (it is renamed to ${renamed.path})` : ""}`)
	}
	return file
}

const findingsPath = join(dir, "findings.json")
if (existsSync(findingsPath)) {
	const data = readJson(findingsPath)
	const schema = readJson(join(schemaDir, "findings.schema.json"))
	const before = errors.length
	// Validate the envelope, then each finding on its own, so one run reports all problems.
	validate({ ...data, findings: [] }, schema, schema, "findings.json", errors)
	if (Array.isArray(data.findings)) {
		checkHeader("findings.json", data)
		// A dual review (reviewers): every finding says who found it, and only a finding that the lead did not
		// find can be disputed.
		const reviewers = Array.isArray(data.reviewers) ? data.reviewers : null
		const lead = reviewers?.[0]
		if (reviewers && new Set(reviewers).size !== reviewers.length) errors.push("findings.json.reviewers: names an agent twice")
		const keys = new Set()
		data.findings.forEach((finding, i) => {
			const at = `findings.json.findings[${i}] (${finding.path}:${finding.line ?? "file"})`
			const own = []
			validate(finding, schema.$defs.finding, schema, `findings.json.findings[${i}]`, own)
			errors.push(...own)
			if (own.length) return
			// An outdated finding can sit in a file that later commits removed from the diff.
			const file = finding.outdated ? diff.get(finding.path) : checkFile(at, finding.path)
			const key = `${finding.path}\n${finding.title}`
			if (keys.has(key)) errors.push(`${at}: another finding in this file has the same title`)
			keys.add(key)
			// An outdated finding keeps the line numbers of the commit the review read.
			if (file && finding.line !== null && !finding.outdated) {
				const hunk = hunkOf(file, finding.side, finding.line)
				if (!hunk) {
					errors.push(
						`${at}: line ${finding.line} (${finding.side}) is not in a diff hunk. Lines in hunks: ${describeHunks(file, finding.side) || "none"}. Move it to a line in a hunk, or set line to null for a file-level comment. ${lineHint}`,
					)
				} else if (finding.startLine !== undefined) {
					if (finding.startLine >= finding.line) errors.push(`${at}: startLine must be smaller than line`)
					else if (hunkOf(file, finding.side, finding.startLine) !== hunk) {
						errors.push(`${at}: startLine ${finding.startLine} is not in the same hunk as line ${finding.line}`)
					}
				}
			}
			if (finding.line === null && finding.startLine !== undefined) errors.push(`${at}: a file-level comment has no startLine`)
			if (finding.suggestion !== undefined && (finding.side !== "new" || finding.line === null)) {
				errors.push(`${at}: a suggestion needs side "new" and a line`)
			}
			if (/```suggestion/.test(finding.comment)) errors.push(`${at}: put the suggestion in "suggestion", not in the comment`)
			if (reviewers) {
				if (!finding.foundBy) errors.push(`${at}: set foundBy (findings.json has reviewers)`)
				else if (finding.foundBy.some((a) => !reviewers.includes(a))) errors.push(`${at}: foundBy names an agent that is not in reviewers (${reviewers.join(", ")})`)
				if (finding.dispute !== undefined && finding.foundBy?.includes(lead)) errors.push(`${at}: a dispute is only for a finding that ${lead} (the lead) did not find`)
			} else if (finding.foundBy !== undefined || finding.dispute !== undefined) {
				errors.push(`${at}: foundBy and dispute need reviewers at the top of findings.json`)
			}
			if (finding.line === null) warnings.push(`${at}: file-level comment`)
		})
		if (errors.length === before) {
			let added = 0
			for (const finding of data.findings) {
				if (finding.id) continue
				finding.id = "f-" + createHash("sha1").update(`${finding.path}\n${finding.title}`).digest("hex").slice(0, 8)
				added++
			}
			if (added > 0) writeFileSync(findingsPath, JSON.stringify(data, null, "\t") + "\n")
			accepted.findings = data
			const counts = Object.entries(Object.groupBy(data.findings, (f) => f.severity)).map(([s, l]) => `${l.length} ${s}`)
			console.log(`findings.json: ${data.findings.length} finding(s)${counts.length ? ` (${counts.join(", ")})` : ""}${added ? `, ${added} id(s) added` : ""}`)
			if (reviewers?.length > 1) {
				const both = data.findings.filter((f) => reviewers.every((a) => f.foundBy.includes(a))).length
				const by = reviewers.map((a) => `${data.findings.filter((f) => f.foundBy.length === 1 && f.foundBy[0] === a && !f.dispute).length} by ${a} only`)
				const disputed = data.findings.filter((f) => f.dispute).length
				console.log(`reviewers: ${reviewers.join(" + ")}: ${both} found by both, ${by.join(", ")}, ${disputed} disputed`)
			}
		}
	}
} else {
	warnings.push("no findings.json")
}

const summaryPath = join(dir, "summary.json")
if (existsSync(summaryPath)) {
	const data = readJson(summaryPath)
	const schema = readJson(join(schemaDir, "summary.schema.json"))
	const before = errors.length
	validate(data, schema, schema, "summary.json", errors)
	if (errors.length === before) {
		checkHeader("summary.json", data)
		const order = schema.$defs.section.properties.layer.enum
		let last = -1
		const checkRef = (ref, at) => {
			const file = checkFile(at, ref.path)
			if (!file) return
			const side = ref.side ?? "new"
			if (ref.start > ref.end) errors.push(`${at}: start is after end`)
			const overlaps = file.hunks.some((hunk) => [...hunk[side]].some((l) => l >= ref.start && l <= ref.end))
			if (!overlaps) {
				errors.push(`${at}: ${ref.start}–${ref.end} (${side}) does not overlap a diff hunk. Lines in hunks: ${describeHunks(file, side) || "none"}. ${lineHint}`)
			}
		}
		data.sections.forEach((section, i) => {
			const at = `summary.json.sections[${i}] (${section.title})`
			const rank = order.indexOf(section.layer)
			if (rank < last) errors.push(`${at}: layer "${section.layer}" comes after "${order[last]}". Order: ${order.join(" → ")}`)
			last = Math.max(last, rank)
			section.refs.forEach((ref, j) => checkRef(ref, `${at}.refs[${j}]`))
			if (section.refs.length === 0) warnings.push(`${at}: shows no code`)
		})
		data.decisions.forEach((decision, i) => (decision.refs ?? []).forEach((ref, j) => checkRef(ref, `summary.json.decisions[${i}].refs[${j}]`)))
		const shown = new Set(data.sections.flatMap((s) => s.refs.map((r) => r.path)))
		const missing = [...diff.values()].filter((f) => !shown.has(f.path) && f.status !== "binary").map((f) => f.path)
		if (missing.length) notes.push(`summary.json: files no section points at (fine when their change is mechanical): ${missing.join(", ")}`)
		if (errors.length === before) {
			accepted.summary = data
			console.log(`summary.json: ${data.sections.length} section(s), ${data.decisions.length} decision(s)`)
		}
	}
} else {
	warnings.push("no summary.json")
}

// Keep the last accepted copy of a file that fails now, so the page keeps showing it.
if (accepted.findings || accepted.summary) {
	const checkedPath = join(dir, "checked.json")
	const checked = existsSync(checkedPath) ? readJson(checkedPath) : {}
	const checkedAt = new Date().toISOString()
	for (const [name, data] of Object.entries(accepted)) checked[name] = { checkedAt, data }
	writeFileSync(`${checkedPath}.tmp`, JSON.stringify(checked, null, "\t") + "\n")
	renameSync(`${checkedPath}.tmp`, checkedPath)
}

for (const note of notes) console.log(`note: ${note}`)
for (const warning of warnings) console.log(`warning: ${warning}`)
for (const error of errors) console.log(`error: ${error}`)
if (errors.length) {
	console.log(`\n${errors.length} error(s). Fix them and run the check again.`)
	process.exit(1)
}
console.log("OK")
