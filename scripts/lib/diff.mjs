// Parses the output of `gh pr diff` into files and hunks. Shared by check.mjs and build.mjs,
// so the check and the page agree on which lines exist.

/**
 * @returns {Map<string, {path, oldPath, status, additions, deletions, hunks: Array<{header, lines: Array<[type, oldNo, newNo, text]>, old: Set<number>, new: Set<number>}>}>}
 * type is " " (unchanged), "+" (added) or "-" (removed). oldNo/newNo are null on the side where the line does not exist.
 */
export function parseDiff(text) {
	const files = new Map()
	let file = null
	let hunk = null
	let oldLine = 0
	let newLine = 0
	for (const line of text.split("\n")) {
		if (line.startsWith("diff --git ")) {
			const match = line.match(/^diff --git a\/(.+) b\/(.+)$/)
			file = { path: match[2], oldPath: match[1], status: "modified", additions: 0, deletions: 0, hunks: [] }
			files.set(file.path, file)
			hunk = null
			continue
		}
		if (!file) continue
		if (!hunk) {
			if (line.startsWith("new file mode")) file.status = "added"
			else if (line.startsWith("deleted file mode")) file.status = "deleted"
			else if (line.startsWith("rename from ")) {
				file.oldPath = line.slice(12)
				file.status = "renamed"
			} else if (line.startsWith("Binary files")) file.status = "binary"
		}
		const header = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/)
		if (header) {
			oldLine = Number(header[1])
			newLine = Number(header[3])
			hunk = { header: header[5].trim(), lines: [], old: new Set(), new: new Set() }
			file.hunks.push(hunk)
			continue
		}
		if (!hunk) continue
		if (line.startsWith("+")) {
			hunk.lines.push(["+", null, newLine, line.slice(1)])
			hunk.new.add(newLine++)
			file.additions++
		} else if (line.startsWith("-")) {
			hunk.lines.push(["-", oldLine, null, line.slice(1)])
			hunk.old.add(oldLine++)
			file.deletions++
		} else if (line.startsWith(" ")) {
			hunk.lines.push([" ", oldLine, newLine, line.slice(1)])
			hunk.old.add(oldLine++)
			hunk.new.add(newLine++)
		}
		// "\ No newline at end of file" and the empty last line change nothing.
	}
	return files
}

export function hunkOf(file, side, line) {
	return file.hunks.find((hunk) => hunk[side].has(line))
}

export function describeHunks(file, side) {
	return file.hunks
		.filter((hunk) => hunk[side].size > 0)
		.map((hunk) => {
			const lines = [...hunk[side]]
			return `${Math.min(...lines)}–${Math.max(...lines)}`
		})
		.join(", ")
}
