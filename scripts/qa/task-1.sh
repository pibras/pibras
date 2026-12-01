#!/usr/bin/env bash
# QA for Todo 1: Bootstrap Git without committing local agent state.
# Usage: scripts/qa/task-1.sh --report .omo/evidence/task-1-manifest.json
#
# Git expectations are parameterized so the script also runs in PR clones and
# worktrees. Set a variable to an empty string to skip (reported as SKIP):
#   PIBRAS_QA_MAIN_BRANCH     default: main
#   PIBRAS_QA_BASELINE_TAG    default: pibras-baseline
#   PIBRAS_QA_RELEASE_BRANCH  default: release/pibras-v1
set -euo pipefail

REPORT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --report)
      [[ $# -ge 2 ]] || { echo "--report needs a value" >&2; exit 2; }
      REPORT="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$REPORT" ]] || { echo "--report is required" >&2; exit 2; }

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

MAIN_BRANCH="${PIBRAS_QA_MAIN_BRANCH-main}"
BASELINE_TAG="${PIBRAS_QA_BASELINE_TAG-pibras-baseline}"
RELEASE_BRANCH="${PIBRAS_QA_RELEASE_BRANCH-release/pibras-v1}"
PLAN_TRACKED="docs/plans/pibras-10-of-10-public-standard.md"
LOCK="governance/plan-lock.json"
FAILURES=()

TMP="$(mktemp -d)"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

# check <name> <command...>: the command runs as an `if` condition, so
# `set -e` can never abort the script before the FAIL is recorded.
check() {
  local name="$1"
  shift
  if "$@"; then
    echo "PASS  $name"
  else
    echo "FAIL  $name"
    FAILURES+=("$name")
  fi
}

skip() { echo "SKIP  $1 ($2)"; }

# Portable SHA-256: GNU coreutils, BSD/macOS shasum, or Python as fallback.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$1"
  fi
}

in_git_repo() { git rev-parse --is-inside-work-tree >/dev/null 2>&1; }
on_branch() { [[ "$(git branch --show-current)" == "$1" ]]; }
ref_exists() { git rev-parse -q --verify "$1" >/dev/null; }
status_clean() { [[ -z "$(git status --porcelain)" ]]; }
hash_matches() { [[ -f "$1" && "$(sha256_of "$1")" == "$2" ]]; }
release_path_trackable() { ! git check-ignore -q dist/release/probe.txt; }

forbidden_paths_untracked() {
  local path rc=0
  for path in .omo .codegraph .ruff_cache .artifacts .env; do
    if git ls-files --error-unmatch "$path" >/dev/null 2>&1; then
      echo "  tracked forbidden path: $path"
      rc=1
    fi
  done
  return "$rc"
}

clone_sentinel_clean() {
  local sentinel="$TMP/sentinel" path rc=0
  git clone -q "$ROOT" "$sentinel" || return 1
  hash_matches "$sentinel/$PLAN_TRACKED" "$LOCK_SHA" || rc=1
  for path in .omo .codegraph .ruff_cache .artifacts; do
    if [[ -e "$sentinel/$path" ]]; then
      echo "  leaked into clone: $path"
      rc=1
    fi
  done
  return "$rc"
}

sentinel_removed() { rm -rf "$TMP/sentinel" && [[ ! -e "$TMP/sentinel" ]]; }

LOCK_SHA="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["sha256"])' "$LOCK")" || {
  echo "cannot read sha256 from $LOCK" >&2
  exit 1
}

# 1. Git truth: repo, main branch, baseline tag, release branch
check "git-repo" in_git_repo
if [[ -n "$MAIN_BRANCH" ]]; then check "branch-$MAIN_BRANCH" on_branch "$MAIN_BRANCH"; else skip "branch-main" "PIBRAS_QA_MAIN_BRANCH empty"; fi
if [[ -n "$BASELINE_TAG" ]]; then check "baseline-tag" ref_exists "refs/tags/$BASELINE_TAG"; else skip "baseline-tag" "PIBRAS_QA_BASELINE_TAG empty"; fi
if [[ -n "$RELEASE_BRANCH" ]]; then check "release-branch" ref_exists "refs/heads/$RELEASE_BRANCH"; else skip "release-branch" "PIBRAS_QA_RELEASE_BRANCH empty"; fi

# 2. Status clean
check "status-clean" status_clean

# 3. Immutable plan identical to lock
check "plan-hash-matches-lock" hash_matches "$PLAN_TRACKED" "$LOCK_SHA"

# 4. Forbidden paths untracked
check "forbidden-paths-untracked" forbidden_paths_untracked

# 5. Release path trackable (dist/release not ignored)
check "release-path-trackable" release_path_trackable

# 6. Clone + sentinel + cleanup: a fresh clone must not contain local state,
#    and must contain the plan with the locked hash.
check "clone-sentinel-clean" clone_sentinel_clean
check "sentinel-cleanup" sentinel_removed

# Manifest (standalone script: no heredoc/stdin dependency)
STATUS=completed
if [[ ${#FAILURES[@]} -gt 0 ]]; then STATUS=failed; fi
python3 scripts/qa/manifest.py "$REPORT" "$STATUS" 1 \
  .gitignore \
  docs/plans/pibras-10-of-10-public-standard.md \
  governance/plan-lock.json \
  docs/REPOSITORY.md \
  scripts/qa/task-1.sh

[[ "$STATUS" == "completed" ]] || exit 1
