#!/usr/bin/env bash
# Collects everything the overview needs about a PR into one folder, without changing the working copy.
# Usage (from a checkout of the PR's repo): gather.sh <out-dir> <PR>
#   <PR> is a number (123 or #123) for a PR of this checkout's repo, or a PR URL
#   (https://github.com/<owner>/<repo>/pull/123, also with /files, /commits or a #fragment after it).
#
# Writes:
#   pr.json          metadata, including headRefOid and the changed files
#   description.md   the PR description
#   full.diff        the PR diff as GitHub shows it (head against the merge base)
#   threads.json     the existing review threads on the diff
#   merge-base.txt   the merge base of head and base
#   checkout.txt     this checkout's folder, where the review server copies the head from (read-only)
set -euo pipefail

usage="Usage: gather.sh <out-dir> <PR number or URL>"
out=${1:?$usage}
pr=${2:?$usage}

# The repo of this checkout. The PR must belong to it, because the review reads files from it.
here=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
if [[ "$pr" =~ github\.com/([^/]+)/([^/]+)/pull/([0-9]+) ]]; then
	repo="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
	number="${BASH_REMATCH[3]}"
elif [[ "$pr" =~ ^#?([0-9]+)$ ]]; then
	repo="$here"
	number="${BASH_REMATCH[1]}"
else
	echo "Not a PR number or a GitHub PR URL: $pr" >&2
	exit 2
fi
if [[ "$(tr '[:upper:]' '[:lower:]' <<< "$repo")" != "$(tr '[:upper:]' '[:lower:]' <<< "$here")" ]]; then
	echo "$pr is a PR of $repo, but this checkout is $here. Run from a checkout of $repo." >&2
	exit 2
fi
mkdir -p "$out"

# The review server reads these files while they change, so each one is written to a .tmp file and renamed.
# A rename is atomic: the server sees the old file or the new one, never a half-written one. A command that
# fails stops the script before the rename and keeps the old file.
trap 'rm -f "$out"/*.tmp' EXIT
save() {
	local file="$out/$1"
	shift
	"$@" > "$file.tmp"
	mv -f "$file.tmp" "$file"
}

save checkout.txt git rev-parse --show-toplevel

save pr.json gh pr view "$number" --repo "$repo" --json number,title,body,url,state,isDraft,author,baseRefName,headRefName,headRefOid,additions,deletions,changedFiles,files
head=$(jq -r .headRefOid "$out/pr.json")
base=$(jq -r .baseRefName "$out/pr.json")
save description.md jq -r '.body // ""' "$out/pr.json"

save full.diff gh pr diff "$number" --repo "$repo"

# Fetch the head and the base without creating or switching branches, so files can be read with `git show <sha>:<path>`.
git fetch --quiet origin "pull/$number/head" "$base"
git cat-file -e "$head^{commit}" 2>/dev/null || {
	echo "Head commit $head is not available after fetching pull/$number/head. Was the PR force-pushed? Run again." >&2
	exit 1
}
save merge-base.txt git merge-base "$head" "origin/$base"

# Existing review threads, so the review does not repeat what someone already said.
owner_repo=$(jq -r '.url | capture("github\\.com/(?<o>[^/]+)/(?<r>[^/]+)/pull") | "\(.o)/\(.r)"' "$out/pr.json")
save threads.json gh api graphql -F owner="${owner_repo%/*}" -F name="${owner_repo#*/}" -F number="$number" -f query='
query($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		pullRequest(number: $number) {
			reviewThreads(first: 100) {
				totalCount
				nodes {
					id path line startLine diffSide isResolved isOutdated
					comments(first: 50) { nodes { author { __typename login } body url createdAt } }
				}
			}
		}
	}
}' --jq '.data.repository.pullRequest.reviewThreads
	| if .totalCount > (.nodes | length) then error("more than 100 review threads: add pagination to gather.sh") end
	| .nodes | map({
		id, path, line, startLine,
		side: (if .diffSide == "LEFT" then "old" else "new" end),
		isResolved, isOutdated,
		comments: (.comments.nodes | map({
			author: (if .author == null then "ghost" else .author.login end),
			isBot: (.author.__typename == "Bot"),
			body, url, createdAt
		}))
	})'

# The PR conversation: comments that are not on a line of code, and the bodies of submitted reviews.
{
	gh api --paginate "repos/$repo/issues/$number/comments" \
		--jq '.[] | {kind: "comment", author: (.user.login // "ghost"), isBot: (.user.type == "Bot"), body, url: .html_url, createdAt: .created_at}'
	gh api --paginate "repos/$repo/pulls/$number/reviews" \
		--jq '.[] | select((.body // "") != "") | {kind: "review", state, author: (.user.login // "ghost"), isBot: (.user.type == "Bot"), body, url: .html_url, createdAt: .submitted_at}'
} | jq -s 'sort_by(.createdAt)' > "$out/conversation.json.tmp"
mv -f "$out/conversation.json.tmp" "$out/conversation.json"

# What GitHub looked like at this gather, so watch.sh can tell what changed since.
save snapshot.json bash "$(dirname "$0")/snapshot.sh" "$repo" "$number"

jq -r --arg mb "$(cat "$out/merge-base.txt")" --argjson threads "$(jq 'map(select(.isResolved | not)) | length' "$out/threads.json")" '
	"#\(.number) \(.title)",
	"Author: \(.author.login)\(if .isDraft then " (draft)" else "" end)",
	"Files: \(.changedFiles), +\(.additions) −\(.deletions)",
	"Head: \(.headRefOid)",
	"Merge base: \($mb)",
	"Open review threads: \($threads)",
	"Read a file at head with: git show \"\(.headRefOid):<path>\""
' "$out/pr.json"
