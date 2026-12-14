// The agent that runs a PR's review: Claude (Claude Code) or Codex. `server.mjs start <PR> --agent <id>` records it
// in <dir>/agent.json. The page names the agent and shows its commands, and the agent's own CLI answers the
// questions asked on the page. A folder without agent.json is a Claude review.

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const AGENTS = {
	claude: { id: "claude", name: "Claude", app: "Claude Code", command: "/pr-overview", cli: "claude" },
	codex: { id: "codex", name: "Codex", app: "Codex", command: "$pr-overview", cli: "codex" },
}

export function parseAgent(value) {
	if (!AGENTS[value]) throw new Error(`--agent takes ${Object.keys(AGENTS).join(" or ")}, not ${value ?? "nothing"}.`)
	return value
}

/** The id of the PR's agent. */
export function readAgent(dir) {
	try {
		const id = JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"))?.agent
		return AGENTS[id] ? id : "claude"
	} catch {
		return "claude"
	}
}

export function writeAgent(dir, id) {
	if (existsSync(join(dir, "agent.json")) && readAgent(dir) === id) return
	writeFileSync(join(dir, "agent.json"), `${JSON.stringify({ agent: parseAgent(id) })}\n`)
}

const EXTRA_PATHS = {
	claude: [join(homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
	codex: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex", "/Applications/Codex.app/Contents/Resources/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
}
// A missing CLI is looked up again after a minute, so an install shows without a restart.
const found = new Map() // cli -> {path, at}

/** The path of an agent's CLI, or null when it is not installed. */
export function findCli(id) {
	const cli = AGENTS[id].cli
	const known = found.get(cli)
	if (known?.path && existsSync(known.path)) return known.path
	if (known && !known.path && Date.now() - known.at < 60 * 1000) return null
	let path = null
	try {
		path = execFileSync("/bin/sh", ["-c", `command -v ${cli}`], { encoding: "utf8" }).trim() || null
	} catch {}
	path ??= EXTRA_PATHS[id].find((p) => existsSync(p)) ?? null
	found.set(cli, { path, at: Date.now() })
	return path
}
