// PR overview viewer. Fixed code: it renders data.json (built by build.mjs) and never changes per PR.
//
// The reviewer's work is stored in the artifact's database, where the agent reads it to submit the review:
//   decisions/<finding id>  {status: "raise" | "drop", comment?: string, useSuggestion?: boolean}
//   comments/<id>           {path, side, line, startLine?, body, createdAt, headSha}
//   review/state            {verdict: "COMMENT" | "APPROVE" | "REQUEST_CHANGES", body, headSha}
//   questions/<id>          {target: {type: "finding" | "comment" | "line", id?, path, side, line, startLine?}, question,
//                            status: "open" | "answered", createdAt, headSha, answer?, outcome?, answeredAt?}
//                           The agent answers them when the reviewer goes over the review with it, and writes
//                           answer, outcome and status.
// Without the database (a local preview), the same state is kept in this browser only.
// Served by the local review server (v2, scripts/server.mjs), the same documents are saved in review.json
// beside the PR's data, through the server's API, and the server pushes changes on disk (Server-Sent Events).
;(async () => {
	"use strict"

	const main = document.getElementById("main")
	const side = document.getElementById("side")
	const meta = document.getElementById("meta")

	// --- Helpers ---

	function h(tag, attrs, ...children) {
		const el = document.createElement(tag)
		for (const [key, value] of Object.entries(attrs ?? {})) {
			if (value === undefined || value === null || value === false) continue
			if (key === "class") el.className = value
			else if (key === "html") el.innerHTML = value
			else if (key.startsWith("on")) el.addEventListener(key.slice(2), value)
			else el.setAttribute(key, value === true ? "" : value)
		}
		for (const child of children.flat()) {
			if (child === undefined || child === null || child === false) continue
			el.append(child instanceof Node ? child : String(child))
		}
		return el
	}
	const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
	const basename = (path) => path.split("/").pop()
	const dirOf = (path) => path.slice(0, path.length - basename(path).length)
	const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1)
	const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`
	const isEditing = (el) => document.activeElement === el

	// Markdown from GitHub comments is untrusted: always sanitize it.
	function markdown(text) {
		const el = h("div", { class: "md" })
		if (window.marked && window.DOMPurify) {
			el.innerHTML = window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true }))
			for (const a of el.querySelectorAll("a")) {
				a.target = "_blank"
				a.rel = "noopener"
			}
		} else {
			el.textContent = text
			el.style.whiteSpace = "pre-wrap"
		}
		return el
	}

	function highlight(text, language) {
		const hljs = window.hljs
		if (hljs && language !== "plaintext" && hljs.getLanguage(language)) {
			try {
				return hljs.highlight(text, { language, ignoreIllegals: true }).value
			} catch {}
		}
		return escapeHtml(text)
	}

	// --- Data ---

	// The local review server sets window.prOverviewServer. Its event stream carries the saved review
	// ("review"), the version of data.json ("data"), whether an agent session waits for this page's events
	// ("session"), when it picked one up ("picked"), whether questions can be answered here ("answerer"), and
	// answers while they are written ("answer"), and the other agent's review in a dual review ("second"), from the
	// first moment, so listen before loading.
	const server = window.prOverviewServer ?? null
	const feed = server ? { review: null, version: undefined, session: null, answerer: null, answers: new Map(), second: null, on: {} } : null
	if (feed) {
		// An EventSource retries a dropped connection by itself, but gives up for good after an HTTP error, which a
		// server or proxy can send while the server restarts. Then a new one connects, or the page stays offline.
		let retryMs = 2000
		const connect = () => {
			const source = new EventSource(`${server.api}/events`)
			source.addEventListener("review", (e) => ((feed.review = JSON.parse(e.data)), feed.on.review?.(feed.review)))
			source.addEventListener("data", (e) => ((feed.version = JSON.parse(e.data).version), feed.on.data?.(feed.version)))
			source.addEventListener("session", (e) => ((feed.session = JSON.parse(e.data)), feed.on.session?.()))
			source.addEventListener("picked", (e) => feed.on.picked?.(JSON.parse(e.data)))
			source.addEventListener("answerer", (e) => ((feed.answerer = JSON.parse(e.data)), feed.on.answerer?.()))
			source.addEventListener("second", (e) => ((feed.second = JSON.parse(e.data)), feed.on.second?.()))
			source.addEventListener("answer", (e) => {
				const answer = JSON.parse(e.data)
				if (answer.state === "done") feed.answers.delete(answer.id)
				else feed.answers.set(answer.id, answer)
				feed.on.answer?.(answer)
			})
			source.addEventListener("error", () => {
				feed.session = null
				feed.on.session?.()
				feed.on.down?.()
				if (source.readyState === EventSource.CLOSED) {
					setTimeout(connect, retryMs)
					retryMs = Math.min(retryMs * 2, 30000)
				}
			})
			// The server sends the answers in progress again on each connect.
			source.addEventListener("open", () => {
				retryMs = 2000
				feed.answers.clear()
				feed.on.up?.()
			})
		}
		connect()
	}

	let data
	try {
		const response = await fetch("data.json", { cache: "no-store" })
		if (feed && response.status === 503) {
			// The PR is still being read from GitHub. The page loads as soon as it is there.
			main.replaceChildren(h("p", { class: "loading" }, "Reading the PR from GitHub…"))
			feed.on.data = (version) => version && location.reload()
			return
		}
		if (!response.ok) throw new Error(`data.json: HTTP ${response.status}`)
		data = await response.json()
	} catch (error) {
		main.replaceChildren(
			h("p", { class: "error" }, feed ? `The page could not load its data (${error.message}). Is the review server running?` : `The page could not load its data (${error.message}). Build the page again with build.mjs.`),
		)
		return
	}
	const { pr, files, findings, threads } = data
	const conversation = data.conversation ?? []
	// The agent that runs the review (data.agent, set by `server.mjs start --agent`): it wrote the findings, the
	// session that goes over the review is one of its own, and its CLI answers questions on the page. When that
	// CLI is missing, the other agent answers, so an answer names the agent that wrote it.
	const AGENTS = {
		claude: { name: "Claude", command: "/pr-overview" },
		codex: { name: "Codex", command: "$pr-overview" },
	}
	const agent = AGENTS[data.agent] ?? AGENTS.claude
	const agentNamed = (id) => AGENTS[id] ?? agent
	const answererName = () => agentNamed(feed?.answerer?.agent).name
	// A dual review (data.reviewers, the lead first): each finding says which agents found it, and the lead can
	// dispute a finding that only the other agent found. The reviewer decides.
	const reviewers = data.reviewers?.length > 1 ? data.reviewers : null
	const leadName = agentNamed(reviewers?.[0]).name
	const foundByLabel = (f) => (f.foundBy ?? []).map((id) => agentNamed(id).name).join(" + ")
	const byAll = (f) => !!reviewers && reviewers.every((id) => f.foundBy?.includes(id))

	// What is new since this viewer's last visit to this page.
	const visitKey = `pr-overview-visit:${pr.repo}#${pr.number}`
	let lastVisit = null
	try {
		lastVisit = localStorage.getItem(visitKey)
	} catch {}
	setTimeout(() => {
		try {
			localStorage.setItem(visitKey, new Date().toISOString())
		} catch {}
	}, 15000)
	const isNew = (time) => !!lastVisit && !!time && time > lastVisit
	const clock = (iso) => new Date(iso).toLocaleString([], { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })
	const findingById = new Map(findings.map((f) => [f.id, f]))

	// --- State (filled from the store) ---

	const state = {
		decisions: {},
		comments: {},
		questions: {},
		review: { verdict: "COMMENT", body: "" },
		mode: "loading", // loading | db | server | local
		canWrite: true,
		saving: 0,
		saveError: null,
		slow: false,
	}
	let store = null

	// --- Header ---

	{
		const title = document.getElementById("title")
		const match = pr.title.match(/^([A-Za-z]+) \/ ([A-Z][A-Z0-9]*-\d+) \/ (.+)$/)
		if (match) {
			title.textContent = match[3]
			title.before(h("p", { class: "title-labels" }, h("span", { class: "chip" }, match[1]), h("span", { class: "chip" }, match[2])))
		}
	}
	meta.replaceChildren(
		h("a", { href: pr.url, target: "_blank", rel: "noopener" }, `${pr.repo}#${pr.number} ↗`),
		h("span", {}, `by ${pr.author}`),
		h("span", { class: "branch" }, h("code", {}, pr.baseRefName), " ← ", h("code", {}, pr.headRefName)),
		h("span", { class: "counts" }, h("span", { class: "add" }, `+${pr.additions}`), " ", h("span", { class: "del" }, `−${pr.deletions}`), ` in ${pr.changedFiles} files`),
		h("span", {}, "at ", h("a", { href: `https://github.com/${pr.repo}/commit/${pr.headSha}`, target: "_blank", rel: "noopener" }, h("code", {}, pr.headSha.slice(0, 7)))),
		h("span", { title: `${agent.name} refreshes this page while its review session watches the PR.` }, `read from GitHub ${clock(data.builtAt)}`),
		pr.isDraft ? h("span", { class: "chip" }, "Draft") : "",
	)

	// --- Index findings and threads ---

	const severityRank = { blocker: 0, warning: 1, suggestion: 2, praise: 3 }
	const fileOrder = new Map(files.map((f, i) => [f.path, i]))
	const languageByPath = new Map(files.map((f) => [f.path, f.language]))
	const ordered = [...findings].sort(
		(a, b) =>
			Number(!!a.dispute) - Number(!!b.dispute) ||
			severityRank[a.severity] - severityRank[b.severity] ||
			(fileOrder.get(a.path) ?? 0) - (fileOrder.get(b.path) ?? 0) ||
			(a.line ?? 0) - (b.line ?? 0),
	)
	const anchorKey = (path, side, line) => `${path}|${side}|${line}`
	const rangeMarks = new Map()
	for (const finding of findings) {
		if (finding.line === null || finding.outdated) continue
		for (let line = finding.startLine ?? finding.line; line <= finding.line; line++) {
			const key = anchorKey(finding.path, finding.side, line)
			if (!rangeMarks.has(key) || severityRank[finding.severity] < severityRank[rangeMarks.get(key)]) rangeMarks.set(key, finding.severity)
		}
	}

	// --- Rows and the note rows under them ---

	const rows = new Map() // anchor key -> diff row
	const noteCells = new Map() // anchor key -> td that holds the cards under that row
	const fileTops = new Map() // path -> td for file-level cards

	function noteCellFor(key) {
		if (noteCells.has(key)) return noteCells.get(key)
		const row = rows.get(key)
		if (!row) return null
		const td = h("td", { colspan: "4" })
		const tr = h("tr", { class: "note" }, td)
		// Keep notes in a stable order below a composer that may sit right under the row.
		let after = row
		while (after.nextElementSibling?.classList.contains("composer-row")) after = after.nextElementSibling
		after.after(tr)
		noteCells.set(key, td)
		return td
	}

	function dropEmptyNoteCell(key) {
		const td = noteCells.get(key)
		if (td && td.childElementCount === 0) {
			td.parentElement.remove()
			noteCells.delete(key)
		}
	}

	// --- Store: the artifact database, or this browser ---

	function serialWriter(write) {
		const pending = new Map()
		const busy = new Set()
		async function flush(path) {
			if (busy.has(path)) return
			busy.add(path)
			while (pending.has(path)) {
				const value = pending.get(path)
				pending.delete(path)
				state.saving++
				paintStatus()
				try {
					await write(path, value)
					state.saveError = null
				} catch (error) {
					if (error?.code === "unavailable") {
						await new Promise((r) => setTimeout(r, 500 + Math.random() * 1000))
						if (!pending.has(path)) pending.set(path, value)
					} else {
						state.saveError = error?.code === "invalid_argument" && state.mode === "db" ? "You can view this review, but not change it." : `Not saved (${error?.message ?? error}).`
						if (error?.code === "invalid_argument") state.canWrite = false
					}
				} finally {
					state.saving--
					paintStatus()
				}
			}
			busy.delete(path)
		}
		return (path, value) => {
			pending.set(path, value)
			flush(path)
		}
	}

	function snapshotMap(snapshot) {
		const map = {}
		for (const doc of snapshot.docs) map[doc.id] = structuredClone(doc.data())
		return map
	}

	function dbStore(db, user) {
		const write = serialWriter((path, value) => (value === null ? db.doc(path).delete() : db.doc(path).set(value)))
		return {
			mode: "db",
			async canWrite() {
				try {
					const can = await user?.canEdit()
					return can ?? true
				} catch {
					return true
				}
			},
			subscribe(on) {
				const timer = setTimeout(on.slow, 10000)
				const live = (snapshot) => {
					if (!snapshot.metadata.fromCache) {
						clearTimeout(timer)
						on.live()
					}
				}
				const fail = (error) => {
					clearTimeout(timer)
					on.error(error)
				}
				db.collection("decisions").onSnapshot((s) => (on.decisions(snapshotMap(s)), live(s)), fail)
				db.collection("comments").onSnapshot((s) => (on.comments(snapshotMap(s)), live(s)), fail)
				db.doc("review/state").onSnapshot((s) => (on.review(s.exists ? structuredClone(s.data()) : null), live(s)), fail)
				db.collection("questions").onSnapshot((s) => (on.questions(snapshotMap(s)), live(s)), fail)
			},
			newId: () => db.collection("comments").doc().id,
			saveDecision: (id, value) => write(`decisions/${id}`, value),
			saveComment: (id, value) => write(`comments/${id}`, value),
			saveReview: (value) => write("review/state", value),
			saveQuestion: (id, value) => write(`questions/${id}`, value),
		}
	}

	function localStore() {
		const key = `pr-overview:${pr.repo}#${pr.number}`
		let saved = {}
		try {
			saved = JSON.parse(localStorage.getItem(key) ?? "{}") ?? {}
		} catch {}
		const persist = () => {
			try {
				localStorage.setItem(key, JSON.stringify({ decisions: state.decisions, comments: state.comments, review: state.review, questions: state.questions }))
			} catch {}
		}
		return {
			mode: "local",
			canWrite: async () => true,
			subscribe(on) {
				on.decisions(saved.decisions ?? {})
				on.comments(saved.comments ?? {})
				on.review(saved.review ?? null)
				on.questions(saved.questions ?? {})
				on.live()
			},
			newId: () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
			saveDecision: persist,
			saveComment: persist,
			saveReview: persist,
			saveQuestion: persist,
		}
	}

	// The local review server: each change is a PUT or DELETE of one document; the event stream sends the
	// whole saved review after every change, also changes made outside the page (the agent, post.mjs).
	function serverStore() {
		// Changes not yet confirmed by the server, laid over what the stream sends, so an echo of an older
		// change never undoes a newer one on screen.
		const unconfirmed = new Map() // "collection/id" -> value (null: deleted)
		let handlers = null
		let downTimer = null
		// A review from the stream, or a save that the server took, shows that the server is reachable again.
		const markLive = () => {
			clearTimeout(downTimer)
			downTimer = null
			handlers?.live()
		}
		const deliver = () => {
			if (!handlers || !feed.review) return
			const review = structuredClone(feed.review)
			for (const [path, value] of unconfirmed) {
				const [collection, id] = path.split("/")
				review[collection] ??= {}
				if (value === null) delete review[collection][id]
				else review[collection][id] = structuredClone(value)
			}
			handlers.decisions(review.decisions ?? {})
			handlers.comments(review.comments ?? {})
			handlers.review(review.review?.state ?? null)
			handlers.questions(review.questions ?? {})
		}
		const write = serialWriter(async (path, value) => {
			let response
			try {
				response = await fetch(`${server.api}/doc/${path}`, {
					method: value === null ? "DELETE" : "PUT",
					headers: { "content-type": "application/json" },
					body: value === null ? undefined : JSON.stringify(value),
				})
			} catch {
				// The server is not reachable: keep the change and try again.
				throw Object.assign(new Error("The review server is not reachable."), { code: "unavailable" })
			}
			if (!response.ok) {
				const message = (await response.json().catch(() => null))?.error ?? `HTTP ${response.status}`
				if (response.status < 500 && unconfirmed.get(path) === value) {
					unconfirmed.delete(path)
					deliver()
				}
				throw Object.assign(new Error(message), { code: response.status >= 500 ? "unavailable" : "rejected" })
			}
			feed.review = await response.json()
			if (unconfirmed.get(path) === value) unconfirmed.delete(path)
			deliver()
			markLive()
		})
		const save = (path, value) => {
			unconfirmed.set(path, value)
			write(path, value)
		}
		return {
			mode: "server",
			canWrite: async () => true,
			subscribe(on) {
				handlers = on
				feed.on.review = () => {
					deliver()
					markLive()
				}
				feed.on.down = () => (downTimer ??= setTimeout(on.slow, 2000))
				if (feed.review) feed.on.review()
			},
			newId: () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
			saveDecision: (id, value) => save(`decisions/${id}`, value),
			saveComment: (id, value) => save(`comments/${id}`, value),
			saveReview: (value) => save("review/state", value),
			saveQuestion: (id, value) => save(`questions/${id}`, value),
		}
	}

	async function openStore() {
		if (feed) return serverStore()
		let db = null
		let user = null
		try {
			if (window.claude?.use) [db, user] = await Promise.all([window.claude.use("db"), window.claude.use("user")])
		} catch {}
		return db ? dbStore(db, user) : localStore()
	}

	// Coalesce typing into one write per pause.
	const timers = new Map()
	function soon(key, fn) {
		clearTimeout(timers.get(key))
		timers.set(key, setTimeout(() => (timers.delete(key), fn()), 600))
	}
	function now(key, fn) {
		clearTimeout(timers.get(key))
		timers.delete(key)
		fn()
	}

	function saveDecision(id) {
		const d = state.decisions[id] ?? {}
		const value = {}
		if (d.status) value.status = d.status
		if (d.comment !== undefined) value.comment = d.comment
		if (d.useSuggestion === false) value.useSuggestion = false
		store?.saveDecision(id, Object.keys(value).length ? value : null)
	}

	function saveReview() {
		store?.saveReview({ verdict: state.review.verdict, body: state.review.body ?? "", headSha: pr.headSha })
	}

	// --- Finding cards ---

	const cards = new Map()

	function findingCard(finding) {
		const lines = finding.startLine ? `L${finding.startLine}–${finding.line}` : `L${finding.line}`
		const loc = finding.line === null ? "file" : finding.outdated ? `was ${lines}` : lines
		const textarea = h("textarea", { id: `comment-${finding.id}`, rows: 3, spellcheck: "true" })
		textarea.value = finding.comment
		const edited = h("span", { class: "edited", hidden: true }, "Edited")
		const reset = h("button", { class: "link-button", type: "button", hidden: true }, "Reset to draft")
		textarea.addEventListener("input", () => {
			const d = (state.decisions[finding.id] ??= {})
			if (textarea.value === finding.comment) delete d.comment
			else d.comment = textarea.value
			paintCard(finding.id)
			paintReview()
			soon(`d:${finding.id}`, () => saveDecision(finding.id))
		})
		reset.addEventListener("click", () => {
			const d = (state.decisions[finding.id] ??= {})
			delete d.comment
			textarea.value = finding.comment
			paintCard(finding.id)
			paintReview()
			now(`d:${finding.id}`, () => saveDecision(finding.id))
		})

		let suggestion = null
		let checkbox = null
		if (finding.suggestion !== undefined) {
			checkbox = h("input", { type: "checkbox", id: `suggest-${finding.id}`, checked: true })
			suggestion = h(
				"div",
				{ class: "suggestion" },
				h("label", { for: checkbox.id }, checkbox, "Post the fix as a suggestion the author can apply"),
				h("pre", { html: highlight(finding.suggestion, languageByPath.get(finding.path) ?? "plaintext") }),
			)
			checkbox.addEventListener("change", () => {
				const d = (state.decisions[finding.id] ??= {})
				if (checkbox.checked) delete d.useSuggestion
				else d.useSuggestion = false
				paintCard(finding.id)
				paintReview()
				now(`d:${finding.id}`, () => saveDecision(finding.id))
			})
		}

		const raise = h("button", { type: "button", "data-act": "raise", "aria-pressed": "false" }, "Raise")
		const drop = h("button", { type: "button", "data-act": "drop", "aria-pressed": "false" }, "Drop")
		raise.addEventListener("click", () => decide(finding.id, "raise"))
		drop.addEventListener("click", () => decide(finding.id, "drop"))
		const qa = h("div", { class: "qa" })
		const askSlot = h("div", {})
		const ask = h("button", { type: "button", class: "link-button" }, `Ask ${agent.name}`)
		const askTarget = { type: "finding", id: finding.id, path: finding.path, side: finding.side, line: finding.line }
		if (finding.startLine) askTarget.startLine = finding.startLine
		ask.addEventListener("click", () => openAsk(askSlot, askTarget))

		const card = h(
			"article",
			{ class: `finding sev-${finding.severity}`, id: finding.id, tabindex: "-1", "aria-label": finding.title },
			h(
				"header",
				{ class: "finding-head" },
				h("span", { class: "sev-label" }, capitalize(finding.severity)),
				finding.category !== "other" && h("span", { class: "category" }, finding.category),
				finding.outdated && h("span", { class: "chip outdated", title: finding.outdated }, "Outdated"),
				reviewers && h("span", { class: `chip found-by${byAll(finding) ? " both" : ""}`, title: `Found by ${foundByLabel(finding)}` }, foundByLabel(finding)),
				finding.dispute && h("span", { class: "chip disputed", title: `${leadName} checked the code and disagrees` }, "Disputed"),
				h("span", { class: "loc" }, loc),
				h("h3", {}, finding.title),
			),
			finding.outdated && h("p", { class: "outdated-note" }, `${finding.outdated} Check it against the new code before you raise it.`),
			finding.dispute && h("p", { class: "dispute-note" }, h("b", {}, `${leadName} disagrees:`), " ", inlineMarkdown(finding.dispute)),
			h("div", { class: "finding-body field" }, h("label", { for: textarea.id }, "Comment to post"), textarea),
			suggestion && h("div", { class: "finding-body" }, suggestion),
			h("div", { class: "finding-body" }, reasoning(finding.body)),
			qa,
			askSlot,
			h("footer", { class: "finding-foot" }, h("div", { class: "decide", role: "group", "aria-label": "Decision" }, raise, drop), ask, edited, reset),
		)
		const postedNote = h("p", { class: "posted-note", hidden: true })
		card.querySelector(".finding-head").after(postedNote)
		cards.set(finding.id, { card, raise, drop, ask, textarea, edited, reset, checkbox, suggestion, qa, postedNote })
		card.addEventListener("focusin", () => setCurrent(finding.id, false))
		card.addEventListener("click", () => setCurrent(finding.id, false))
		paintCard(finding.id)
		return card
	}

	// The reasoning behind a finding: three lines, and the rest on request.
	function reasoning(text) {
		const body = h("div", { class: "why clamped" }, markdown(text))
		const toggle = h("button", { type: "button", class: "link-button" }, "Show all reasoning")
		toggle.addEventListener("click", () => {
			const open = body.classList.toggle("clamped")
			toggle.textContent = open ? "Show all reasoning" : "Show less"
		})
		return h("div", { class: "reasoning" }, h("span", { class: "reasoning-label" }, `Why ${agent.name} flagged this`), body, toggle)
	}

	function paintCard(id) {
		const entry = cards.get(id)
		if (!entry) return
		const finding = findingById.get(id)
		const d = state.decisions[id] ?? {}
		entry.card.classList.toggle("is-raised", d.status === "raise")
		entry.card.classList.toggle("is-dropped", d.status === "drop")
		// Once posted, the GitHub thread on this line is the live version of this finding.
		entry.card.classList.toggle("is-posted", !!d.postedAt)
		entry.postedNote.hidden = !d.postedAt
		if (d.postedAt) {
			const url = state.review.postedReviewUrl
			const threadStatus = threadState(threadFor(d.comment ?? finding.comment))
			entry.postedNote.replaceChildren(
				"Posted to GitHub",
				threadStatus ? h("span", { class: `thread-state ${threadStatus === "Resolved" ? "resolved" : "open"}` }, ` · ${threadStatus}`) : "",
				url ? " · " : "",
				url ? h("a", { href: url, target: "_blank", rel: "noopener" }, "open the review ↗") : "",
			)
		}
		entry.raise.setAttribute("aria-pressed", String(d.status === "raise"))
		entry.drop.setAttribute("aria-pressed", String(d.status === "drop"))
		const text = d.comment ?? finding.comment
		if (!isEditing(entry.textarea) && entry.textarea.value !== text) entry.textarea.value = text
		entry.edited.hidden = entry.reset.hidden = d.comment === undefined
		if (entry.checkbox) {
			entry.checkbox.checked = d.useSuggestion !== false
			entry.suggestion.classList.toggle("off", d.useSuggestion === false)
		}
		for (const control of [entry.raise, entry.drop, entry.ask, entry.textarea, entry.checkbox, entry.reset]) if (control) control.disabled = !state.canWrite
	}

	function decide(id, status) {
		if (!state.canWrite) return
		const d = (state.decisions[id] ??= {})
		d.status = d.status === status ? undefined : status
		paintCard(id)
		paintSide()
		now(`d:${id}`, () => saveDecision(id))
	}

	function threadCard(thread) {
		const outdated = thread.line == null || thread.isOutdated
		const comments = thread.comments.map((comment) =>
			h(
				"div",
				{ class: "comment" },
				h(
					"div",
					{ class: "comment-head" },
					h("b", {}, comment.author),
					comment.isBot && h("span", { class: "chip" }, "bot"),
					isNew(comment.createdAt) && h("span", { class: "chip new" }, "New"),
					h("a", { href: comment.url, target: "_blank", rel: "noopener" }, "on GitHub ↗"),
				),
				markdown(comment.body),
			),
		)
		const chips = [
			thread.isResolved ? h("span", { class: "chip resolved" }, "Resolved") : h("span", { class: "chip open" }, "Open"),
			outdated && h("span", { class: "chip outdated", title: "A later commit changed this code." }, "Outdated"),
			thread.comments.some((c) => isNew(c.createdAt)) && h("span", { class: "chip new" }, "New"),
		]
		if (!thread.isResolved) return h("div", { class: "thread" }, h("div", { class: "thread-head" }, chips), comments)
		// A resolved thread is done: one line with who and the last word, the rest on request.
		const last = thread.comments[thread.comments.length - 1]
		const gist = (last?.body ?? "").replace(/```[\s\S]*?```/g, " ").replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim().slice(0, 140)
		return h(
			"details",
			{ class: "thread resolved" },
			h("summary", { class: "thread-head" }, chips, h("span", { class: "thread-gist" }, h("b", {}, last?.author ?? ""), " ", gist)),
			comments,
		)
	}

	// The GitHub thread that a posted finding or comment became, found by its first comment's text.
	const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim()
	function threadFor(body) {
		const start = squash(body).slice(0, 60)
		if (!start) return null
		return threads.find((t) => squash(t.comments[0]?.body).startsWith(start)) ?? null
	}
	function threadState(thread) {
		if (!thread) return null
		const replies = thread.comments.length - 1
		if (thread.isResolved) return "Resolved"
		return replies ? `Open · ${replies === 1 ? "1 reply" : `${replies} replies`}` : "Open"
	}

	// --- Your own comments ---

	const ownCards = new Map() // id -> {card, key, body, editor}

	function ownCard(id) {
		const c = state.comments[id]
		const loc = c.startLine && c.startLine !== c.line ? `L${c.startLine}–${c.line}` : `L${c.line}`
		const body = h("div", { class: "own-body" })
		const textarea = h("textarea", { id: `own-${id}`, rows: 3, "aria-label": "Edit your comment" })
		const editor = h(
			"div",
			{ class: "field", hidden: true },
			textarea,
			h(
				"div",
				{ class: "finding-foot" },
				h("button", { type: "button", class: "primary", onclick: () => finishEdit(true) }, "Save"),
				h("button", { type: "button", class: "plain", onclick: () => finishEdit(false) }, "Cancel"),
			),
		)
		const qa = h("div", { class: "qa" })
		const askSlot = h("div", {})
		const askButton = h("button", { type: "button", class: "link-button" }, `Ask ${agent.name}`)
		askButton.addEventListener("click", () => {
			const c = state.comments[id]
			const target = { type: "comment", id, path: c.path, side: c.side, line: c.line }
			if (c.startLine) target.startLine = c.startLine
			openAsk(askSlot, target)
		})
		const editButton = h("button", { type: "button", class: "link-button" }, "Edit")
		const deleteButton = h("button", { type: "button", class: "link-button" }, "Delete")
		let confirmTimer = null
		editButton.addEventListener("click", () => {
			textarea.value = state.comments[id].body
			editor.hidden = false
			body.hidden = true
			textarea.focus()
		})
		deleteButton.addEventListener("click", () => {
			if (deleteButton.dataset.confirm) {
				clearTimeout(confirmTimer)
				delete state.comments[id]
				store?.saveComment(id, null)
				// Questions about a deleted comment have nothing left to point at.
				for (const [qid, q] of Object.entries(state.questions)) {
					if (q?.target?.type !== "comment" || q.target.id !== id) continue
					delete state.questions[qid]
					store?.saveQuestion(qid, null)
				}
				applyComments(state.comments)
				return
			}
			deleteButton.dataset.confirm = "1"
			deleteButton.textContent = "Click again to delete"
			confirmTimer = setTimeout(() => {
				delete deleteButton.dataset.confirm
				deleteButton.textContent = "Delete"
			}, 3000)
		})
		function finishEdit(save) {
			if (save && textarea.value.trim()) {
				state.comments[id] = { ...state.comments[id], body: textarea.value.trim() }
				store?.saveComment(id, state.comments[id])
			}
			editor.hidden = true
			body.hidden = false
			paintOwn(id)
		}
		textarea.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) finishEdit(true)
			if (e.key === "Escape") finishEdit(false)
		})
		const card = h(
			"article",
			{ class: "own", id: `own-card-${id}`, tabindex: "-1" },
			h("header", { class: "finding-head" }, h("span", { class: "own-label" }, "Your comment"), c.outdated && h("span", { class: "chip outdated", title: c.outdated }, "Outdated"), h("span", { class: "loc" }, c.outdated ? `was ${loc}` : loc), state.canWrite && editButton, state.canWrite && askButton, state.canWrite && deleteButton),
			body,
			editor,
			qa,
			askSlot,
		)
		return { card, body, editor, textarea, qa }
	}

	function paintOwn(id) {
		const entry = ownCards.get(id)
		if (!entry || !entry.editor.hidden) return
		entry.body.replaceChildren(markdown(state.comments[id].body))
	}

	function applyComments(map) {
		state.comments = map
		for (const [id, entry] of ownCards) {
			if (map[id] && !map[id].postedAt) continue
			entry.card.remove()
			ownCards.delete(id)
			dropEmptyNoteCell(entry.key)
		}
		for (const [id, c] of Object.entries(map)) {
			if (c.postedAt) continue
			const key = c.outdated ? `outdated|${c.path}` : anchorKey(c.path, c.side, c.line)
			let entry = ownCards.get(id)
			if (entry && (entry.key !== key || entry.outdated !== !!c.outdated)) {
				// Its anchor moved after new commits: build the card again in its new place.
				entry.card.remove()
				dropEmptyNoteCell(entry.key)
				ownCards.delete(id)
				entry = null
			}
			if (!entry) {
				entry = { ...ownCard(id), key, outdated: !!c.outdated }
				ownCards.set(id, entry)
				const top = fileTops.get(c.path)
				const cell = c.outdated ? null : noteCellFor(key)
				if (cell) cell.append(entry.card)
				else if (top) {
					top.row.hidden = false
					top.cell.append(entry.card)
				}
			}
			paintOwn(id)
		}
		applyQuestions()
	}

	// --- Questions for the agent: asked here, answered here by the local server, or in the agent's session ---

	const lineQuestionCards = new Map() // anchor key -> {card, list, key}

	function targetKey(target) {
		if (target.type === "finding") return `finding:${target.id}`
		if (target.type === "comment") return `comment:${target.id}`
		return `line:${anchorKey(target.path, target.side, target.line)}`
	}

	function targetLabel(target) {
		const lines = target.line == null ? "file" : target.startLine ? `${target.startLine}–${target.line}` : `${target.line}`
		const where = `${basename(target.path)}:${lines}`
		if (target.type === "finding") return `On “${findingById.get(target.id)?.title ?? "a finding"}”`
		if (target.type === "comment") return `On your comment at ${where}`
		return `On ${where}`
	}

	// Questions are saved here and answered when the reviewer goes over the review in the agent's session.
	// The command works in any session of that agent opened in the PR's repo.
	const goOverPhrase = `${agent.command} go over ${pr.url}`
	const postPhrase = `${agent.command} post ${pr.url}`

	function saveQuestion(target, question) {
		const id = store.newId()
		const value = { target, question, status: "open", createdAt: new Date().toISOString(), headSha: pr.headSha }
		state.questions = { ...state.questions, [id]: value }
		store.saveQuestion(id, value)
		applyQuestions()
	}

	let toastTimer = null
	const toast = h("div", { class: "toast", role: "status", hidden: true })
	document.body.append(toast)
	function showToast(text) {
		toast.textContent = text
		toast.hidden = false
		clearTimeout(toastTimer)
		toastTimer = setTimeout(() => (toast.hidden = true), 5000)
	}
	const savedText = `Question saved. ${agent.name} answers it when you go over the review together.`
	// The local server answers questions in the page, with a session of the agent that only reads the PR's code.
	const canAnswer = () => !!feed?.answerer?.available
	const answerHint = () => `${answererName()} answers it here, usually within half a minute. It reads the code at the PR’s head and changes nothing.`
	const waitHint = () =>
		feed?.answerer && !feed.answerer.available
			? `It can’t be answered here (${feed.answerer.reason}) ${agent.name} answers it when you go over the review together.`
			: `${agent.name} answers it when you go over the review together.`

	async function askNow(id) {
		try {
			const response = await fetch(`${server.api}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) })
			if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? `HTTP ${response.status}`)
		} catch (error) {
			showToast(`${answererName()} could not start the answer: ${error.message}`)
		}
	}

	// The comment text an answer proposes: its last quote block.
	function proposedComment(text) {
		const blocks = []
		let block = null
		for (const line of String(text ?? "").split("\n")) {
			if (/^\s*>/.test(line)) (block ??= []).push(line.replace(/^\s*> ?/, ""))
			else if (block) blocks.push(block), (block = null)
		}
		if (block) blocks.push(block)
		return blocks.at(-1)?.join("\n").trim() || null
	}

	function canUseAsComment(q) {
		const t = q.target
		if (t?.type === "finding") return findingById.has(t.id) && !state.decisions[t.id]?.postedAt
		if (t?.type === "comment") return !!state.comments[t.id] && !state.comments[t.id].postedAt
		return t?.type === "line" && t.line != null
	}

	function useAsComment(id, text) {
		const q = state.questions[id]
		const t = q.target
		if (t.type === "finding") {
			const d = (state.decisions[t.id] ??= {})
			d.status = "raise"
			d.comment = text
			paintCard(t.id)
			paintSide()
			paintReview()
			now(`d:${t.id}`, () => saveDecision(t.id))
		} else if (t.type === "comment") {
			state.comments[t.id] = { ...state.comments[t.id], body: text }
			store.saveComment(t.id, state.comments[t.id])
			paintOwn(t.id)
		} else {
			const cid = store.newId()
			const comment = { path: t.path, side: t.side, line: t.line, body: text, createdAt: new Date().toISOString(), headSha: pr.headSha }
			if (t.startLine) comment.startLine = t.startLine
			applyComments({ ...state.comments, [cid]: comment })
			store.saveComment(cid, comment)
		}
		const value = { ...q, outcome: t.type === "line" ? "Added as my comment" : "Used as my comment" }
		state.questions = { ...state.questions, [id]: value }
		store.saveQuestion(id, value)
		applyQuestions()
		showToast(t.type === "finding" ? "The finding is raised with this comment." : t.type === "comment" ? "Your comment now has this text." : "Added as your comment on these lines.")
	}

	// A follow-up box per question, kept across repaints so typing survives an update.
	const followUpSlots = new Map()
	function followUpSlot(id) {
		if (!followUpSlots.has(id)) followUpSlots.set(id, h("div", {}))
		return followUpSlots.get(id)
	}
	function openFollowUp(id) {
		const slot = followUpSlot(id)
		const textarea = h("textarea", { rows: 2, placeholder: "Ask a follow-up", "aria-label": `Follow-up question for ${agent.name}` })
		const close = () => slot.replaceChildren()
		const submit = () => {
			const question = textarea.value.trim()
			if (!question) return textarea.focus()
			const q = state.questions[id]
			if (!q) return close()
			const value = { ...q, status: "open", followUps: [...(q.followUps ?? []), { question, askedAt: new Date().toISOString() }] }
			state.questions = { ...state.questions, [id]: value }
			store.saveQuestion(id, value)
			close()
			applyQuestions()
		}
		textarea.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit()
			if (e.key === "Escape") close()
		})
		slot.replaceChildren(
			h("div", { class: "ask-box" }, textarea, h("div", { class: "finding-foot" }, h("button", { type: "button", class: "primary", onclick: submit }, "Ask"), h("button", { type: "button", class: "plain", onclick: close }, "Cancel"))),
		)
		textarea.focus()
	}

	// A small box to write a question. `slot` is where it opens, `target` what it is about.
	function openAsk(slot, target) {
		if (!state.canWrite) return
		const textarea = h("textarea", { rows: 2, placeholder: "For example “Would this be a good suggestion?” or “What does this do?”", "aria-label": `Question for ${agent.name}` })
		const close = () => slot.replaceChildren()
		const submit = () => {
			const question = textarea.value.trim()
			if (!question) return textarea.focus()
			saveQuestion(target, question)
			close()
			if (!canAnswer()) showToast(savedText)
		}
		textarea.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit()
			if (e.key === "Escape") close()
		})
		slot.replaceChildren(
			h(
				"div",
				{ class: "ask-box" },
				textarea,
				h("p", { class: "q-hint" }, canAnswer() ? answerHint() : waitHint()),
				h("div", { class: "finding-foot" }, h("button", { type: "button", class: "primary", onclick: submit }, canAnswer() ? "Ask" : "Save question"), h("button", { type: "button", class: "plain", onclick: close }, "Cancel")),
			),
		)
		textarea.focus()
	}

	function questionBlock(id, q) {
		const fromThread = !!q.threadId
		const remove = h("button", { type: "button", class: "link-button" }, q.status === "open" ? "Withdraw" : "Remove")
		remove.addEventListener("click", () => {
			const { [id]: _, ...rest } = state.questions
			state.questions = rest
			store.saveQuestion(id, null)
			followUpSlots.delete(id)
			applyQuestions()
		})
		// The first question and its follow-ups, each with its answer once there is one.
		const items = [{ question: q.question, answer: q.answer, answeredBy: q.answeredBy }, ...(q.followUps ?? [])]
		const lastAnswered = items.findLastIndex((item) => item.answer)
		const thread = []
		items.forEach((item, i) => {
			if (i > 0) thread.push(h("div", { class: "q-head follow-up" }, h("span", { class: "q-label" }, "You asked")))
			thread.push(markdown(item.question))
			if (!item.answer) return
			const last = i === lastAnswered && i === items.length - 1
			const proposal = last && state.canWrite && canUseAsComment(q) ? proposedComment(item.answer) : null
			thread.push(
				h(
					"div",
					{ class: "answer" },
					h("div", { class: "q-head" }, h("span", { class: "q-label" }, agentNamed(item.answeredBy).name), last && q.outcome ? h("span", { class: "chip outcome" }, q.outcome) : null),
					markdown(item.answer),
					last &&
						q.status === "answered" &&
						(proposal || (canAnswer() && state.canWrite)) &&
						h(
							"div",
							{ class: "answer-actions" },
							proposal && h("button", { type: "button", class: "link-button", title: proposal, onclick: () => useAsComment(id, proposal) }, q.target.type === "line" ? "Add as my comment" : "Use as my comment"),
							canAnswer() && state.canWrite && h("button", { type: "button", class: "link-button", onclick: () => openFollowUp(id) }, "Ask a follow-up"),
						),
				),
			)
		})
		if (q.status === "open") {
			const live = feed?.answers.get(id)
			if (live && live.state !== "error") {
				const activity = live.activity || (live.state === "queued" ? "Waiting…" : "Writing…")
				thread.push(h("div", { class: "answer is-live" }, h("div", { class: "q-head" }, h("span", { class: "q-label" }, live.agent ? agentNamed(live.agent).name : answererName()), h("span", { class: "live-activity" }, activity)), live.text ? markdown(live.text) : null))
			} else if (!canAnswer()) {
				thread.push(h("p", { class: "q-hint" }, waitHint()))
			} else if (live) {
				thread.push(
					h(
						"p",
						{ class: "q-hint error" },
						`${live.agent ? agentNamed(live.agent).name : answererName()} could not answer here: ${live.error} `,
						state.canWrite && h("button", { type: "button", class: "link-button", onclick: () => askNow(id) }, "Try again"),
					),
				)
			} else {
				thread.push(h("p", { class: "q-hint" }, "Not answered yet. ", state.canWrite && h("button", { type: "button", class: "link-button", onclick: () => askNow(id) }, "Answer now")))
			}
		}
		return h(
			"div",
			{ class: `question ${q.status === "answered" ? "is-answered" : "is-open"}`, "data-question": id },
			h(
				"div",
				{ class: "q-head" },
				h("span", { class: "q-label" }, "You asked"),
				h("span", { class: "chip" }, q.status === "answered" ? "Answered" : "Open"),
				state.canWrite && remove,
			),
			...thread,
			q.status === "answered" && fromThread && h("p", { class: "q-hint" }, "The full discussion is in the comment thread."),
			followUpSlot(id),
		)
	}

	// Repaint one question while its answer streams in.
	function paintQuestion(id) {
		const q = state.questions[id]
		if (!q) return
		for (const el of main.querySelectorAll(`[data-question="${CSS.escape(id)}"]`)) el.replaceWith(questionBlock(id, q))
	}

	function questionsFor(key) {
		return Object.entries(state.questions)
			.filter(([, q]) => q?.target && targetKey(q.target) === key)
			.sort(([, a], [, b]) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""))
	}

	function applyQuestions() {
		for (const [id, entry] of cards) entry.qa.replaceChildren(...questionsFor(`finding:${id}`).map(([qid, q]) => questionBlock(qid, q)))
		for (const [id, entry] of ownCards) entry.qa.replaceChildren(...questionsFor(`comment:${id}`).map(([qid, q]) => questionBlock(qid, q)))
		const lineKeys = new Set(
			Object.values(state.questions)
				.filter((q) => q?.target?.type === "line")
				.map((q) => anchorKey(q.target.path, q.target.side, q.target.line)),
		)
		for (const [key, entry] of lineQuestionCards) {
			if (lineKeys.has(key)) continue
			entry.card.remove()
			lineQuestionCards.delete(key)
			dropEmptyNoteCell(key)
		}
		for (const key of lineKeys) {
			let entry = lineQuestionCards.get(key)
			if (!entry) {
				const cell = noteCellFor(key)
				if (!cell) continue
				const list = h("div", { class: "qa" })
				const [path, side, line] = key.split("|")
				const card = h("article", { class: "own question-card", tabindex: "-1" }, h("header", { class: "finding-head" }, h("span", { class: "own-label" }, "Question"), h("span", { class: "loc" }, `L${line}`)), list)
				cell.append(card)
				entry = { card, list, key }
				lineQuestionCards.set(key, entry)
			}
			entry.list.replaceChildren(...questionsFor(`line:${key}`).map(([qid, q]) => questionBlock(qid, q)))
		}
		paintSide()
	}

	function scrollToQuestion(id) {
		showView("changes")
		const el = main.querySelector(`[data-question="${CSS.escape(id)}"]`)
		if (!el) return
		el.closest(".file")?.classList.remove("collapsed")
		el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" })
		el.classList.remove("flash-box")
		void el.offsetWidth
		el.classList.add("flash-box")
	}

	// --- Composer: click a line number to comment, shift-click to extend to a range ---

	let composer = null // {path, side, hunk, startLine, line, row, textarea}

	function lineButton(file, hunkIndex, side, lineNo) {
		const button = h("button", { type: "button", class: "ln", "aria-label": `Comment on line ${lineNo}`, title: "Comment on this line (shift-click to select a range)" }, lineNo)
		button.addEventListener("click", (event) => {
			if (!state.canWrite) return
			if (event.shiftKey && composer && composer.path === file.path && composer.side === side && composer.hunk === hunkIndex) {
				const start = Math.min(composer.startLine ?? composer.line, composer.line, lineNo)
				const end = Math.max(composer.startLine ?? composer.line, composer.line, lineNo)
				openComposer(file.path, side, hunkIndex, start === end ? undefined : start, end, composer.textarea.value)
			} else {
				openComposer(file.path, side, hunkIndex, undefined, lineNo, "")
			}
		})
		return button
	}

	function closeComposer() {
		if (!composer) return
		composer.row.remove()
		for (const row of main.querySelectorAll("tr.selecting")) row.classList.remove("selecting")
		composer = null
	}

	function openComposer(path, side, hunk, startLine, line, text) {
		closeComposer()
		const row = rows.get(anchorKey(path, side, line))
		if (!row) return
		for (let n = startLine ?? line; n <= line; n++) rows.get(anchorKey(path, side, n))?.classList.add("selecting")
		const textarea = h("textarea", { id: "composer", rows: 3, placeholder: `Write a comment to post, or a question for ${agent.name} about these lines. Markdown works.`, "aria-label": "New comment or question" })
		textarea.value = text
		const submit = () => {
			const body = textarea.value.trim()
			if (!body) return textarea.focus()
			const id = store.newId()
			const comment = { path, side, line, body, createdAt: new Date().toISOString(), headSha: pr.headSha }
			if (startLine) comment.startLine = startLine
			state.comments = { ...state.comments, [id]: comment }
			store.saveComment(id, comment)
			closeComposer()
			applyComments(state.comments)
		}
		textarea.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit()
			if (e.key === "Escape") closeComposer()
		})
		const askAboutLines = () => {
			const question = textarea.value.trim()
			if (!question) return textarea.focus()
			const target = { type: "line", path, side, line }
			if (startLine) target.startLine = startLine
			saveQuestion(target, question)
			closeComposer()
			if (!canAnswer()) showToast(savedText)
		}
		const label = startLine ? `Lines ${startLine}–${line}` : `Line ${line}`
		const tr = h(
			"tr",
			{ class: "note composer-row" },
			h(
				"td",
				{ colspan: "4" },
				h(
					"div",
					{ class: "own composing" },
					h("header", { class: "finding-head" }, h("span", { class: "own-label" }, "New comment"), h("span", { class: "loc" }, `${label} · shift-click another line to select a range`)),
					textarea,
					h(
						"div",
						{ class: "finding-foot" },
						h("button", { type: "button", class: "primary", onclick: submit }, "Add comment"),
						h("button", { type: "button", class: "plain", onclick: askAboutLines, title: canAnswer() ? `Ask ${answererName()} about these lines instead of adding a comment` : `Save this as a question for ${agent.name} instead of a comment` }, canAnswer() ? `Ask ${answererName()}` : "Save as question"),
						h("button", { type: "button", class: "plain", onclick: closeComposer }, "Cancel"),
						h("span", { class: "edited" }, "⌘↩ to add, Esc to cancel"),
					),
				),
			),
		)
		row.after(tr)
		composer = { path, side, hunk, startLine, line, row: tr, textarea }
		textarea.focus()
	}

	// --- Files and diff ---

	function fileView(file) {
		const findingCount = findings.filter((f) => f.path === file.path).length
		const toggle = h("button", { class: "toggle", type: "button", "aria-expanded": "true", "aria-label": `Collapse ${file.path}` }, "▾")
		const section = h(
			"section",
			{ class: "file", id: `file-${fileOrder.get(file.path)}` },
			h(
				"div",
				{ class: "file-head" },
				toggle,
				h("span", { class: "path" }, h("span", { class: "dir" }, dirOf(file.path)), h("b", {}, basename(file.path))),
				file.oldPath && h("span", { class: "chip" }, `renamed from ${basename(file.oldPath)}`),
				file.status === "added" && h("span", { class: "chip" }, "new file"),
				file.status === "deleted" && h("span", { class: "chip" }, "deleted"),
				h("span", { class: "counts" }, h("span", { class: "add" }, `+${file.additions}`), " ", h("span", { class: "del" }, `−${file.deletions}`), findingCount ? h("span", { class: "n" }, plural(findingCount, "finding")) : null),
				h("a", { href: `${pr.url}/files`, target: "_blank", rel: "noopener" }, "GitHub ↗"),
			),
		)
		toggle.addEventListener("click", () => {
			const collapsed = section.classList.toggle("collapsed")
			toggle.textContent = collapsed ? "▸" : "▾"
			toggle.setAttribute("aria-expanded", String(!collapsed))
		})

		const body = h("div", { class: "file-body" })
		section.append(body)
		if (file.status === "binary") {
			body.append(h("p", { class: "loading", style: "padding: 10px 14px; margin: 0" }, "Binary file, not shown."))
			return section
		}
		const tbody = h("tbody")
		body.append(h("table", { class: "diff" }, h("colgroup", {}, h("col", { class: "num" }), h("col", { class: "num" }), h("col", { class: "sign" }), h("col", {})), tbody))
		const topCell = h("td", { colspan: "4" })
		const topRow = h("tr", { class: "note", hidden: true }, topCell)
		tbody.append(topRow)
		fileTops.set(file.path, { row: topRow, cell: topCell })

		let previousEnd = null
		file.hunks.forEach((hunk, hunkIndex) => {
			const first = hunk.lines.find((l) => l[2] !== null)?.[2] ?? hunk.lines[0]?.[1]
			if (previousEnd !== null && first > previousEnd + 1) {
				tbody.append(h("tr", { class: "gap" }, h("td", { colspan: "4" }, `⋯ ${first - previousEnd - 1} unchanged lines`)))
			}
			tbody.append(h("tr", { class: "hunk" }, h("td", { colspan: "2" }), h("td", { colspan: "2" }, hunk.header || " ")))
			for (const [type, oldNo, newNo, text] of hunk.lines) {
				const side = type === "-" ? "old" : "new"
				const lineNo = side === "old" ? oldNo : newNo
				const key = anchorKey(file.path, side, lineNo)
				const mark = rangeMarks.get(key)
				const row = h(
					"tr",
					{
						class: [type === "+" ? "add" : type === "-" ? "del" : "ctx", mark ? `anchored sev-${mark}` : ""].join(" "),
						"data-key": key,
						// A stable id, so a comment thread pinned to this row stays on it when rows are added above.
						id: `r${fileOrder.get(file.path)}-${side === "old" ? "o" : "n"}${lineNo}`,
					},
					h("td", { class: "num" }, side === "old" ? lineButton(file, hunkIndex, "old", oldNo) : oldNo ?? ""),
					h("td", { class: "num" }, side === "new" ? lineButton(file, hunkIndex, "new", newNo) : ""),
					h("td", { class: "sign" }, type === " " ? "" : type === "-" ? "−" : "+"),
					h("td", { class: "code", html: highlight(text, file.language) || " " }),
				)
				tbody.append(row)
				rows.set(key, row)
				// An unchanged line exists on both sides: GitHub threads can sit on either.
				if (type === " ") rows.set(anchorKey(file.path, "old", oldNo), row)
			}
			previousEnd = hunk.lines.findLast((l) => l[2] !== null)?.[2] ?? previousEnd
		})
		return section
	}

	// --- Views: Summary (the story of the PR) and All changes (the full diff) ---

	const changesView = h("div", { class: "view changes-view" }, ...files.map(fileView))
	const summaryView = h("div", { class: "view summary-view" })
	const finishView = h("div", { class: "view finish-view" })
	const tabButtons = {}
	const tabBar = h("div", { class: "tabs", role: "group", "aria-label": "Views" })
	const statusStrip = h("p", { class: "status-strip", role: "status" })
	const viewBar = h("div", { class: "view-bar" }, tabBar, statusStrip)
	for (const [name, label] of [["summary", "Summary"], ["changes", "All changes"], ["finish", "Finish review"]]) {
		if (name === "summary" && !data.summary) continue
		// A jump from the summary shows All changes without changing the hash, so a click on the tab that
		// matches the hash switches the view directly.
		const open = () => (location.hash === `#${name}` ? showView(name) : (location.hash = name))
		tabButtons[name] = h("button", { type: "button", "aria-pressed": "false", onclick: open }, label)
		tabBar.append(tabButtons[name])
	}
	let currentView = null

	function showView(name) {
		if (name === "summary" && !data.summary) name = "changes"
		if (currentView === name) return
		currentView = name
		summaryView.hidden = name !== "summary"
		changesView.hidden = name !== "changes"
		finishView.hidden = name !== "finish"
		// Later: on a page that opens on #finish, the step buttons do not exist yet.
		if (name === "finish") setTimeout(paintStepButtons)
		for (const [key, button] of Object.entries(tabButtons)) button.setAttribute("aria-pressed", String(key === name))
	}

	// Links inside the page (#summary, #changes, #file-3) all go through the hash.
	function routeHash() {
		const name = decodeURIComponent(location.hash.slice(1))
		if (name === "summary" || name === "changes" || name === "finish") return showView(name)
		const target = name ? document.getElementById(name) : null
		if (target && changesView.contains(target)) {
			showView("changes")
			target.closest(".file")?.classList.remove("collapsed")
			target.scrollIntoView({ block: "start" })
			return
		}
		showView(data.summary ? "summary" : "changes")
	}
	window.addEventListener("hashchange", routeHash)

	const layerNames = {
		domain: "Domain",
		networking: "Networking",
		data: "Data",
		"shared-logic": "Shared logic",
		"design-system": "Design system",
		presentation: "Presentation",
		app: "App",
		tests: "Tests",
		config: "Config",
		other: "Other",
	}

	function inlineMarkdown(text) {
		const el = h("span", { class: "md-inline" })
		if (window.marked?.parseInline && window.DOMPurify) el.innerHTML = window.DOMPurify.sanitize(window.marked.parseInline(text))
		else el.textContent = text
		return el
	}

	// The rows of a file's diff whose line on `side` is within start..end. A removed line counts at the
	// position of the next new line, so it shows between the lines around it.
	function rowsInRange(file, side, start, end) {
		const picked = []
		file.hunks.forEach((hunk, hunkIndex) => {
			const lines = hunk.lines
			for (let i = 0; i < lines.length; i++) {
				const [type, oldNo, newNo] = lines[i]
				let position = side === "new" ? newNo : oldNo
				if (position === null) {
					const next = lines.slice(i + 1).find((l) => (side === "new" ? l[2] : l[1]) !== null)
					position = next ? (side === "new" ? next[2] : next[1]) : null
				}
				if (position !== null && position >= start && position <= end) picked.push({ line: lines[i], hunkIndex, position })
				else if (position === null && type !== " ") {
					// A change at the very end of a hunk: count it after the last line.
					const last = [...lines.slice(0, i)].reverse().find((l) => (side === "new" ? l[2] : l[1]) !== null)
					const after = last ? (side === "new" ? last[2] : last[1]) + 1 : null
					if (after !== null && after >= start && after <= end) picked.push({ line: lines[i], hunkIndex, position: after })
				}
			}
		})
		return picked
	}

	const summaryPills = [] // {box, path, side, start, end}

	function excerpt(ref) {
		const side = ref.side ?? "new"
		const file = files.find((f) => f.path === ref.path)
		const fileIndex = fileOrder.get(ref.path)
		const lines = ref.start === ref.end ? `line ${ref.start}` : `lines ${ref.start}–${ref.end}`
		const jump = h("a", { href: "#changes", class: "jump" }, "Show in all changes")
		jump.addEventListener("click", (event) => {
			event.preventDefault()
			showView("changes")
			const row = main.querySelector(`#r${fileIndex}-${side === "old" ? "o" : "n"}${ref.start}`) ?? document.getElementById(`file-${fileIndex}`)
			row?.closest(".file")?.classList.remove("collapsed")
			row?.scrollIntoView({ block: "center" })
			if (row?.tagName === "TR") {
				row.classList.remove("flash")
				void row.offsetWidth
				row.classList.add("flash")
			}
		})
		const head = h("div", { class: "excerpt-head" }, h("span", { class: "path" }, h("span", { class: "dir" }, dirOf(ref.path)), h("b", {}, basename(ref.path))), h("span", { class: "lines" }, lines), jump)
		const box = h("figure", { class: "excerpt" }, ref.note && h("figcaption", {}, ref.note), head)
		if (!file) {
			box.append(h("p", { class: "q-hint" }, "This file is not in the diff."))
			return box
		}
		const picked = rowsInRange(file, side, ref.start, ref.end)
		const tbody = h("tbody")
		let previous = null
		for (const { line, hunkIndex, position } of picked) {
			if (previous && (hunkIndex !== previous.hunkIndex || position > previous.position + 1)) {
				tbody.append(h("tr", { class: "gap" }, h("td", { colspan: "4" }, "⋯")))
			}
			const [type, oldNo, newNo, text] = line
			const rowSide = type === "-" ? "old" : "new"
			const mark = rangeMarks.get(anchorKey(file.path, rowSide, rowSide === "old" ? oldNo : newNo))
			tbody.append(
				h(
					"tr",
					{ class: [type === "+" ? "add" : type === "-" ? "del" : "ctx", mark ? `anchored sev-${mark}` : ""].join(" ") },
					h("td", { class: "num" }, oldNo ?? ""),
					h("td", { class: "num" }, newNo ?? ""),
					h("td", { class: "sign" }, type === " " ? "" : type === "-" ? "−" : "+"),
					h("td", { class: "code", html: highlight(text, file.language) || " " }),
				),
			)
			previous = { hunkIndex, position }
		}
		if (picked.length === 0) box.append(h("p", { class: "q-hint" }, "No changed code in this range."))
		else box.append(h("div", { class: "excerpt-code" }, h("table", { class: "diff" }, h("colgroup", {}, h("col", { class: "num" }), h("col", { class: "num" }), h("col", { class: "sign" }), h("col", {})), tbody)))
		const pills = h("div", { class: "pills" })
		box.append(pills)
		summaryPills.push({ box: pills, path: ref.path, side, start: ref.start, end: ref.end })
		return box
	}

	const overlaps = (target, pill) =>
		target?.path === pill.path && (target.side ?? "new") === pill.side && target.line != null && (target.startLine ?? target.line) <= pill.end && target.line >= pill.start

	// Links from the summary to the review items on the shown code. The cards live in All changes.
	function paintSummaryPills() {
		for (const pill of summaryPills) {
			const items = []
			for (const f of findings) {
				if (!overlaps(f, pill)) continue
				const status = state.decisions[f.id]?.status
				items.push(
					h(
						"button",
						{ type: "button", class: `pill sev-${f.severity}${status === "drop" ? " is-dropped" : ""}`, onclick: () => setCurrent(f.id, true) },
						h("span", { class: "dot" }),
						h("span", {}, f.title),
						h("span", { class: "state" }, status === "raise" ? "Raise" : status === "drop" ? "Drop" : capitalize(f.severity)),
					),
				)
			}
			for (const [id, c] of Object.entries(state.comments)) {
				if (!overlaps(c, pill)) continue
				items.push(h("button", { type: "button", class: "pill own-pill", onclick: () => scrollToOwn(id) }, h("span", { class: "dot own-dot" }), h("span", {}, c.body.split("\n")[0].slice(0, 70)), h("span", { class: "state" }, "Your comment")))
			}
			for (const [id, q] of Object.entries(state.questions)) {
				if (!overlaps(q?.target, pill)) continue
				items.push(
					h(
						"button",
						{ type: "button", class: "pill", onclick: () => scrollToQuestion(id) },
						h("span", { class: `dot ${q.status === "open" ? "q-open-dot" : "q-done-dot"}` }),
						h("span", {}, q.question.split("\n")[0].slice(0, 70)),
						h("span", { class: "state" }, q.status === "answered" ? "Answered" : "Question"),
					),
				)
			}
			pill.box.replaceChildren(...items)
		}
	}

	if (data.summary) {
		const { tldr, sections, decisions: prDecisions } = data.summary
		summaryView.append(
			h(
				"section",
				{ class: "tldr" },
				tldr.before && h("p", {}, h("b", {}, "Before"), " ", inlineMarkdown(tldr.before)),
				h("p", {}, h("b", {}, tldr.before ? "Now" : "In short"), " ", inlineMarkdown(tldr.now)),
			),
		)
		if (prDecisions.length) {
			summaryView.append(
				h(
					"section",
					{ class: "decisions" },
					h("h2", {}, "Decisions"),
					prDecisions.map((d) =>
						h(
							"details",
							{ class: "decision" },
							h("summary", {}, h("span", { class: "decision-title" }, inlineMarkdown(d.title)), d.source && h("span", { class: "chip" }, d.source === "description" ? "From the description" : "Read from the code")),
							h("div", { class: "decision-body" }, h("p", {}, inlineMarkdown(d.why)), d.tradeoff && h("p", { class: "tradeoff" }, h("b", {}, "Trade-off "), inlineMarkdown(d.tradeoff)), (d.refs ?? []).map(excerpt)),
						),
					),
				),
			)
		}
		for (const section of sections) {
			summaryView.append(
				h(
					"section",
					{ class: "story" },
					h("p", { class: "layer" }, layerNames[section.layer] ?? section.layer),
					h("h2", {}, section.title),
					h("p", { class: "story-text" }, inlineMarkdown(section.text)),
					section.refs.map(excerpt),
				),
			)
		}
	}

	const updateNote = data.update
		? h("div", { class: "update-note", role: "status" }, h("b", {}, `Updated from GitHub ${clock(data.builtAt)}`), " ", data.update.text)
		: null
	if (data.summary?.writtenFor) {
		summaryView.prepend(
			h("p", { class: "outdated-note" }, `This summary was written for commit ${data.summary.writtenFor.slice(0, 7)}. The PR has new commits since, so parts of it may describe older code.`),
		)
	}
	// Served by the local server while the agent is still writing the review.
	const reviewingNote =
		data.reviewing?.findings || data.reviewing?.summary
			? h(
					"div",
					{ class: "update-note", role: "status" },
					h("b", {}, "Reviewing…"),
					" ",
					data.reviewing.findings
						? `${agent.name} is reviewing this PR. The findings and the summary appear here when they are ready. Meanwhile you can read the diff and add your own comments.`
						: `${agent.name} is writing the summary. It appears here when it is ready.`,
				)
			: null
	main.replaceChildren(...[updateNote, reviewingNote, viewBar, summaryView, changesView, finishView].filter(Boolean))
	routeHash()

	// Place existing threads, then findings, under their rows.
	for (const thread of threads) {
		const cell = thread.line == null || thread.isOutdated ? null : noteCellFor(anchorKey(thread.path, thread.side, thread.line))
		if (cell) cell.append(threadCard(thread))
		else {
			const top = fileTops.get(thread.path)
			if (!top) continue
			top.row.hidden = false
			top.cell.append(threadCard(thread))
		}
	}
	for (const finding of findings) {
		if (finding.line === null || finding.outdated) {
			const top = fileTops.get(finding.path)
			if (top) {
				top.row.hidden = false
				top.cell.append(findingCard(finding))
			}
		} else {
			noteCellFor(anchorKey(finding.path, finding.side, finding.line))?.append(findingCard(finding))
		}
	}

	// --- Side column: review, findings, your comments, files ---

	let filter = "all"
	let currentId = null
	const filterLabels = { all: "All", open: "To decide", raise: "Raise", drop: "Drop" }
	// A dual review adds a second filter, on who found a finding. It combines with the decision filter above. Each
	// finding is in one group: found by both, only by one agent, or disputed by the lead.
	let source = null
	const sourceOf = (f) => (f.dispute ? "disputed" : byAll(f) ? "both" : `only:${f.foundBy?.[0]}`)
	const sourceGroups = reviewers
		? [
				["both", "Both"],
				...reviewers.map((id) => [`only:${id}`, `${agentNamed(id).name} only`]),
				["disputed", "Disputed"],
			]
				.map(([key, label]) => ({ key, label, count: findings.filter((f) => sourceOf(f) === key).length }))
				.filter((g) => g.count > 0)
		: []

	const verdicts = [
		["COMMENT", "Comment", "Feedback without approving"],
		["APPROVE", "Approve", "The PR can merge"],
		["REQUEST_CHANGES", "Request changes", "Changes are needed before merging"],
	]
	const verdictInputs = verdicts.map(([value]) => h("input", { type: "radio", name: "verdict", id: `verdict-${value}`, value }))
	const reviewBody = h("textarea", { id: "review-body", rows: 3, placeholder: "Optional. Posted at the top of the review." })
	const reviewCounts = h("p", { class: "review-counts" })
	const reviewWarnings = h("div", { class: "review-warnings" })
	// Each next step is a button that sends its command to the agent session watching this page: on the local
	// server as an event that `server.mjs wait` prints, on an artifact (Claude only) as a comment sent to Claude.
	// Without such a session, the command is there to copy.
	let commentsApi = null
	const stepButtons = []
	const sessionNote = h("p", { class: "q-hint session-note", role: "status", hidden: !feed })

	async function sendEvent(type) {
		const response = await fetch(`${server.api}/event`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type }) })
		const body = await response.json().catch(() => ({}))
		if (response.status === 409) throw Object.assign(new Error("No session"), { code: "no_session" })
		if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
		return body.status
	}

	function stepRow(id, type, title, label, phrase, detail) {
		const run = h("button", { type: "button", class: "primary", disabled: true }, label)
		const copy = h("button", { type: "button", class: "link-button" }, "Copy the command")
		const text = h("code", { title: phrase }, phrase)
		const note = h("p", { class: "q-hint step-note", role: "status" })
		const row = h(
			"li",
			{ id },
			h("b", {}, title),
			h("span", { class: "step-detail" }, detail),
			h("div", { class: "step-actions" }, run, copy),
			h("span", { class: "step-phrase", hidden: true }, text),
			note,
		)
		copy.addEventListener("click", () => {
			text.parentElement.hidden = false
			const done = () => {
				copy.textContent = "Copied"
				setTimeout(() => (copy.textContent = "Copy the command"), 2000)
			}
			navigator.clipboard?.writeText(phrase).then(done, () => window.getSelection()?.selectAllChildren(text))
		})
		const step = { type, run, note, sent: null }
		run.addEventListener("click", async () => {
			run.disabled = true
			note.classList.remove("error")
			if (feed) {
				try {
					step.sent = (await sendEvent(type)) === "delivered" ? "picked" : "waiting"
				} catch (error) {
					step.sent = null
					note.classList.add("error")
					note.textContent =
						error?.code === "no_session" ? `No ${agent.name} session is waiting for this page. Copy the command and paste it into a chat with ${agent.name}.` : `Not sent (${error?.message ?? error}). Copy the command instead.`
				}
				return paintStepButtons()
			}
			try {
				const anchor = await commentsApi.anchorFor(row)
				await commentsApi.sendToClaude({ anchor, text: phrase })
				note.textContent = "Sent. Claude picks it up in Claude Code, and replies in a comment here."
			} catch (error) {
				note.classList.add("error")
				note.textContent =
					error?.code === "consent_required"
						? "Allow this page to comment for you, then press the button again."
						: error?.code === "claude_unavailable"
							? "No Claude session is watching this page right now. Copy the command and type it in Claude Code."
							: `Not sent (${error?.message ?? error}). Copy the command instead.`
			}
			run.disabled = false
		})
		stepButtons.push(step)
		return row
	}

	// The local server: a button works while an agent session waits for this page's events. The page knows the agent
	// but not the app it runs in (T3, the desktop app, a CLI), so the text points to the chat with the agent.
	function paintServerSteps() {
		const session = feed.session
		const connected = !!session?.connected
		const { name } = agentNamed(session?.agent)
		sessionNote.textContent = !session
			? "Can’t reach the review server on this computer."
			: connected
				? `${name} is connected. Each button starts its step in your chat with ${name}.`
				: `No ${name} session is waiting for this page. Copy a command and paste it into a chat with ${name}.`
		sessionNote.classList.toggle("connected", connected)
		for (const step of stepButtons) {
			step.run.disabled = !connected || !state.canWrite
			if (step.sent === "waiting" && !session?.pending?.includes(step.type)) {
				// The server dropped it: the session did not come back in time.
				step.sent = null
				step.note.classList.add("error")
				step.note.textContent = `No ${name} session picked it up. Copy the command and paste it into a chat with ${name}.`
			} else if (step.sent === "waiting") step.note.textContent = `Sent. ${name} picks it up when it is free.`
			else if (step.sent === "picked") step.note.textContent = `${name} picked it up. Go on in your chat with ${name}.`
		}
	}

	async function paintStepButtons() {
		if (feed) return paintServerSteps()
		let mode = "off"
		try {
			mode = commentsApi?.canSendToClaude ? await commentsApi.canSendToClaude() : "off"
		} catch {}
		for (const { run, note } of stepButtons) {
			run.disabled = mode !== "available" || !state.canWrite
			if (mode === "available") continue
			note.textContent =
				mode === "no_session"
					? "No Claude session is watching this page right now. Copy the command and type it in Claude Code."
					: mode === "writers_only"
						? "Only the reviewer can start these."
						: "These buttons work on the published page while its review session is open. Copy the command instead."
		}
	}

	const nextSteps = h(
		"div",
		{ class: "next-steps" },
		h("h2", {}, "Next steps"),
		sessionNote,
		h(
			"ol",
			{},
			stepRow("step-go-over", "go-over", `Go over the review with ${agent.name}`, `Go over with ${agent.name}`, goOverPhrase, `${agent.name} answers your questions and checks every comment that would be posted. You discuss it in your chat with ${agent.name}.`),
			stepRow("step-post", "prepare-post", "Post the review to GitHub", "Prepare the post", postPhrase, `${agent.name} shows exactly what it will post in your chat, and posts only after you say yes there.`),
		),
	)
	const localNote = h("p", { class: "q-hint", hidden: true }, `This copy saves only in this browser, so ${agent.name} can’t read it. Use the published page.`)
	const postList = h("ol", { class: "post-list" })
	finishView.append(
		h(
			"section",
			{ class: "review-box" },
			h("h2", {}, "Your review"),
			h(
				"fieldset",
				{ class: "verdicts" },
				h("legend", {}, "Verdict"),
				h("div", { class: "segments" }, verdicts.map(([value, label, hint], i) => h("label", { for: verdictInputs[i].id, title: hint }, verdictInputs[i], h("span", {}, label)))),
			),
			h("div", { class: "field" }, h("label", { for: reviewBody.id }, "Summary comment"), reviewBody),
			reviewWarnings,
			localNote,
		),
		h("section", { class: "post-preview" }, h("h2", {}, "What will be posted"), reviewCounts, postList),
		nextSteps,
	)
	verdictInputs.forEach((input) =>
		input.addEventListener("change", () => {
			state.review = { ...state.review, verdict: input.value }
			paintReview()
			now("review", saveReview)
		}),
	)
	reviewBody.addEventListener("input", () => {
		state.review = { ...state.review, body: reviewBody.value }
		soon("review", saveReview)
	})

	const findingsBox = h("section", {})
	// The other agent's review in a dual review: its progress while it runs (local server), then who found what.
	const secondBox = h("p", { class: "second-line", role: "status", hidden: true })
	const ownBox = h("section", {})
	const questionsBox = h("section", {})
	const statusLine = h("p", { class: "save-status", role: "status" })
	const conversationBox = h("section", { hidden: conversation.length === 0 })
	{
		const people = conversation.filter((c) => !c.isBot).reverse()
		const bots = conversation.filter((c) => c.isBot)
		const newCount = conversation.filter((c) => isNew(c.createdAt)).length
		const item = (c) =>
			h(
				"li",
				{},
				h(
					"a",
					{ href: c.url, target: "_blank", rel: "noopener", class: "conversation-item" },
					h("span", { class: "item-title" }, c.body.replace(/<[^>]*>/g, " ").replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim().slice(0, 110) || "(no text)", h("small", {}, `${c.author}${c.kind === "review" ? ` · review, ${c.state.toLowerCase().replace(/_/g, " ")}` : ""} · ${clock(c.createdAt)}`)),
					isNew(c.createdAt) ? h("span", { class: "chip new" }, "New") : h("span", {}),
				),
			)
		conversationBox.append(
			...[
			h("h2", {}, `On GitHub (${conversation.length})${newCount ? ` · ${newCount} new` : ""}`),
			h("ul", { class: "list" }, people.slice(0, 6).map(item)),
			people.length > 6 && h("a", { href: pr.url, target: "_blank", rel: "noopener", class: "q-hint" }, `${people.length - 6} more on GitHub ↗`),
			bots.length > 0 && h("details", { class: "bots" }, h("summary", { class: "q-hint" }, `${bots.length} from bots`), h("ul", { class: "list" }, bots.reverse().map(item))),
			].filter(Boolean),
		)
	}
	const filesBox = h(
		"section",
		{},
		h("h2", {}, `Files (${files.length})`),
		h(
			"ul",
			{ class: "list files" },
			files.map((file) => {
				const n = findings.filter((f) => f.path === file.path).length
				return h(
					"li",
					{},
					h(
						"a",
						{ href: `#file-${fileOrder.get(file.path)}`, title: file.path },
						h("span", { class: "item-title" }, basename(file.path), h("small", {}, dirOf(file.path) || "/")),
						h("span", { class: "counts" }, h("span", { class: "add" }, `+${file.additions}`), " ", h("span", { class: "del" }, `−${file.deletions}`), n ? h("span", { class: "n" }, `●${n}`) : null),
					),
				)
			}),
		),
	)
	const keys = h(
		"p",
		{ class: "keys" },
		h("kbd", {}, "J"), " / ", h("kbd", {}, "K"), " next / previous finding · ", h("kbd", {}, "R"), " raise · ", h("kbd", {}, "D"), " drop · click a line number to comment",
	)
	side.replaceChildren(secondBox, findingsBox, questionsBox, ownBox, conversationBox, filesBox, keys, statusLine)

	function postCounts() {
		const raised = findings.filter((f) => state.decisions[f.id]?.status === "raise" && !state.decisions[f.id]?.postedAt)
		const own = Object.values(state.comments).filter((c) => !c.postedAt).length
		const posted = findings.filter((f) => state.decisions[f.id]?.postedAt).length + Object.values(state.comments).filter((c) => c.postedAt).length
		const openQuestions = Object.values(state.questions).filter((q) => q?.status === "open").length
		const open = findings.length - findings.filter((f) => state.decisions[f.id]?.status).length
		return { raised: raised.length, raisedBlockers: raised.filter((f) => f.severity === "blocker").length, own, open, openQuestions, posted }
	}

	// --- What will be posted: every comment in one list, editable in place ---

	const postItems = new Map() // "f:<finding id>" or "c:<comment id>" -> {li, paint}

	function postHead(head, item, source, open) {
		const lines = item.startLine && item.startLine !== item.line ? `${item.startLine}–${item.line}` : item.line
		head.replaceChildren(
			h("span", { class: "path" }, `${basename(item.path)}:${lines}`),
			h("span", { class: "chip" }, source),
			item.outdated ? h("span", { class: "chip outdated", title: item.outdated }, "Outdated, not posted") : "",
			h("button", { type: "button", class: "link-button", onclick: open }, "Show in the diff"),
		)
	}

	// A raised finding. Its text is the same draft as on the finding card, so an edit here shows there too.
	function postFindingItem(finding) {
		const head = h("div", { class: "post-head" })
		const textarea = h("textarea", { id: `post-comment-${finding.id}`, rows: 2, spellcheck: "true", "aria-label": `Comment to post on ${basename(finding.path)}` })
		const reset = h("button", { type: "button", class: "link-button" }, "Reset to draft")
		const foot = h("div", { class: "finding-foot" }, h("span", { class: "edited" }, "Edited"), reset)
		const li = h("li", {}, head, textarea)
		let checkbox = null
		let suggestion = null
		if (finding.suggestion !== undefined) {
			checkbox = h("input", { type: "checkbox", id: `post-suggest-${finding.id}` })
			suggestion = h(
				"div",
				{ class: "suggestion" },
				h("label", { for: checkbox.id }, checkbox, "Post the fix as a suggestion the author can apply"),
				h("pre", { html: highlight(finding.suggestion, languageByPath.get(finding.path) ?? "plaintext") }),
			)
			li.append(suggestion)
			checkbox.addEventListener("change", () => {
				const d = (state.decisions[finding.id] ??= {})
				if (checkbox.checked) delete d.useSuggestion
				else d.useSuggestion = false
				paintCard(finding.id)
				paintReview()
				now(`d:${finding.id}`, () => saveDecision(finding.id))
			})
		}
		li.append(foot)
		textarea.addEventListener("input", () => {
			const d = (state.decisions[finding.id] ??= {})
			if (textarea.value === finding.comment) delete d.comment
			else d.comment = textarea.value
			paintCard(finding.id)
			paintReview()
			soon(`d:${finding.id}`, () => saveDecision(finding.id))
		})
		reset.addEventListener("click", () => {
			delete (state.decisions[finding.id] ??= {}).comment
			textarea.value = finding.comment
			paintCard(finding.id)
			paintReview()
			now(`d:${finding.id}`, () => saveDecision(finding.id))
		})
		return {
			li,
			paint(item) {
				const d = state.decisions[finding.id] ?? {}
				li.classList.toggle("is-outdated", !!item.outdated)
				postHead(head, item, "Finding", () => setCurrent(finding.id, true))
				const text = d.comment ?? finding.comment
				if (!isEditing(textarea) && textarea.value !== text) textarea.value = text
				foot.hidden = d.comment === undefined
				if (checkbox) {
					checkbox.checked = d.useSuggestion !== false
					suggestion.classList.toggle("off", d.useSuggestion === false)
				}
				for (const control of [textarea, checkbox, reset]) if (control) control.disabled = !state.canWrite
			},
		}
	}

	// One of your own comments. Its text is the same as its card in the diff.
	function postOwnItem(id) {
		const head = h("div", { class: "post-head" })
		const textarea = h("textarea", { id: `post-own-${id}`, rows: 2, spellcheck: "true", "aria-label": "Your comment to post" })
		const li = h("li", {}, head, textarea)
		textarea.addEventListener("input", () => {
			const body = textarea.value.trim()
			if (!body || !state.comments[id]) return
			state.comments[id] = { ...state.comments[id], body }
			paintOwn(id)
			// Save what the field holds when the timer fires: a store update can replace state.comments before that.
			soon(`c:${id}`, () => {
				const latest = textarea.value.trim()
				if (!latest || !state.comments[id]) return
				state.comments[id] = { ...state.comments[id], body: latest }
				store?.saveComment(id, state.comments[id])
			})
		})
		return {
			li,
			paint(item) {
				li.classList.toggle("is-outdated", !!item.outdated)
				postHead(head, item, "Your comment", () => scrollToOwn(id))
				const text = state.comments[id]?.body ?? ""
				if (!isEditing(textarea) && textarea.value.trim() !== text) textarea.value = text
				textarea.disabled = !state.canWrite
			},
		}
	}

	function paintReview() {
		const { raised, raisedBlockers, own, open, openQuestions, posted } = postCounts()
		const verdict = state.review.verdict ?? "COMMENT"
		verdictInputs.forEach((input) => {
			input.checked = input.value === verdict
			input.disabled = !state.canWrite
		})
		if (!isEditing(reviewBody) && reviewBody.value !== (state.review.body ?? "")) reviewBody.value = state.review.body ?? ""
		reviewBody.disabled = !state.canWrite
		const inline = raised + own
		const already = posted ? ` ${plural(posted, "comment")} already posted, shown as threads in the diff.` : ""
		reviewCounts.textContent = (inline === 0 ? "Nothing new to post." : `Posts ${plural(inline, "inline comment")}: ${raised} from findings, ${own} of your own.`) + already
		const warnings = []
		if (openQuestions > 0) warnings.push(`${plural(openQuestions, "open question")} for ${agent.name}. Go over the review before you post it.`)
		if (open > 0) warnings.push(`${plural(open, "finding")} still to decide. Undecided findings are not posted.`)
		if (verdict === "APPROVE" && raisedBlockers > 0) warnings.push(`You approve while raising ${plural(raisedBlockers, "blocker")}.`)
		if (verdict !== "APPROVE" && inline === 0 && !(state.review.body ?? "").trim()) warnings.push(posted ? "Nothing new to post. To post a follow-up, raise a finding, add a comment or write a summary." : "Nothing to post yet: raise a finding, add a comment or write a summary.")
		reviewWarnings.replaceChildren(...warnings.map((w) => h("p", {}, w)))
		localNote.hidden = state.mode !== "local"

		const items = []
		for (const f of findings) {
			const d = state.decisions[f.id]
			if (d?.status !== "raise" || d.postedAt) continue
			items.push({ key: `f:${f.id}`, path: f.path, line: f.line, startLine: f.startLine, outdated: f.outdated, finding: f })
		}
		for (const [id, c] of Object.entries(state.comments)) {
			if (c.postedAt) continue
			items.push({ key: `c:${id}`, path: c.path, line: c.line, startLine: c.startLine, outdated: c.outdated, commentId: id })
		}
		items.sort((a, b) => (fileOrder.get(a.path) ?? 0) - (fileOrder.get(b.path) ?? 0) || (a.line ?? 0) - (b.line ?? 0))
		// Reuse each item's element, so a comment that is being edited here keeps its text and focus on a repaint.
		const wanted = new Set(items.map((item) => item.key))
		for (const key of postItems.keys()) if (!wanted.has(key)) postItems.delete(key)
		const nodes = items.map((item) => {
			let entry = postItems.get(item.key)
			if (!entry) {
				entry = item.finding ? postFindingItem(item.finding) : postOwnItem(item.commentId)
				postItems.set(item.key, entry)
			}
			entry.paint(item)
			return entry.li
		})
		// Taking a focused field out of the page blurs it, so move the items only when the list changed.
		const shown = [...postList.children]
		if (shown.length !== nodes.length || shown.some((node, i) => node !== nodes[i])) postList.replaceChildren(...nodes)
		const decided = findings.length - open
		const parts = []
		if (findings.length) parts.push(`${decided} of ${findings.length} findings decided`)
		if (openQuestions) parts.push(plural(openQuestions, "open question"))
		parts.push(inline ? `${inline} to post` : "nothing to post yet")
		const humanThreads = threads.filter((t) => !t.comments[0]?.isBot)
		if (humanThreads.length) parts.push(`${humanThreads.filter((t) => t.isResolved).length} of ${humanThreads.length} threads resolved`)
		statusStrip.replaceChildren(...parts.flatMap((part, i) => (i ? [h("span", { class: "sep" }, "·"), part] : [part])))
	}

	function paintSecond() {
		const s = feed?.second
		let parts = null
		let mode = ""
		if (reviewers) {
			const onlyBy = (id) => findings.filter((f) => f.foundBy?.length === 1 && f.foundBy[0] === id && !f.dispute).length
			const disputed = findings.filter((f) => f.dispute).length
			parts = [
				h("b", {}, `Reviewed by ${reviewers.map((id) => agentNamed(id).name).join(" and ")}`),
				`: ${[
					`${findings.filter(byAll).length} found by both`,
					...reviewers.map((id) => onlyBy(id) && `${onlyBy(id)} only by ${agentNamed(id).name}`),
					disputed && `${disputed} disputed`,
				]
					.filter(Boolean)
					.join(", ")}.`,
			]
		} else if (s?.current && !s.merged && s.state !== "stopped") {
			const name = agentNamed(s.agent).name
			if (s.state === "running") {
				mode = "busy"
				const minutes = Math.floor((Date.now() - Date.parse(s.startedAt)) / 60000)
				parts = [h("b", {}, `${name} reviews this PR too`), ` · ${minutes < 1 ? "just started" : `${minutes} min`}`, s.activity ? h("small", {}, s.activity) : ""]
			} else if (s.state === "done") {
				parts = [h("b", {}, `${name}’s review is in`), `: ${plural(s.findings ?? 0, "finding")}. ${agent.name} checks them and adds them here.`]
			} else if (s.state === "failed") {
				mode = "failed"
				parts = [h("b", {}, `${name}’s review failed`), `: ${s.error ?? "no reason given"}`]
			}
		}
		secondBox.hidden = !parts
		secondBox.className = `second-line ${mode}`.trim()
		if (parts) secondBox.replaceChildren(...parts)
	}

	function paintSide() {
		paintSummaryPills()
		const total = findings.length
		const raised = findings.filter((f) => state.decisions[f.id]?.status === "raise").length
		const dropped = findings.filter((f) => state.decisions[f.id]?.status === "drop").length
		const visible = ordered.filter((f) => {
			const status = state.decisions[f.id]?.status
			if (source && sourceOf(f) !== source) return false
			return filter === "all" || (filter === "open" ? !status : status === filter)
		})
		const pct = (n) => (total ? `${(n / total) * 100}%` : "0")
		findingsBox.replaceChildren(
			...[
			h(
				"div",
				{ class: "progress" },
				h("h2", {}, "Findings"),
				total === 0
					? h("p", { style: "margin: 0" }, data.reviewing?.findings ? "Reviewing… The findings appear here when they are ready." : "The review found nothing to raise.")
					: [
							h("div", { class: "progress-text" }, h("span", {}, `${raised + dropped} of ${total} decided`), h("span", { class: "state" }, `${raised} raise · ${dropped} drop`)),
							h("div", { class: "bar", role: "img", "aria-label": `${raised} raised, ${dropped} dropped, ${total - raised - dropped} to decide` }, h("span", { class: "raised", style: `width: ${pct(raised)}` }), h("span", { class: "dropped", style: `width: ${pct(dropped)}` })),
						],
			),
			total > 0 &&
				h(
					"div",
					{ class: "filters", role: "group", "aria-label": "Filter findings" },
					Object.entries(filterLabels).map(([key, label]) => h("button", { type: "button", "aria-pressed": String(filter === key), onclick: () => ((filter = key), paintSide()) }, label)),
				),
			total > 0 &&
				sourceGroups.length > 1 &&
				h(
					"div",
					{ class: "source-filters", role: "group", "aria-label": "Filter by who found it" },
					h("span", { class: "label" }, "Found by"),
					sourceGroups.map((g) =>
						h(
							"button",
							{ type: "button", "aria-pressed": String(source === g.key), onclick: () => ((source = source === g.key ? null : g.key), paintSide()) },
							g.label,
							h("span", { class: "n" }, String(g.count)),
						),
					),
				),
			total > 0 &&
				h(
					"ul",
					{ class: "list" },
					visible.length === 0 && h("li", { class: "state" }, "No findings in this filter."),
					visible.map((f) => {
						const status = state.decisions[f.id]?.status
						return h(
							"li",
							{ class: `sev-${f.severity}${status === "drop" ? " is-dropped" : ""}` },
							h(
								"button",
								{ type: "button", class: f.id === currentId ? "current" : "", onclick: () => setCurrent(f.id, true) },
								h("span", { class: "dot" }),
								h("span", { class: "item-title" }, f.title, h("small", {}, `${basename(f.path)}${f.line === null ? "" : `:${f.line}`}${f.outdated ? " · outdated" : ""}${reviewers && sourceOf(f) !== `only:${reviewers[0]}` ? ` · ${f.dispute ? "disputed" : byAll(f) ? "both" : foundByLabel(f)}` : ""}`)),
								h(
									"span",
									{ class: `state ${status ?? ""}` },
									state.decisions[f.id]?.postedAt
										? threadState(threadFor(state.decisions[f.id].comment ?? f.comment)) ?? "Posted"
										: status === "raise" ? "Raise" : status === "drop" ? "Drop" : "·",
								),
							),
						)
					}),
				),
			].filter(Boolean),
		)
		const questions = Object.entries(state.questions)
			.filter(([, q]) => q?.target)
			.sort(([, a], [, b]) => (a.status === b.status ? (a.createdAt ?? "").localeCompare(b.createdAt ?? "") : a.status === "open" ? -1 : 1))
		const openCount = questions.filter(([, q]) => q.status === "open").length
		questionsBox.hidden = questions.length === 0
		questionsBox.replaceChildren(
			h("h2", {}, `Questions for ${agent.name} (${openCount} open)`),
			h(
				"ul",
				{ class: "list" },
				questions.map(([id, q]) =>
					h(
						"li",
						{},
						h(
							"button",
							{ type: "button", onclick: () => scrollToQuestion(id) },
							h("span", { class: `dot ${q.status === "open" ? "q-open-dot" : "q-done-dot"}` }),
							h("span", { class: "item-title" }, q.question.split("\n")[0].slice(0, 80), h("small", {}, targetLabel(q.target))),
							h("span", { class: `state ${q.status === "open" ? "" : "raise"}` }, q.status === "answered" ? "Answered" : "Open"),
						),
					),
				),
			),
		)
		const own = Object.entries(state.comments).sort(([, a], [, b]) => (fileOrder.get(a.path) ?? 0) - (fileOrder.get(b.path) ?? 0) || a.line - b.line)
		ownBox.replaceChildren(
			h("h2", {}, `Your comments (${own.length})`),
			own.length === 0
				? h("p", { class: "state", style: "margin: 0" }, "Click a line number in the diff to add one.")
				: h(
						"ul",
						{ class: "list" },
						own.map(([id, c]) => {
							const onDiff = rows.has(anchorKey(c.path, c.side, c.line))
							return h(
								"li",
								{},
								h(
									"button",
									{ type: "button", onclick: () => (c.postedAt ? scrollToFile(c.path) : scrollToOwn(id)) },
									h("span", { class: "dot own-dot" }),
									h("span", { class: "item-title" }, c.body.split("\n")[0].slice(0, 80), h("small", {}, `${basename(c.path)}:${c.line}${c.postedAt ? "" : onDiff ? "" : " · not on the current diff"}`)),
									h("span", { class: "state" }, c.postedAt ? threadState(threadFor(c.body)) ?? "Posted" : ""),
								),
							)
						}),
					),
		)
		paintReview()
	}

	function paintStatus() {
		let text
		if (state.saveError) text = state.saveError
		else if (state.mode === "loading") text = "Loading your review…"
		else if (state.mode === "local") text = "Saved in this browser only."
		else if (state.slow && state.mode === "server") text = "Can’t reach the review server on this computer. What you change now is saved when it is back."
		else if (state.slow) text = "Can’t reach the saved review yet. What you see may be out of date."
		else if (state.saving > 0) text = "Saving…"
		else if (state.mode === "server") text = "Saved on this computer."
		else text = state.canWrite ? "Saved with the page." : "View only."
		statusLine.textContent = text
		statusLine.classList.toggle("error", !!state.saveError)
	}

	// A posted comment lives on as a GitHub thread, so jump to its file.
	function scrollToFile(path) {
		showView("changes")
		const section = document.getElementById(`file-${fileOrder.get(path)}`)
		section?.classList.remove("collapsed")
		section?.scrollIntoView({ block: "start" })
	}

	function scrollToOwn(id) {
		showView("changes")
		const entry = ownCards.get(id)
		if (!entry?.card.isConnected) return
		entry.card.closest(".file")?.classList.remove("collapsed")
		entry.card.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" })
		entry.card.focus({ preventScroll: true })
	}

	function setCurrent(id, scroll) {
		if (currentId !== id) {
			if (currentId) cards.get(currentId)?.card.classList.remove("current")
			currentId = id
			cards.get(id)?.card.classList.add("current")
			paintSide()
		}
		if (!scroll) return
		showView("changes")
		const entry = cards.get(id)
		if (!entry) return
		entry.card.closest(".file")?.classList.remove("collapsed")
		entry.card.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" })
		entry.card.focus({ preventScroll: true })
		const finding = findingById.get(id)
		if (finding.line === null) return
		for (let line = finding.startLine ?? finding.line; line <= finding.line; line++) {
			const row = rows.get(anchorKey(finding.path, finding.side, line))
			if (!row) continue
			row.classList.remove("flash")
			void row.offsetWidth
			row.classList.add("flash")
		}
	}

	document.addEventListener("keydown", (event) => {
		if (event.metaKey || event.ctrlKey || event.altKey) return
		if (event.target.closest?.("textarea, input, select, [contenteditable]")) return
		const key = event.key.toLowerCase()
		if (key === "j" || key === "k") {
			if (ordered.length === 0) return
			const index = ordered.findIndex((f) => f.id === currentId)
			const next = key === "j" ? (index + 1) % ordered.length : (index - 1 + ordered.length) % ordered.length
			setCurrent(ordered[index === -1 ? 0 : next].id, true)
			event.preventDefault()
		} else if ((key === "r" || key === "d") && currentId) {
			decide(currentId, key === "r" ? "raise" : "drop")
			event.preventDefault()
		} else if (key === "escape") {
			closeComposer()
		}
	})

	paintSide()
	paintStatus()

	// --- Connect the store ---

	store = await openStore()
	try {
		commentsApi = window.claude?.use ? await window.claude.use("comments") : null
	} catch {}
	state.mode = store.mode
	state.canWrite = await store.canWrite()
	store.subscribe({
		decisions(map) {
			// Keep what the viewer is typing: a pending local edit wins over the echo.
			for (const id of Object.keys(state.decisions)) if (timers.has(`d:${id}`) && map[id]) map[id].comment = state.decisions[id].comment
			state.decisions = map
			for (const id of cards.keys()) paintCard(id)
			paintSide()
		},
		comments(map) {
			applyComments(map)
		},
		questions(map) {
			state.questions = map
			applyQuestions()
		},
		review(value) {
			const body = timers.has("review") ? state.review.body : undefined
			state.review = { verdict: "COMMENT", body: "", ...(value ?? {}) }
			if (body !== undefined) state.review.body = body
			paintReview()
		},
		live() {
			state.slow = false
			paintStatus()
		},
		slow() {
			state.slow = true
			paintStatus()
		},
		error(error) {
			state.saveError = error?.code === "revoked" ? "This page can no longer save." : `The saved review could not be loaded (${error?.message ?? error?.code}).`
			state.canWrite = false
			for (const id of cards.keys()) paintCard(id)
			paintSide()
			paintStatus()
		},
	})
	for (const id of cards.keys()) paintCard(id)
	paintSide()
	paintSecond()
	paintStatus()
	paintStepButtons()
	if (feed) {
		feed.on.second = paintSecond
		// The minutes count on while the other agent's review runs.
		setInterval(() => feed.second?.state === "running" && paintSecond(), 30000)
		feed.on.answer = ({ id }) => paintQuestion(id)
		feed.on.answerer = applyQuestions
		feed.on.session = paintStepButtons
		feed.on.picked = ({ type }) => {
			for (const step of stepButtons) if (step.type === type) ((step.sent = "picked"), step.note.classList.remove("error"))
			paintStepButtons()
		}
	}

	// --- Local server: new data on disk (a new gather, or findings the check accepted) reloads the page ---

	if (feed) {
		const scrollKey = `pr-overview-scroll:${pr.repo}#${pr.number}`
		try {
			const y = sessionStorage.getItem(scrollKey)
			if (y !== null) {
				sessionStorage.removeItem(scrollKey)
				scrollTo(0, Number(y))
			}
		} catch {}
		const reload = () => {
			try {
				sessionStorage.setItem(scrollKey, String(scrollY))
			} catch {}
			location.reload()
		}
		// Wait while the reviewer types or a change is still being saved.
		const busy = () => timers.size > 0 || state.saving > 0 || composer !== null || !!document.activeElement?.closest?.("textarea, input[type=text]")
		let reloadNote = null
		let waiting = false
		const reloadWhenIdle = () => {
			if (!feed.version || feed.version === data.version || waiting) return
			if (!busy()) return reload()
			if (!reloadNote) {
				reloadNote = h("div", { class: "update-note", role: "status" }, h("b", {}, "The review has new data."), " It shows when you stop typing. ", h("button", { type: "button", class: "link-button", onclick: reload }, "Show it now"))
				main.prepend(reloadNote)
			}
			waiting = true
			setTimeout(() => ((waiting = false), reloadWhenIdle()), 2000)
		}
		feed.on.data = reloadWhenIdle
		reloadWhenIdle()
	}
})()
