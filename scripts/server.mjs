#!/usr/bin/env node
// The local review server (v2). One per machine, on a fixed port, with a page per PR under review:
//   http://localhost:3741/<owner>/<repo>/<number>/
// It serves the viewer and the PR's data from ~/.cache/pr-overview/<owner>/<repo>/pr-<number>/, saves the
// reviewer's work in review.json there, and pushes changes on disk to open pages (Server-Sent Events).
// It stops by itself after 30 minutes without an open page or a waiting session. No dependencies.
//
// Questions asked on the page are answered there by a headless, read-only session of the PR's agent, Claude or
// Codex (lib/answer.mjs, lib/agent.mjs).
//
// In a dual review, the other agent reviews the PR too, in its own process (second-review.mjs). The server shows
// its progress on the page and reports its end to the lead's wait ("second-review").
//
// The Next steps buttons on the page send events ("go-over", "prepare-post") to the agent session that waits
// for them with `server.mjs wait`: Claude in the background, Codex in a loop of short waits (--timeout).
//
// Usage:
//   node server.mjs start [<PR>] [--agent claude|codex]
//                                  start the server, or reuse the running one. With a PR (a number for the
//                                  repo of the working directory, owner/repo#number, or a PR URL), also
//                                  create the PR's folder and print it with the page's URL. --agent records
//                                  the agent that runs the review (agent.json): the page names it and shows
//                                  its commands, and it answers the page's questions. Default: claude.
//   node server.mjs dir <PR>       print the PR's folder (creates nothing)
//   node server.mjs wait <PR|dir> [--timeout <seconds>] [--no-github] [--agent claude|codex]
//                                  wait for the next event from the PR's page, or a change on GitHub (it runs
//                                  watch.sh), and print it as one line of JSON: {"event": "go-over" |
//                                  "prepare-post" | "second-review" | "github" | "timeout" | "server-stopped" |
//                                  "error", ...}.
//                                  No time limit unless --timeout. GitHub is checked every 2 minutes, also
//                                  across a loop of short waits. When the PR is merged or closed, the wait
//                                  removes its code copy (head-<sha>).
//   node server.mjs status         print whether the server runs, and its PRs
//   node server.mjs stop
//   node server.mjs run            run in the foreground (start uses this)
// The server removes the code copy of a PR folder in which no file changed for PR_OVERVIEW_KEEP_HEAD_DAYS, when
// it starts and then every hour. The rest of the folder stays: it is small, and it is the review's history.
// Environment: PR_OVERVIEW_PORT (default 3741), PR_OVERVIEW_HOME (default ~/.cache/pr-overview),
// PR_OVERVIEW_IDLE_MINUTES (default 30, for tests), PR_OVERVIEW_KEEP_HEAD_DAYS (default 3).

import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import http from "node:http"
import { homedir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { AGENTS, parseAgent, readAgent, writeAgent } from "./lib/agent.mjs"
import { answererStatus, createAnswerer } from "./lib/answer.mjs"
import { gatheredFiles, isGathered, optionalJson, readJson, serverData } from "./lib/data.mjs"
import { escapeHtml, pageDocument, pageFragment } from "./lib/page.mjs"
import { docPath, readReview, updateReview } from "./lib/review.mjs"
import { readSecondReview, secondReviewView, takeSecondReviewEvent } from "./lib/second.mjs"

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.PR_OVERVIEW_HOME ?? join(homedir(), ".cache", "pr-overview")
const PORT = Number(process.env.PR_OVERVIEW_PORT ?? 3741)
const INFO = join(HOME, "server.json")
const LOG = join(HOME, "server.log")
const IDLE_MS = Number(process.env.PR_OVERVIEW_IDLE_MINUTES ?? 30) * 60 * 1000
const KEEP_HEAD_DAYS = Number(process.env.PR_OVERVIEW_KEEP_HEAD_DAYS || 3)
const KEEP_HEAD_MS = (Number.isFinite(KEEP_HEAD_DAYS) && KEEP_HEAD_DAYS >= 0 ? KEEP_HEAD_DAYS : 3) * 24 * 60 * 60 * 1000
const origin = `http://localhost:${PORT}`
// A running server with other code is replaced on start, so a changed skill takes effect.
const codeVersion = createHash("sha1")
	.update(["server.mjs", "lib/agent.mjs", "lib/answer.mjs", "lib/data.mjs", "lib/review.mjs", "lib/diff.mjs", "lib/page.mjs", "lib/second.mjs"].map((f) => readFileSync(join(scriptsDir, f), "utf8")).join("\n"))
	.digest("hex")
	.slice(0, 12)

const name = /^(?!\.\.?$)[\w.-]+$/
const prDir = (owner, repo, number) => join(HOME, owner.toLowerCase(), repo.toLowerCase(), `pr-${number}`)
const pageUrl = (owner, repo, number) => `${origin}/${owner.toLowerCase()}/${repo.toLowerCase()}/${number}/`

/** owner, repo, number from a PR URL, owner/repo#number, or a number (the repo of the working directory). */
function parsePr(text) {
	let match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(text ?? "") ?? /^([^/#\s]+)\/([^/#\s]+)#(\d+)$/.exec(text ?? "")
	if (match) return { owner: match[1], repo: match[2], number: Number(match[3]) }
	match = /^#?(\d+)$/.exec(text ?? "")
	if (match) {
		const here = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { encoding: "utf8" }).trim()
		const [owner, repo] = here.split("/")
		return { owner, repo, number: Number(match[1]) }
	}
	throw new Error(`Not a PR: ${text}. Use a number, owner/repo#number or a PR URL.`)
}

// --- Client side: start, stop, status ---

async function health() {
	try {
		const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(1500) })
		const body = response.ok ? await response.json() : null
		return body?.app === "pr-overview" ? body : null
	} catch {
		return null
	}
}

async function waitFor(check, ms) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		const value = await check()
		if (value) return value
		await new Promise((r) => setTimeout(r, 150))
	}
	return null
}

async function stopServer(reason = "") {
	try {
		await fetch(`http://127.0.0.1:${PORT}/api/stop${reason ? `?reason=${reason}` : ""}`, { method: "POST", headers: { "x-pr-overview": "stop" }, signal: AbortSignal.timeout(1500) })
	} catch {}
	return waitFor(async () => !(await health()), 5000)
}

async function ensureServer({ replace = true } = {}) {
	let running = await health()
	if (running && (running.codeVersion === codeVersion || !replace)) return { running, how: "already running" }
	let how = "started"
	if (running) {
		// Sessions that wait on the old server reconnect to the new one.
		await stopServer("restart")
		how = "restarted with the changed skill"
	}
	mkdirSync(HOME, { recursive: true })
	const log = openSync(LOG, "a")
	spawn(process.execPath, [fileURLToPath(import.meta.url), "run"], { detached: true, stdio: ["ignore", log, log] }).unref()
	running = await waitFor(health, 8000)
	if (!running) {
		const tail = existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").slice(-5).join("\n") : ""
		throw new Error(`The server did not start on port ${PORT}.${tail ? `\nLast lines of ${LOG}:\n${tail}` : ""}`)
	}
	return { running, how }
}

async function cli(command, arg, flags) {
	const flag = (name) => (flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined)
	const agent = flags.includes("--agent") ? parseAgent(flag("--agent")) : null
	if (command === "dir") {
		const { owner, repo, number } = parsePr(arg)
		console.log(prDir(owner, repo, number))
	} else if (command === "start") {
		const pr = arg ? parsePr(arg) : null
		const { how } = await ensureServer()
		console.log(`Server: ${origin} (${how})`)
		if (pr) {
			const dir = prDir(pr.owner, pr.repo, pr.number)
			mkdirSync(dir, { recursive: true })
			if (agent) writeAgent(dir, agent)
			console.log(`Folder: ${dir}`)
			console.log(`Page: ${pageUrl(pr.owner, pr.repo, pr.number)}`)
		}
	} else if (command === "wait") {
		await waitCommand(arg, flags, agent)
	} else if (command === "status") {
		const running = await health()
		if (!running) return console.log("Not running.")
		console.log(`Running at ${origin} (pid ${running.pid}, since ${running.startedAt}, ${running.openPages} open page(s))`)
		for (const pr of listPrs()) {
			const waiting = running.waiting?.includes(`${pr.owner}/${pr.repo}#${pr.number}`) ? `  (a ${AGENTS[readAgent(pr.dir)].name} session waits for it)` : ""
			const second = readSecondReview(pr.dir)
			const reviewing = second?.state === "running" ? `  (${AGENTS[second.agent]?.name ?? second.agent} reviews it too)` : ""
			console.log(`  ${pr.url}  ${pr.title ?? ""}${waiting}${reviewing}`)
		}
	} else if (command === "stop") {
		console.log((await stopServer()) ? "Stopped." : "Could not stop the server.")
	} else if (command === "run") {
		runServer()
	} else {
		console.error("Usage: node server.mjs start [<PR>] [--agent claude|codex] | dir <PR> | wait <PR|dir> [--timeout <seconds>] [--no-github] [--agent claude|codex] | status | stop | run")
		process.exit(2)
	}
}

// --- Client side: wait for the next event ---

/** owner, repo, number from a PR folder in HOME, or anything parsePr takes. */
function prFromArg(arg) {
	if (arg && existsSync(arg) && statSync(arg).isDirectory()) {
		const parts = relative(HOME, resolve(arg)).split(sep)
		const match = parts.length === 3 && !parts[0].startsWith("..") && /^pr-(\d+)$/.exec(parts[2])
		if (!match) throw new Error(`${arg} is not a PR folder in ${HOME}.`)
		return { owner: parts[0], repo: parts[1], number: Number(match[1]) }
	}
	return parsePr(arg)
}

/** One long poll. Resolves with {status, body}, or null when the server could not be reached. */
function waitRequest(pr, seconds) {
	return new Promise((done) => {
		const path = `/${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}/${pr.number}/api/wait?timeout=${seconds}`
		const request = http.request({ host: "127.0.0.1", port: PORT, method: "POST", path, headers: { "x-pr-overview": "session" } }, (response) => {
			let text = ""
			response.setEncoding("utf8")
			response.on("data", (chunk) => (text += chunk))
			response.on("end", () => {
				try {
					done({ status: response.statusCode, body: JSON.parse(text) })
				} catch {
					done(null)
				}
			})
			response.on("error", () => done(null))
		})
		request.on("error", () => done(null))
		request.end()
	})
}

const GITHUB_INTERVAL = 120 // seconds
const mtime = (path) => {
	try {
		return statSync(path).mtimeMs
	} catch {
		return 0
	}
}

// The code copies that lib/answer.mjs headTree makes, about 60 MB each. headTree makes a new one when it needs it.
const HEAD_COPY = /^head-[0-9a-f]{12}(\.partial)?$/
function removeHeadCopies(dir) {
	const copies = existsSync(dir) ? readdirSync(dir).filter((n) => HEAD_COPY.test(n)) : []
	for (const name of copies) rmSync(join(dir, name), { recursive: true, force: true })
	return copies.length
}

async function waitCommand(arg, args, agent) {
	const pr = prFromArg(arg)
	const dir = prDir(pr.owner, pr.repo, pr.number)
	if (!existsSync(dir)) throw new Error(`No review folder for ${pr.owner}/${pr.repo}#${pr.number}. Run server.mjs start <PR> first.`)
	if (agent) writeAgent(dir, agent)
	const timeoutAt = args.indexOf("--timeout")
	const seconds = timeoutAt >= 0 ? Number(args[timeoutAt + 1]) : 0
	if (!(seconds >= 0)) throw new Error("--timeout takes a number of seconds.")
	const deadline = seconds > 0 ? Date.now() + seconds * 1000 : Infinity
	const label = `${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`

	let github = null
	const stopGithub = () => {
		if (!github) return
		try {
			process.kill(-github.pid, "SIGTERM") // watch.sh and its sleep
		} catch {}
		github = null
	}
	let finished = false
	const finish = (event, code = 0) => {
		if (finished) return
		finished = true
		stopGithub()
		process.stdout.write(`${JSON.stringify({ pr: label, ...event, dir })}\n`, () => process.exit(code))
	}
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => (stopGithub(), process.exit(130)))

	// GitHub: the same check as watch.sh, in the same process, so one background command wakes the session.
	// The last check (watch.sh touches github-checked) or gather counts across waits, so a loop of short
	// waits checks GitHub every 2 minutes too, and a wait that ends before the next check skips it.
	const lastCheck = Math.max(mtime(join(dir, "github-checked")), mtime(join(dir, "snapshot.json")))
	const delay = Math.max(0, Math.ceil((lastCheck + GITHUB_INTERVAL * 1000 - Date.now()) / 1000))
	if (!args.includes("--no-github") && existsSync(join(dir, "snapshot.json")) && Date.now() + delay * 1000 < deadline) {
		github = spawn("bash", [join(scriptsDir, "watch.sh"), dir, String(GITHUB_INTERVAL), String(delay)], { detached: true, stdio: ["ignore", "pipe", "pipe"] })
		let out = ""
		let err = ""
		github.stdout.on("data", (chunk) => (out += chunk))
		github.stderr.on("data", (chunk) => (err += chunk))
		github.on("exit", (code) => {
			github = null
			const lines = out.trim().split("\n")
			if (code === 0 && ["merged", "closed"].includes(lines.at(-1))) removeHeadCopies(dir)
			if (code === 0) finish({ event: "github", pr: label, state: lines.at(-1), report: lines.slice(1, -1) })
			else if (code === 1) finish({ event: "error", pr: label, message: err.trim() || "GitHub could not be reached." }, 1)
		})
	}

	let failures = 0
	while (!finished) {
		const left = deadline - Date.now()
		if (left <= 0) return finish({ event: "timeout", pr: label })
		// The server answers "timeout" after at most 10 minutes; ask again until the deadline.
		const answer = await waitRequest(pr, Math.max(1, Math.min(600, Math.ceil(left / 1000))))
		if (finished) return
		if (answer?.status === 200) {
			failures = 0
			if (answer.body?.event && answer.body.event !== "timeout") return finish(answer.body)
			continue
		}
		if (answer && answer.status !== 503) return finish({ event: "error", pr: label, message: answer.body?.error ?? `HTTP ${answer.status}` }, 1)
		// The server is down or restarting: start it (without replacing a running one) and ask again.
		if (++failures > 5) return finish({ event: "error", pr: label, message: `The review server could not be reached. See ${LOG}.` }, 1)
		try {
			await ensureServer({ replace: false })
		} catch {}
		await new Promise((r) => setTimeout(r, 1000))
	}
}

// --- The server ---

function listPrs() {
	const prs = []
	if (!existsSync(HOME)) return prs
	for (const owner of readdirSync(HOME).filter((n) => name.test(n))) {
		const ownerDir = join(HOME, owner)
		if (!statSync(ownerDir).isDirectory()) continue
		for (const repo of readdirSync(ownerDir).filter((n) => name.test(n))) {
			const repoDir = join(ownerDir, repo)
			if (!statSync(repoDir).isDirectory()) continue
			for (const folder of readdirSync(repoDir)) {
				const match = /^pr-(\d+)$/.exec(folder)
				if (!match) continue
				const dir = join(repoDir, folder)
				let pr = null
				try {
					pr = optionalJson(dir, "pr.json")
				} catch {} // Being written: the list shows the folder without its title this time.
				prs.push({ owner, repo, number: Number(match[1]), dir, url: pageUrl(owner, repo, match[1]), title: pr?.title, state: pr?.state, updated: statSync(dir).mtimeMs })
			}
		}
	}
	return prs.sort((a, b) => b.updated - a.updated)
}

// Open pages per PR folder, and what they last saw on disk.
const watched = new Map() // dir -> {clients: Set<response>, dataSig, dataVersion, reviewSig, stableSince}
let lastActivity = Date.now()
const openPages = () => [...watched.values()].reduce((n, w) => n + w.clients.size, 0)

// Agent sessions that wait for a PR's events (server.mjs wait), and events they have not picked up yet.
// A session counts as connected while a wait is open, and for a short while after, while it starts the next.
const EVENT_TYPES = ["go-over", "prepare-post"]
const GRACE_MS = 90 * 1000
const sessions = new Map() // dir -> {label, waiters: Set<{response, timer}>, queue: event[], lastSeen}
function sessionFor(dir, label) {
	let s = sessions.get(dir)
	if (!s) sessions.set(dir, (s = { label, waiters: new Set(), queue: [], lastSeen: 0 }))
	return s
}
const waitingLabels = () => [...sessions.values()].filter((s) => s.waiters.size > 0).map((s) => s.label)
function sessionState(dir) {
	const s = sessions.get(dir)
	return { connected: !!s && (s.waiters.size > 0 || Date.now() - s.lastSeen < GRACE_MS), pending: s ? s.queue.map((e) => e.event) : [], agent: readAgent(dir) }
}
function paintSession(dir) {
	const w = watched.get(dir)
	if (!w) return
	const state = sessionState(dir)
	const sig = JSON.stringify(state)
	if (w.sessionSig === sig) return
	w.sessionSig = sig
	broadcast(dir, "session", state)
}
function finishWait(dir, waiter, status, body) {
	const s = sessions.get(dir)
	if (!s?.waiters.delete(waiter)) return
	clearTimeout(waiter.timer)
	s.lastSeen = Date.now()
	json(waiter.response, status, body)
}
function pickedUp(dir, event) {
	console.log(`${new Date().toISOString()} ${event.pr}: ${event.event} picked up`)
	broadcast(dir, "picked", { type: event.event, at: new Date().toISOString() })
	paintSession(dir)
}

const signature = (dir, names) =>
	names
		.map((n) => {
			try {
				const s = statSync(join(dir, n))
				return `${n}:${s.mtimeMs}:${s.size}`
			} catch {
				return `${n}:-`
			}
		})
		.join("|")
const dataInputs = [...gatheredFiles, "threads.json", "conversation.json", "checked.json", "findings.json", "summary.json", "agent.json"]

function send(response, event, payload) {
	response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}
function broadcast(dir, event, payload) {
	for (const client of watched.get(dir)?.clients ?? []) send(client, event, payload)
}
function reviewChanged(dir, review) {
	const w = watched.get(dir)
	if (w) w.reviewSig = signature(dir, ["review.json"])
	broadcast(dir, "review", review)
}
const answerer = createAnswerer({
	emit: (dir, payload) => broadcast(dir, "answer", payload),
	saved: reviewChanged,
	log: (text) => console.log(`${new Date().toISOString()} ${text}`),
})
function dataVersion(dir) {
	if (!isGathered(dir)) return null
	try {
		return serverData(dir).version
	} catch {
		return null // A file is being written. The next poll sees it complete.
	}
}
function safeReview(dir) {
	try {
		return readReview(dir)
	} catch {
		return null
	}
}

// Poll the folders that have an open page. Data waits until its files are quiet for a moment, so a gather
// in progress (it writes several files) shows once, complete.
// Every use of a code copy also writes a file next to it: a question and its answer go into review.json, and
// the second review writes second-review.json. So a folder in which no file changed for KEEP_HEAD_MS does not
// need its copy, also when the PR is still open.
function pruneHeadCopies() {
	const cutoff = Date.now() - KEEP_HEAD_MS
	let prs
	try {
		prs = listPrs()
	} catch (error) {
		// A folder can go while the list reads it. The next run tries again.
		console.error(`${new Date().toISOString()} could not list the PR folders: ${error.message}`)
		return
	}
	for (const { owner, repo, number, dir } of prs) {
		try {
			const names = readdirSync(dir)
			if (!names.some((n) => HEAD_COPY.test(n))) continue
			if (watched.get(dir)?.clients.size || sessions.get(dir)?.waiters.size) continue
			if (readSecondReview(dir)?.state === "running") continue
			if (Math.max(mtime(dir), ...names.map((n) => mtime(join(dir, n)))) > cutoff) continue
			removeHeadCopies(dir)
			console.log(`${new Date().toISOString()} ${owner}/${repo}#${number}: removed the code copy (no change for ${KEEP_HEAD_MS / 86400000} days)`)
		} catch (error) {
			console.error(`${new Date().toISOString()} ${owner}/${repo}#${number}: could not remove the code copy: ${error.message}`)
		}
	}
}

// A file can change while the poll reads it, and a throw here would stop the server. A folder that fails is
// tried again on the next poll: its signatures stay as they were, so nothing is lost.
function poll() {
	for (const [dir, s] of sessions) {
		try {
			pollSession(dir, s)
		} catch (error) {
			console.error(`${new Date().toISOString()} ${s.label}: poll failed, trying again: ${error.message}`)
		}
	}
	for (const [dir, w] of watched) {
		try {
			pollPage(dir, w)
		} catch (error) {
			console.error(`${new Date().toISOString()} ${dir}: poll failed, trying again: ${error.message}`)
		}
	}
}

function pollSession(dir, s) {
	const waiter = s.waiters.values().next().value
	const second = waiter && takeSecondReviewEvent(dir)
	if (second) {
		finishWait(dir, waiter, 200, { ...second, pr: s.label, at: new Date().toISOString() })
		console.log(`${new Date().toISOString()} ${s.label}: second-review (${second.state}) picked up`)
		paintSession(dir)
	}
	if (s.queue.length && !sessionState(dir).connected) {
		console.log(`${new Date().toISOString()} ${s.label}: no session came back for ${s.queue.map((e) => e.event).join(", ")}`)
		s.queue = []
	}
}

function pollPage(dir, w) {
	paintSession(dir)
	// The agent that answers changes with agent.json, and when a CLI is installed or removed.
	const answererSig = JSON.stringify(answererStatus(dir))
	if (answererSig !== w.answererSig) {
		w.answererSig = answererSig
		broadcast(dir, "answerer", JSON.parse(answererSig))
	}
	// The second review: its progress, its end, and whether the lead merged it.
	const second = secondReviewView(dir)
	const secondSig = JSON.stringify(second)
	if (secondSig !== w.secondSig) {
		w.secondSig = secondSig
		broadcast(dir, "second", second)
	}
	const reviewSig = signature(dir, ["review.json"])
	if (reviewSig !== w.reviewSig) {
		w.reviewSig = reviewSig
		const review = safeReview(dir)
		if (review) broadcast(dir, "review", review)
	}
	const dataSig = signature(dir, dataInputs)
	if (dataSig !== w.dataSig) {
		w.dataSig = dataSig
		w.stableSince = Date.now()
	} else if (w.stableSince && Date.now() - w.stableSince > 1000) {
		w.stableSince = null
		const version = dataVersion(dir)
		if (version !== w.dataVersion) {
			w.dataVersion = version
			broadcast(dir, "data", { version })
		}
	}
}

function json(response, status, body) {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
	response.end(JSON.stringify(body))
}
function html(response, status, body) {
	response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
	response.end(body)
}
function readBody(request, limit = 512 * 1024) {
	return new Promise((resolve, reject) => {
		let size = 0
		const chunks = []
		request.on("data", (chunk) => {
			size += chunk.length
			if (size > limit) {
				reject(new Error("The request is too large."))
				request.destroy()
			} else chunks.push(chunk)
		})
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
		request.on("error", reject)
	})
}

// The state of each PR on GitHub, for the home page. pr.json has the state of the last gather, which gets old
// once no session watches the PR. Merged and closed are final, so the server asks again only for open PRs.
const githubStates = new Map() // "owner/repo#number" -> {state, mergedAt, closedAt, checkedAt}
const STATE_TTL_MS = 2 * 60 * 1000
const execFileAsync = promisify(execFile)
const prKey = (pr) => `${pr.owner}/${pr.repo}#${pr.number}`
const isDone = (state) => state === "MERGED" || state === "CLOSED"

/** Asks GitHub for the state of the PRs, with one GraphQL query per repo. Rejects when a query fails. */
async function refreshStates(prs) {
	const byRepo = new Map()
	for (const pr of prs) {
		const known = githubStates.get(prKey(pr))
		if (isDone(known?.state) || Date.now() - (known?.checkedAt ?? 0) < STATE_TTL_MS) continue
		const repo = `${pr.owner}/${pr.repo}`
		byRepo.set(repo, [...(byRepo.get(repo) ?? []), pr])
	}
	await Promise.all(
		[...byRepo].map(async ([repo, list]) => {
			const [owner, repoName] = repo.split("/")
			const fields = list.map((pr) => `p${pr.number}: pullRequest(number: ${pr.number}) { state mergedAt closedAt }`).join(" ")
			const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`
			let stdout
			try {
				;({ stdout } = await execFileAsync("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${repoName}`], { timeout: 8000 }))
			} catch (error) {
				// When GitHub cannot read one PR (for example a deleted one), gh fails but prints the data of the others.
				if (!error.stdout) throw error
				stdout = error.stdout
			}
			const found = JSON.parse(stdout).data?.repository ?? {}
			for (const pr of list) {
				const live = found[`p${pr.number}`]
				if (live?.state) githubStates.set(prKey(pr), { ...live, checkedAt: Date.now() })
			}
		}),
	)
}

async function homePage() {
	const prs = listPrs()
	// A slow GitHub must not hold the page: after 3 seconds it shows the states it has. The query goes on, and
	// the next load uses its result.
	let stale = false
	await Promise.race([refreshStates(prs), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000).unref())]).catch(() => (stale = true))

	const day = (time) => new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(new Date(time).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) })
	const withState = prs.map((pr) => {
		const live = githubStates.get(prKey(pr))
		const state = live?.state ?? pr.state
		return { ...pr, state, doneAt: Date.parse(live?.mergedAt ?? live?.closedAt ?? "") || null }
	})
	const item = (pr) => {
		const review = safeReview(pr.dir) ?? { decisions: {}, comments: {}, questions: {}, review: {} }
		const openQuestions = Object.values(review.questions).filter((q) => q?.status === "open").length
		const posted = review.review.state?.postedAt ? "posted" : ""
		const connected = sessionState(pr.dir).connected ? `${AGENTS[readAgent(pr.dir)].name} connected` : ""
		const state = isDone(pr.state) ? [pr.state.toLowerCase(), pr.doneAt ? day(pr.doneAt) : ""].filter(Boolean).join(" ") : ""
		const bits = [state, openQuestions ? `${openQuestions} open question(s)` : "", posted, connected].filter(Boolean).join(" · ")
		return `<li><a href="${escapeHtml(pr.url)}">${escapeHtml(prKey(pr))}</a> ${escapeHtml(pr.title ?? "(gathering)")}${bits ? ` <small>${escapeHtml(bits)}</small>` : ""}</li>`
	}
	const open = withState.filter((pr) => !isDone(pr.state))
	const done = withState.filter((pr) => isDone(pr.state)).sort((a, b) => (b.doneAt ?? b.updated) - (a.doneAt ?? a.updated))

	const sections = prs.length
		? [
				stale ? "<p><small>GitHub could not be reached in time, so a PR can show an old state.</small></p>" : "",
				'<h2 style="font-size: 16px">In review</h2>',
				open.length ? `<ul>${open.map(item).join("")}</ul>` : "<p>No open PRs.</p>",
				done.length ? `<details><summary style="cursor: pointer; font-weight: 600">Done (${done.length})</summary><ul>${done.map(item).join("")}</ul></details>` : "",
			].join("")
		: "<p>No PRs under review. Run /pr-overview in Claude Code, or $pr-overview in Codex.</p>"
	return pageDocument(
		`<main style="font: 15px/1.5 system-ui, sans-serif; max-width: 72ch; margin: 32px auto; padding: 0 16px"><h1 style="font-size: 20px">PR reviews</h1>${sections}</main>`,
		"<title>PR reviews</title><style>:root{color-scheme:light dark}</style>",
	)
}

function prPage(dir, owner, repo, number) {
	const pr = optionalJson(dir, "pr.json")
	const fragment = pageFragment({ title: `PR #${number} review`, h1: pr?.title ?? `${owner}/${repo}#${number}` })
	const config = JSON.stringify({ api: `/${owner}/${repo}/${number}/api` }).replace(/</g, "\\u003c")
	return pageDocument(fragment, `<script>window.prOverviewServer = ${config}</script>`)
}

async function handle(request, response) {
	lastActivity = Date.now()
	// Only this machine's browser, by name: refuses DNS rebinding and requests that other sites make.
	const host = request.headers.host ?? ""
	if (![`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`].includes(host)) return json(response, 403, { error: "Unknown host." })
	const requestOrigin = request.headers.origin
	if (request.method !== "GET" && requestOrigin && requestOrigin !== `http://${host}`) return json(response, 403, { error: "Other sites cannot change a review." })

	const url = new URL(request.url, `http://${host}`)
	if (url.pathname === "/api/health") return json(response, 200, { app: "pr-overview", pid: process.pid, port: PORT, startedAt, codeVersion, openPages: openPages(), waiting: waitingLabels() })
	if (url.pathname === "/api/stop" && request.method === "POST" && request.headers["x-pr-overview"] === "stop") {
		json(response, 200, { stopping: true })
		const restart = url.searchParams.get("reason") === "restart"
		return shutdown(restart ? "replaced by a newer server" : "stopped by request", { restart })
	}
	if (url.pathname === "/" && request.method === "GET") return html(response, 200, await homePage())
	if (url.pathname === "/favicon.ico") return response.writeHead(204).end()

	const match = /^\/([^/]+)\/([^/]+)\/(\d+)(\/.*)?$/.exec(url.pathname)
	if (!match || !name.test(match[1]) || !name.test(match[2])) return json(response, 404, { error: "Not found." })
	const [owner, repo, number, rest] = [match[1].toLowerCase(), match[2].toLowerCase(), Number(match[3]), match[4]]
	const dir = prDir(owner, repo, number)
	if (rest === undefined) {
		response.writeHead(302, { location: `/${owner}/${repo}/${number}/` })
		return response.end()
	}
	if (!existsSync(dir)) return html(response, 404, pageDocument(`<p style="font: 15px system-ui; margin: 32px">No review for ${escapeHtml(`${owner}/${repo}#${number}`)}. Run /pr-overview for it in Claude Code, or $pr-overview in Codex.</p>`))

	if (rest === "/" && request.method === "GET") return html(response, 200, prPage(dir, owner, repo, number))
	if (rest === "/data.json" && request.method === "GET") {
		if (!isGathered(dir)) return json(response, 503, { status: "gathering" })
		try {
			return json(response, 200, serverData(dir))
		} catch (error) {
			return json(response, 503, { status: "gathering", error: error.message })
		}
	}
	if (rest === "/api/review" && request.method === "GET") return json(response, 200, readReview(dir))
	if (rest === "/api/events" && request.method === "GET") {
		response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" })
		response.write("retry: 2000\n\n")
		let w = watched.get(dir)
		if (!w) {
			w = { clients: new Set(), dataSig: signature(dir, dataInputs), dataVersion: dataVersion(dir), reviewSig: signature(dir, ["review.json"]), stableSince: null }
			watched.set(dir, w)
		}
		w.clients.add(response)
		send(response, "review", safeReview(dir) ?? {})
		send(response, "data", { version: w.dataVersion })
		send(response, "session", sessionState(dir))
		const status = answererStatus(dir)
		w.answererSig = JSON.stringify(status)
		send(response, "answerer", status)
		for (const job of answerer.current(dir)) send(response, "answer", job)
		const second = secondReviewView(dir)
		w.secondSig = JSON.stringify(second)
		send(response, "second", second)
		const beat = setInterval(() => response.write(": keep-alive\n\n"), 25000)
		response.on("close", () => {
			clearInterval(beat)
			w.clients.delete(response)
			if (w.clients.size === 0) watched.delete(dir)
			lastActivity = Date.now()
		})
		return
	}
	if (rest === "/api/wait" && request.method === "POST") {
		// A custom header: a web page cannot send it to this server (no CORS), so only a local program waits.
		if (request.headers["x-pr-overview"] !== "session") return json(response, 403, { error: "Only server.mjs wait can wait for events." })
		const seconds = Math.min(3600, Math.max(1, Number(url.searchParams.get("timeout")) || 600))
		const s = sessionFor(dir, `${owner}/${repo}#${number}`)
		const second = takeSecondReviewEvent(dir)
		if (second) {
			s.lastSeen = Date.now()
			console.log(`${new Date().toISOString()} ${s.label}: second-review (${second.state}) picked up`)
			return json(response, 200, { ...second, pr: s.label, at: new Date().toISOString() })
		}
		const queued = s.queue.shift()
		if (queued) {
			s.lastSeen = Date.now()
			json(response, 200, queued)
			return pickedUp(dir, queued)
		}
		const waiter = { response, timer: null }
		waiter.timer = setTimeout(() => (finishWait(dir, waiter, 200, { event: "timeout" }), paintSession(dir)), seconds * 1000)
		s.waiters.add(waiter)
		response.on("close", () => {
			if (!s.waiters.delete(waiter)) return
			clearTimeout(waiter.timer)
			s.lastSeen = Date.now()
			lastActivity = Date.now()
			paintSession(dir)
		})
		return paintSession(dir)
	}
	if (rest === "/api/ask" && request.method === "POST") {
		if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) return json(response, 415, { error: "Send JSON." })
		let id
		try {
			id = JSON.parse(await readBody(request, 4096))?.id
		} catch (error) {
			return json(response, 400, { error: `Not JSON (${error.message}).` })
		}
		if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) return json(response, 400, { error: "No question id." })
		try {
			return json(response, 202, { state: answerer.ask(dir, id) })
		} catch (error) {
			return json(response, error.status ?? 500, { error: error.message })
		}
	}
	if (rest === "/api/event" && request.method === "POST") {
		if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) return json(response, 415, { error: "Send JSON." })
		let type
		try {
			type = JSON.parse(await readBody(request, 4096))?.type
		} catch (error) {
			return json(response, 400, { error: `Not JSON (${error.message}).` })
		}
		if (!EVENT_TYPES.includes(type)) return json(response, 400, { error: "Unknown event." })
		if (!sessionState(dir).connected) return json(response, 409, { error: "no_session" })
		const prUrl = optionalJson(dir, "pr.json")?.url ?? `https://github.com/${owner}/${repo}/pull/${number}`
		// Fixed fields only: nothing the page sends reaches the session as text.
		const event = { event: type, pr: `${owner}/${repo}#${number}`, url: prUrl, command: `${AGENTS[readAgent(dir)].command} ${type === "go-over" ? "go over" : "post"} ${prUrl}`, at: new Date().toISOString() }
		const s = sessionFor(dir, event.pr)
		const waiter = s.waiters.values().next().value
		if (waiter) {
			finishWait(dir, waiter, 200, event)
			pickedUp(dir, event)
			return json(response, 200, { status: "delivered" })
		}
		if (!s.queue.some((e) => e.event === type)) s.queue.push(event)
		paintSession(dir)
		return json(response, 200, { status: "queued" })
	}
	const doc = /^\/api\/doc\/([a-z]+\/[^/]+)$/.exec(rest)
	if (doc && (request.method === "PUT" || request.method === "DELETE")) {
		let collection, id
		try {
			;[collection, id] = docPath(doc[1])
		} catch (error) {
			return json(response, 400, { error: error.message })
		}
		let value = null
		if (request.method === "PUT") {
			// JSON only: a cross-site form cannot send it without a preflight, which this server never allows.
			if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) return json(response, 415, { error: "Send JSON." })
			try {
				value = JSON.parse(await readBody(request))
			} catch (error) {
				return json(response, 400, { error: `Not JSON (${error.message}).` })
			}
			if (typeof value !== "object" || value === null || Array.isArray(value)) return json(response, 400, { error: "A document is a JSON object." })
		}
		try {
			let previous
			const review = updateReview(dir, (r) => {
				previous = r[collection][id]
				if (value === null) delete r[collection][id]
				else {
					// What is on GitHub stays marked as posted: the page does not send postedAt back.
					if ((collection === "decisions" || collection === "comments") && previous?.postedAt && value.postedAt === undefined) value.postedAt = previous.postedAt
					r[collection][id] = value
				}
			})
			reviewChanged(dir, review)
			if (collection === "questions") {
				if (value === null) answerer.cancel(dir, id)
				else if (answerer.isOpen(value) && answererStatus(dir).available) {
					// A new question, or a new follow-up, asked on the page: answer it there.
					const asked = (q) => (q ? `${q.question}|${q.followUps?.length ?? 0}|${answerer.isOpen(q)}` : "")
					if (asked(previous) !== asked(value)) {
						try {
							answerer.ask(dir, id)
						} catch {}
					}
				}
			}
			return json(response, 200, review)
		} catch (error) {
			return json(response, 503, { error: error.message })
		}
	}
	return json(response, 404, { error: "Not found." })
}

let startedAt = null
let server = null
let shuttingDown = false

function shutdown(reason, { restart = false } = {}) {
	if (shuttingDown) return
	shuttingDown = true
	console.log(`${new Date().toISOString()} stopping: ${reason}`)
	try {
		if (readJson(INFO).pid === process.pid) rmSync(INFO)
	} catch {}
	// A waiting session reconnects to a replacing server, and stops waiting when the server was stopped.
	for (const [dir, s] of sessions) for (const waiter of [...s.waiters]) finishWait(dir, waiter, restart ? 503 : 200, restart ? { error: "restarting" } : { event: "server-stopped" })
	answerer.stopAll()
	for (const w of watched.values()) for (const client of w.clients) client.end()
	server?.close()
	setTimeout(() => process.exit(0), 200).unref()
}

function runServer() {
	startedAt = new Date().toISOString()
	server = http.createServer((request, response) =>
		handle(request, response).catch((error) => {
			console.error(error)
			if (!response.headersSent) json(response, 500, { error: error.message })
			else response.end()
		}),
	)
	server.on("error", (error) => {
		if (error.code !== "EADDRINUSE") {
			console.error(error)
			process.exit(1)
		}
		// Two starts at once (for example a start and a waiting session): the other one won.
		health().then((running) => {
			console.error(running ? `${new Date().toISOString()} another pr-overview server (pid ${running.pid}) took port ${PORT} first; this one exits.` : `Port ${PORT} is in use by another program. Set PR_OVERVIEW_PORT to use another port.`)
			process.exit(1)
		})
	})
	server.listen(PORT, "127.0.0.1", () => {
		mkdirSync(HOME, { recursive: true })
		writeFileSync(INFO, JSON.stringify({ pid: process.pid, port: PORT, url: origin, startedAt, codeVersion }, null, "\t") + "\n")
		console.log(`${startedAt} listening on ${origin} (pid ${process.pid}, code ${codeVersion})`)
		pruneHeadCopies()
	})
	setInterval(pruneHeadCopies, 60 * 60 * 1000)
	setInterval(poll, 700)
	setInterval(() => {
		if (openPages() === 0 && waitingLabels().length === 0 && Date.now() - lastActivity > IDLE_MS) shutdown(`${IDLE_MS / 60000} minutes without an open page or a waiting session`)
	}, Math.min(60 * 1000, IDLE_MS))
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown(signal))
}

const [command, ...options] = process.argv.slice(2)
const arg = options[0]?.startsWith("--") ? undefined : options[0]
cli(command, arg, arg === undefined ? options : options.slice(1)).catch((error) => {
	console.error(error.message)
	process.exit(1)
})
