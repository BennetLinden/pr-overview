#!/usr/bin/env bash
# Prints a JSON fingerprint of a PR's state on GitHub: its head commit, open or closed, review threads,
# conversation comments and reviews. watch.sh compares two of them to see what changed.
# Usage: snapshot.sh <owner/repo> <number>
set -euo pipefail

repo=${1:?Usage: snapshot.sh <owner/repo> <number>}
number=${2:?Usage: snapshot.sh <owner/repo> <number>}

gh api graphql -F owner="${repo%/*}" -F name="${repo#*/}" -F number="$number" -f query='
query($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		pullRequest(number: $number) {
			state
			headRefOid
			reviewThreads(first: 100) { nodes { id isResolved comments { totalCount } } }
			comments(last: 100) { nodes { id updatedAt author { login __typename } } }
			reviews(last: 100) { nodes { id state updatedAt author { login __typename } } }
		}
	}
}' --jq '.data.repository.pullRequest | {
	state,
	head: .headRefOid,
	threads: ([.reviewThreads.nodes[] | {id, replies: .comments.totalCount, resolved: .isResolved}] | sort_by(.id)),
	comments: ([.comments.nodes[] | {id, updatedAt, author: (.author.login // "ghost"), isBot: (.author.__typename == "Bot")}] | sort_by(.id)),
	reviews: ([.reviews.nodes[] | {id, state, updatedAt, author: (.author.login // "ghost"), isBot: (.author.__typename == "Bot")}] | sort_by(.id))
}'
