#!/usr/bin/env python3
"""Write a QA evidence manifest.

Usage: manifest.py <report-path> <status> <todo-id> <artifact>...

<status> must be one of: completed, failed, blocked, in_progress.
The manifest records the commit and whether the working tree was dirty when
the evidence was produced, so a "completed" manifest from an uncommitted tree
is distinguishable from one that matches the recorded commit exactly.
"""
import datetime
import hashlib
import json
import os
import subprocess
import sys

VALID_STATUSES = ("completed", "failed", "blocked", "in_progress")
USAGE = "usage: manifest.py <report-path> <status> <todo-id> <artifact>..."


def sha256_file(path: str) -> str:
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def git(*args: str) -> str:
    result = subprocess.run(["git", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"manifest: git {' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout


def parse_args(argv: list[str]) -> tuple[str, str, int, list[str]]:
    if len(argv) < 4:
        raise SystemExit(USAGE)
    report, status, todo_raw, *paths = argv[1:]
    if status not in VALID_STATUSES:
        raise SystemExit(f"manifest: invalid status {status!r}; expected one of {', '.join(VALID_STATUSES)}")
    try:
        todo_id = int(todo_raw)
    except ValueError:
        raise SystemExit(f"manifest: todo-id must be an integer, got {todo_raw!r}") from None
    missing = [path for path in paths if not os.path.isfile(path)]
    if missing:
        raise SystemExit(f"manifest: artifacts not found: {', '.join(missing)}")
    return report, status, todo_id, paths


def main(argv: list[str]) -> int:
    report, status, todo_id, paths = parse_args(argv)
    manifest = {
        "todo_id": todo_id,
        "status": status,
        "recorded_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "commit": git("rev-parse", "HEAD").strip(),
        "working_tree_dirty": git("status", "--porcelain").strip() != "",
        "artifacts": [{"path": path, "sha256": sha256_file(path), "bundle": True} for path in paths],
    }
    os.makedirs(os.path.dirname(report) or ".", exist_ok=True)
    with open(report, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)
        handle.write("\n")
    print(f"manifest written: {report} (status={status}, working_tree_dirty={manifest['working_tree_dirty']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
