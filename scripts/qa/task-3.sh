#!/usr/bin/env bash
# Task 3 QA: identity scanner + release-policy validation.
# Scenarios: happy paths, missing approvals, repo URL mutation, cumulative
# gates (rc/final without legal, with positive controls) and a brand leak.
#
# Negative scenarios never modify tracked files or the Git index: mutated
# policies are written to a mktemp directory and passed to the validator as a
# candidate path, and the brand-leak probe is staged in a throwaway Git
# repository. As defense in depth, the EXIT trap restores
# governance/release-policy.yaml from a mktemp backup if it changed anyway and
# always removes the scratch directory.
#
# Usage: scripts/qa/task-3.sh [--report PATH]
#        (default report: .omo/evidence/task-3-manifest.json)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

REPORT=".omo/evidence/task-3-manifest.json"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --report)
      [[ $# -ge 2 ]] || { echo "--report needs a value" >&2; exit 2; }
      REPORT="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

POLICY="governance/release-policy.yaml"
PY=(uv run --frozen --project "$ROOT" python)
SCRATCH="$(mktemp -d)"
cp "$POLICY" "$SCRATCH/policy.backup"
STATUS_BEFORE="$(git status --porcelain)"

restore() {
  if ! cmp -s "$POLICY" "$SCRATCH/policy.backup"; then
    cp "$SCRATCH/policy.backup" "$POLICY"
    echo "restored $POLICY from backup" >&2
  fi
  rm -rf "$SCRATCH"
}
trap restore EXIT

NAMES=()
RESULTS=()
record() { NAMES+=("$1"); RESULTS+=("$2"); echo "[$2] $1"; }

# expect_pass/expect_fail <name> <command...>: commands run as `if`
# conditions so `set -e` cannot skip recording a result.
expect_pass() {
  local name="$1"
  shift
  if "$@"; then record "$name" PASS; else record "$name" FAIL; fi
}
# expect_fail <name> <pattern> <command...>: the command must fail AND its
# output must contain <pattern>, so a negative cannot pass for the wrong reason.
expect_fail() {
  local name="$1" pattern="$2" output
  shift 2
  if output="$("$@" 2>&1)"; then
    record "$name" FAIL
  elif grep -qF -- "$pattern" <<<"$output"; then
    record "$name" PASS
  else
    printf '%s\n' "$output" >&2
    record "$name" FAIL
  fi
}

validate_policy() { "${PY[@]}" scripts/validate_release_policy.py "$1"; }
check_identity_in() { (cd "$1" && "${PY[@]}" "$ROOT/scripts/check_identity.py"); }

# mutate_policy <mode>: write a mutated candidate policy and print its path.
mutate_policy() {
  local target="$SCRATCH/policy-$1.yaml"
  "${PY[@]}" - "$POLICY" "$target" "$1" <<'PY'
import pathlib
import sys

import yaml

source, target, mode = sys.argv[1:4]
doc = yaml.safe_load(pathlib.Path(source).read_text(encoding="utf-8"))
approvals = doc.get("approvals") or []
without_legal = [a for a in approvals if a.get("gate") != "legal"]


def gate(name):
    return {"gate": name, "approver": "qa", "date": "2026-12-01", "review_reference": f"qa://{name}"}


if mode == "no-approvals":
    doc["approvals"] = []
elif mode == "foreign-repo-url":
    doc["identity"]["repo_url"] = "https://github.com/other-org/pibras.git"
elif mode == "rc-with-legal":
    doc["phase"], doc["approvals"] = "rc", approvals + [gate("rc")]
elif mode == "rc-without-legal":
    doc["phase"], doc["approvals"] = "rc", without_legal + [gate("rc")]
elif mode == "final-without-legal":
    doc["phase"], doc["approvals"] = "final", without_legal + [gate("rc"), gate("final")]
else:
    sys.exit(f"unknown mutation {mode!r}")
pathlib.Path(target).write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
PY
  printf '%s\n' "$target"
}

# brand_probe_repo <with-leak|clean>: throwaway repo holding a copy of the
# policy (for exempt paths) and, optionally, a staged branded-token file.
brand_probe_repo() {
  local repo="$SCRATCH/brand-probe-$1"
  git init -q "$repo"
  mkdir -p "$repo/governance"
  cp "$POLICY" "$repo/governance/release-policy.yaml"
  git -C "$repo" add governance/release-policy.yaml
  if [[ "$1" == "with-leak" ]]; then
    printf '%s%s leak test\n' MB RAS > "$repo/qa_leak_probe.md"
    git -C "$repo" add qa_leak_probe.md
  fi
  printf '%s\n' "$repo"
}

working_tree_unchanged() { [[ "$(git status --porcelain)" == "$STATUS_BEFORE" ]]; }
policy_untouched() { cmp -s "$POLICY" "$SCRATCH/policy.backup"; }

# Fixtures are built by plain assignments so that a setup failure aborts the
# script (set -e) instead of turning into a vacuous "expected failure".
NO_APPROVALS="$(mutate_policy no-approvals)"
FOREIGN_URL="$(mutate_policy foreign-repo-url)"
RC_WITH_LEGAL="$(mutate_policy rc-with-legal)"
RC_WITHOUT_LEGAL="$(mutate_policy rc-without-legal)"
FINAL_WITHOUT_LEGAL="$(mutate_policy final-without-legal)"
CLEAN_REPO="$(brand_probe_repo clean)"
LEAK_REPO="$(brand_probe_repo with-leak)"
MISSING_GATE="does not contain items matching the given schema"

# 1-2. Happy paths on the real repository
expect_pass identity-scan-clean "${PY[@]}" scripts/check_identity.py
expect_pass policy-valid validate_policy "$POLICY"

# 3-4. Negative policies (candidate files only)
expect_fail missing-approval-rejected "$MISSING_GATE" validate_policy "$NO_APPROVALS"
expect_fail url-mutation-rejected "identity/repo_url" validate_policy "$FOREIGN_URL"

# 5-7. Cumulative gates: the positive control isolates the missing legal gate
expect_pass rc-with-legal-accepted validate_policy "$RC_WITH_LEGAL"
expect_fail rc-without-legal-rejected "$MISSING_GATE" validate_policy "$RC_WITHOUT_LEGAL"
expect_fail final-without-legal-rejected "$MISSING_GATE" validate_policy "$FINAL_WITHOUT_LEGAL"

# 8-9. Brand leak in a throwaway repository, with a clean control
expect_pass brand-probe-control-clean check_identity_in "$CLEAN_REPO"
expect_fail brand-leak-rejected "branded token" check_identity_in "$LEAK_REPO"

# 10-11. Nothing tracked or staged in this repository changed
expect_pass tracked-policy-untouched policy_untouched
expect_pass working-tree-unchanged working_tree_unchanged

PAIRS=()
for i in "${!NAMES[@]}"; do PAIRS+=("${NAMES[$i]}=${RESULTS[$i]}"); done
mkdir -p "$(dirname "$REPORT")"
"${PY[@]}" - "$REPORT" "${PAIRS[@]}" <<'PY'
import datetime
import json
import pathlib
import sys

report, *pairs = sys.argv[1:]
checks = [dict(zip(("name", "status"), pair.split("=", 1))) for pair in pairs]
failures = sum(check["status"] == "FAIL" for check in checks)
document = {
    "task": "task-3",
    "status": "failed" if failures else "completed",
    "checks": checks,
    "failures": failures,
    "recorded_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
pathlib.Path(report).write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
print(json.dumps(document, indent=2))
PY

for result in "${RESULTS[@]}"; do
  [[ "$result" == "PASS" ]] || exit 1
done
