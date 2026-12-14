#!/usr/bin/env node
// Builds the overview page for a gather folder. No model output goes into the HTML: the page is the fixed
// template from viewer/, and all PR data goes into data.json beside it.
// Usage: node build.mjs <dir> [--note "<what changed on GitHub since the last build>"]
// Writes <dir>/overview/index.html (to publish) and <dir>/overview/preview.html (the same page in a full
// document, for a local check), plus <dir>/overview/data.json.
// (v1, the artifact. The local server in v2 builds the same page and data on each request.)

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { optionalJson, pageData, readJson } from "./lib/data.mjs"
import { pageDocument, pageFragment } from "./lib/page.mjs"

const [dir, ...rest] = process.argv.slice(2)
const noteAt = rest.indexOf("--note")
const note = noteAt >= 0 ? rest[noteAt + 1] : null
if (!dir || (noteAt >= 0 && !note)) {
	console.error('Usage: node build.mjs <dir> [--note "<what changed>"]')
	process.exit(2)
}

const pr = readJson(join(dir, "pr.json"))
const findings = optionalJson(dir, "findings.json")
const summary = optionalJson(dir, "summary.json")

for (const [name, data] of [["findings.json", findings], ["summary.json", summary]]) {
	if (data && data.headSha !== pr.headRefOid) {
		console.error(`${name} is for ${data.headSha}, but the PR head is ${pr.headRefOid}. Run check.mjs first.`)
		process.exit(1)
	}
}
if (findings?.findings.some((f) => !f.id)) {
	console.error("findings.json has findings without an id. Run check.mjs first.")
	process.exit(1)
}

const data = pageData(dir, { findings, summary, note })
const page = pageFragment({ title: `PR #${pr.number} review`, h1: pr.title })

const out = join(dir, "overview")
mkdirSync(out, { recursive: true })
writeFileSync(join(out, "data.json"), JSON.stringify(data))
writeFileSync(join(out, "index.html"), page)
writeFileSync(join(out, "preview.html"), pageDocument(page))
const kb = (s) => `${Math.round(Buffer.byteLength(s) / 1024)} KB`
console.log(`Built ${join(out, "index.html")} (${kb(page)}) and data.json (${kb(JSON.stringify(data))})`)
console.log(`${data.files.length} files, ${data.findings.length} findings, ${data.threads.length} threads, summary: ${summary ? "yes" : "no"}`)
