#!/usr/bin/env bash
# usage: pr.sh <branch> <title> <body-file>   (run from repo; branch must be committed)
set -euo pipefail
REPO=cleb0x/cs2-bot
BR="$1"; TITLE="$2"; BODYFILE="$3"
cd /home/user/cs2-bot
for i in 1 2 3 4; do git -c push.negotiate=true push -u origin "$BR" 2>&1 | tail -2 && break || sleep $((2**i)); done
BODY="$(cat "$BODYFILE")"$'\n\n'"🤖 Generated with [Claude Code](https://claude.com/claude-code)"$'\n\n'"https://claude.ai/code/session_01QEYZWSRaQXFSaUxzBLV3kt"
NUM=$(gh api repos/$REPO/pulls -f title="$TITLE" -f head="$BR" -f base=main -f body="$BODY" --jq .number)
echo "PR #$NUM opened"
sleep 3
gh api -X PUT repos/$REPO/pulls/$NUM/merge -f merge_method=merge -f commit_title="Merge PR #$NUM: $TITLE" --jq '.merged,.message'
git checkout -q main && git pull -q --ff-only origin main && git log --oneline -3
