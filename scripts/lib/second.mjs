// The state of a PR's second review (second-review.mjs), in <dir>/second-review.json. The script writes it;
// the server reads it, shows it on the page, and reports its end to the lead's `server.mjs wait`.
//
// {agent, lead, headSha, state: "running" | "done" | "failed" | "stopped", pid, startedAt, activity, steps,
//  finishedAt?, findings?, file?, note?, error?, deliveredAt?}

import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AGENTS, readAgent } from "./agent.mjs"
import { optionalJson } from "./data.mjs"

export const STATE_FILE = "second-review.json"

/** The agent that reviews second: the one that does not lead the PR's review (agent.json). */
export const otherAgent = (dir) => Object.keys(AGENTS).find((id) => id !== readAgent(dir))

/** Where the second review's findings go. */
export const findingsFile = (agent) => `findings.${agent}.json`

const readState = (dir) => {
	try {
		return JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8"))
	} catch {
		return null
	}
}

const alive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error.code === "EPERM"
	}
}

/** The second review's state, or null. A "running" review whose process is gone reads as "failed". */
export function readSecondReview(dir) {
	const state = readState(dir)
	if (state?.state !== "running" || (state.pid && alive(state.pid))) return state
	// It may have written its end just before it exited.
	const again = readState(dir)
	if (again?.state !== "running") return again
	return { ...again, state: "failed", activity: null, error: "The review process ended without a result. See second-review.log." }
}

export function writeSecondReview(dir, state) {
	const path = join(dir, STATE_FILE)
	writeFileSync(`${path}.tmp`, JSON.stringify(state, null, "\t") + "\n")
	renameSync(`${path}.tmp`, path)
}

/** Whether findings.json merges this agent's review: the lead lists it in `reviewers`. */
export function isMerged(dir, agent) {
	try {
		return !!optionalJson(dir, "findings.json")?.reviewers?.includes(agent)
	} catch {
		return false
	}
}

/** What the page shows: the state without the process details. */
export function secondReviewView(dir) {
	const s = readSecondReview(dir)
	if (!s) return null
	const head = optionalJson(dir, "pr.json")?.headRefOid
	return {
		agent: s.agent,
		state: s.state,
		activity: s.activity ?? null,
		steps: s.steps ?? 0,
		startedAt: s.startedAt,
		finishedAt: s.finishedAt ?? null,
		findings: s.findings ?? null,
		error: s.error ?? null,
		merged: isMerged(dir, s.agent),
		current: !head || s.headSha === head,
	}
}

/**
 * The "second-review" event for the lead's wait, once per review: when it is done or failed and was not
 * reported yet. Marks it reported.
 */
export function takeSecondReviewEvent(dir) {
	const s = readSecondReview(dir)
	if (!s || s.deliveredAt || (s.state !== "done" && s.state !== "failed")) return null
	writeSecondReview(dir, { ...s, deliveredAt: new Date().toISOString() })
	const event = { event: "second-review", agent: s.agent, state: s.state, headSha: s.headSha }
	if (s.state === "done") Object.assign(event, { findings: s.findings, file: join(dir, s.file ?? findingsFile(s.agent)) })
	else event.message = s.error
	return event
}
