#!/usr/bin/env python3
"""check_identity.py — fail if branded uppercase tokens appear outside exempt paths.

Usage:
    uv run --frozen python scripts/check_identity.py

Every git-tracked file is scanned. The file list comes from ``git ls-files -z``
(NUL-separated), so names with spaces or newlines are checked, never skipped.
Exempt paths come from ``identity.brand_exempt_paths`` in
governance/release-policy.yaml (parsed with ``yaml.safe_load``); an exempt file
must still carry the historical banner. Paths are resolved against the
repository root, independent of the current working directory.
"""
from __future__ import annotations

import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
POLICY_RELATIVE = Path("governance") / "release-policy.yaml"
# Token assembled from fragments so this scanner does not flag itself.
TOKEN = re.compile("MB" + "RAS")
BANNER = "Status: historical and non-authoritative"
BANNER_WINDOW_LINES = 20
EXCERPT_CHARS = 100


@dataclass(frozen=True, slots=True)
class ScanResult:
    failures: tuple[str, ...]
    scanned: int
    exempt: int


class IdentityConfigError(Exception):
    """The release policy does not declare a usable brand exemption list."""


def exempt_paths(root: Path = ROOT) -> frozenset[str]:
    policy_path = root / POLICY_RELATIVE
    document = yaml.safe_load(policy_path.read_text(encoding="utf-8"))
    identity = document.get("identity") if isinstance(document, dict) else None
    paths = identity.get("brand_exempt_paths") if isinstance(identity, dict) else None
    if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
        raise IdentityConfigError(f"{POLICY_RELATIVE}: identity.brand_exempt_paths must be a list of strings")
    return frozenset(paths)


def tracked_files(root: Path = ROOT) -> list[str]:
    output = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z"],
        capture_output=True,
        check=True,
    ).stdout
    return [name for name in output.decode("utf-8").split("\0") if name]


def file_failures(name: str, text: str, exempt: frozenset[str]) -> list[str]:
    if name in exempt:
        head = "\n".join(text.splitlines()[:BANNER_WINDOW_LINES])
        return [] if BANNER in head else [f"{name}: exempt file missing banner '{BANNER}'"]
    return [
        f"{name}:{number}: branded token: {line.strip()[:EXCERPT_CHARS]}"
        for number, line in enumerate(text.splitlines(), 1)
        if TOKEN.search(line)
    ]


def scan(root: Path = ROOT) -> ScanResult:
    exempt = exempt_paths(root)
    files = tracked_files(root)
    failures: list[str] = []
    scanned = 0
    for name in files:
        path = root / name
        if not path.is_file():
            continue  # tracked but deleted in the working tree
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue  # binary asset; the token check applies to text only
        scanned += 1
        failures.extend(file_failures(name, text, exempt))
    return ScanResult(tuple(failures), scanned, len(exempt))


def main() -> int:
    try:
        result = scan()
    except (IdentityConfigError, OSError, subprocess.CalledProcessError, yaml.YAMLError) as exc:
        print(f"IDENTITY CHECK FAILED\n  {exc}", file=sys.stderr)
        return 1
    if result.scanned == 0:
        print("IDENTITY CHECK FAILED\n  no tracked text file was scanned", file=sys.stderr)
        return 1
    if result.failures:
        print("IDENTITY CHECK FAILED", file=sys.stderr)
        for failure in result.failures:
            print("  " + failure, file=sys.stderr)
        return 1
    print(f"identity check OK ({result.scanned} files, {result.exempt} exempt)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
