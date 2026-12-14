// The overview page: the fixed viewer (viewer/template.html with viewer.css and viewer.js inlined).
// Shared by build.mjs and server.mjs. No PR data goes into the HTML except the escaped title.

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const viewerDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "viewer")
export const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")

/** The page body as the artifact wants it (no <html> or <head>). Read fresh on every call. */
export function pageFragment({ title, h1 }) {
	const template = readFileSync(join(viewerDir, "template.html"), "utf8")
	const css = readFileSync(join(viewerDir, "viewer.css"), "utf8")
	const js = readFileSync(join(viewerDir, "viewer.js"), "utf8")
	return template
		.replace("{{TITLE}}", () => escapeHtml(title))
		.replace("{{H1}}", () => escapeHtml(h1))
		.replace("/*{{CSS}}*/", () => css)
		.replace("/*{{JS}}*/", () => js.replace(/<\/script/gi, "<\\/script"))
}

/** The same page in a full document. `head` is extra markup for <head>. */
export function pageDocument(fragment, head = "") {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">${head}</head><body>${fragment}</body></html>`
}
