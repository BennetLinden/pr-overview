#!/usr/bin/env bash
# Watches a PR until something changes since the last gather, then prints what changed and exits.
# server.mjs wait runs it, and its exit wakes the agent session, which gathers again and updates the page.
# Usage (from anywhere): watch.sh <dir> [seconds between checks, default 120] [seconds before the first check, default 0]
#   <dir> is a gather folder: it compares GitHub with <dir>/snapshot.json, which gather.sh writes.
#   Each check that reaches GitHub touches <dir>/github-checked, so the next wait knows when to check again.
# Exit 0 with a report when something changed (the last line is "merged", "closed" or "changed").
# Exit 1 when GitHub could not be reached five times in a row.
set -uo pipefail

dir=${1:?Usage: watch.sh <dir> [seconds]}
interval=${2:-120}
first=${3:-0}
here=$(cd "$(dirname "$0")" && pwd)
base="$dir/snapshot.json"
[[ -f "$base" ]] || { echo "No $base. Run gather.sh first." >&2; exit 2; }
repo=$(jq -r '.url | capture("github\\.com/(?<o>[^/]+)/(?<r>[^/]+)/pull") | "\(.o)/\(.r)"' "$dir/pr.json")
number=$(jq -r .number "$dir/pr.json")
failures=0
(( first > 0 )) && sleep "$first"

while true; do
	if live=$(bash "$here/snapshot.sh" "$repo" "$number" 2>/dev/null); then
		failures=0
		touch "$dir/github-checked"
		report=$(jq -rn --argjson old "$(cat "$base")" --argjson new "$live" '
			def ids(list): [list[].id];
			def added(key): [$new[key][] | select(.id as $id | ($old[key] | map(.id) | index($id)) | not)];
			def changed(key): [$new[key][] as $n | $old[key][] | select(.id == $n.id and . != $n) | $n];
			[
				(if $new.head != $old.head then "New commits: \($old.head[0:7]) → \($new.head[0:7])" else empty end),
				(added("threads") | length | select(. > 0) | "\(.) new review thread(s) on the code"),
				([changed("threads")[] | select(.replies > 0)] | length | select(. > 0) | "\(.) review thread(s) with new replies or a changed resolved state"),
				(added("comments") | select(length > 0) | "\(length) new conversation comment(s) by \(map(.author) | unique | join(", "))"),
				# A bot editing its own comment (CodeRabbit updates its summary) is not worth a wake-up.
				([changed("comments")[] | select(.isBot | not)] | length | select(. > 0) | "\(.) edited conversation comment(s)"),
				(added("reviews") | select(length > 0) | "\(length) new review(s) by \(map("\(.author) (\(.state | ascii_downcase | gsub("_"; " ")))") | join(", "))"),
				(if $new.state != $old.state then "The PR is now \($new.state | ascii_downcase)" else empty end)
			] | .[]')
		if [[ -n "$report" ]]; then
			echo "$repo#$number changed:"
			echo "$report"
			state=$(jq -r .state <<< "$live")
			case "$state" in
				MERGED) echo "merged" ;;
				CLOSED) echo "closed" ;;
				*) echo "changed" ;;
			esac
			exit 0
		fi
	else
		failures=$((failures + 1))
		if (( failures >= 5 )); then
			echo "Could not reach GitHub for $repo#$number five times in a row. Stopped watching." >&2
			exit 1
		fi
	fi
	sleep "$interval"
done
