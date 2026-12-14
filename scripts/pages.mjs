#!/usr/bin/env node
// Remembers the overview page of each PR, so a later session can find it (to answer queued questions,
// read the saved review, or publish an update to the same URL).
// Usage:
//   node pages.mjs set <owner/repo#number> <artifact URL>
//   node pages.mjs get <owner/repo#number>      prints the URL, or exits 1 when there is none
//   node pages.mjs list
// Stored in ~/.cache/pr-overview/pages.json.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const file = join(homedir(), ".cache", "pr-overview", "pages.json")
const [command, key, url] = process.argv.slice(2)
const pages = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
const validKey = (k) => /^[\w.-]+\/[\w.-]+#\d+$/.test(k ?? "")

if (command === "set" && validKey(key) && /^https:\/\/claude\.ai\/(code\/)?artifact\/[\w-]+$/.test(url ?? "")) {
	pages[key] = { url, updatedAt: new Date().toISOString() }
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, JSON.stringify(pages, null, "\t") + "\n")
	console.log(`${key} → ${url}`)
} else if (command === "get" && validKey(key)) {
	if (!pages[key]) {
		console.error(`No page saved for ${key}.`)
		process.exit(1)
	}
	console.log(pages[key].url)
} else if (command === "list") {
	for (const [k, v] of Object.entries(pages)) console.log(`${k}\t${v.url}\t${v.updatedAt}`)
} else {
	console.error("Usage: pages.mjs set <owner/repo#number> <artifact URL> | get <owner/repo#number> | list")
	process.exit(2)
}
