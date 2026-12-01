#!/usr/bin/env python3
"""validate_release_policy.py — validate a release policy against schema/release-policy.schema.json.

Usage:
    uv run --frozen python scripts/validate_release_policy.py [POLICY_PATH]

POLICY_PATH defaults to governance/release-policy.yaml in the repository root.
Repository files (schema, licences, provenance) are always resolved relative to
the repository root, independent of the current working directory.

Checks:
  1. JSON Schema (cumulative phase gates: final ⊇ rc ⊇ legal ⊇ rfc ⊇ identity),
     with format assertions on (approval dates must be real calendar dates).
  2. rfc approvals carry an approver and an immutable review_reference.
  3. From phase legal_approved onwards, LICENSE-CODE, LICENSE-DOCS and the
     licence texts under licenses/ match the SHA-256 recorded in
     licenses/PROVENANCE.json (the legal gate approved those exact bytes).
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    yaml = None
try:
    import jsonschema
except ImportError:
    jsonschema = None

ROOT = Path(__file__).resolve().parents[1]
SCHEMA_PATH = ROOT / "schema" / "release-policy.schema.json"
DEFAULT_POLICY_PATH = ROOT / "governance" / "release-policy.yaml"
PROVENANCE_RELATIVE = Path("licenses") / "PROVENANCE.json"

RFC_OR_LATER = frozenset({"rfc_accepted", "legal_approved", "rc", "final"})
LEGAL_OR_LATER = frozenset({"legal_approved", "rc", "final"})
# Root licence files are verbatim copies of the provenance-recorded texts.
ROOT_LICENCE_COPIES = {"LICENSE-CODE": "Apache-2.0", "LICENSE-DOCS": "CC-BY-4.0"}
REQUIRED_LICENCE_IDS = frozenset(ROOT_LICENCE_COPIES.values())


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_yaml(path: Path) -> object:
    if yaml is None:
        raise SystemExit("PyYAML required: uv sync --frozen && uv run --frozen python scripts/validate_release_policy.py")
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def schema_errors(document: object) -> list[str]:
    if jsonschema is None:
        raise SystemExit("jsonschema required: uv sync --frozen && uv run --frozen python scripts/validate_release_policy.py")
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    # Without a format checker, "format" is an annotation only and 2026-99-99
    # would pass the approval date check.
    validator = jsonschema.Draft202012Validator(
        schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER
    )
    errors = sorted(validator.iter_errors(document), key=lambda e: [str(p) for p in e.path])
    return [f"{'/'.join(map(str, e.path)) or '<root>'}: {e.message}" for e in errors]


def rfc_reference_errors(document: dict) -> list[str]:
    """JSON Schema requires the approval; reviewability is also enforced in code."""
    if document.get("phase") not in RFC_OR_LATER:
        return []
    approvals = document.get("approvals") or []
    rfc_approvals = [a for a in approvals if isinstance(a, dict) and a.get("gate") == "rfc"]
    if any(a.get("approver") and a.get("review_reference") for a in rfc_approvals):
        return []
    return ["approvals: rfc gate needs at least one approval with approver and immutable review_reference"]


def provenance_entries(root: Path) -> tuple[dict[str, dict], list[str]]:
    path = root / PROVENANCE_RELATIVE
    if not path.is_file():
        return {}, [f"{PROVENANCE_RELATIVE}: missing (required from phase legal_approved)"]
    try:
        provenance = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return {}, [f"{PROVENANCE_RELATIVE}: invalid JSON ({exc})"]
    entries = {
        entry.get("id"): entry
        for entry in provenance.get("licences") or []
        if isinstance(entry, dict) and isinstance(entry.get("id"), str)
    }
    errors = []
    if provenance.get("status") != "adopted":
        errors.append(f"{PROVENANCE_RELATIVE}: status must be 'adopted', got {provenance.get('status')!r}")
    missing = sorted(REQUIRED_LICENCE_IDS - set(entries))
    if missing:
        errors.append(f"{PROVENANCE_RELATIVE}: missing licence entries {missing}")
    return entries, errors


def hash_error(root: Path, relative_path: str, expected: object, licence_id: str) -> list[str]:
    path = (root / relative_path).resolve()
    if not isinstance(expected, str) or len(expected) != 64:
        return [f"{PROVENANCE_RELATIVE}: {licence_id} has no valid sha256"]
    if not path.is_relative_to(root.resolve()):
        return [f"{PROVENANCE_RELATIVE}: {licence_id} file {relative_path!r} escapes the repository root"]
    if not path.is_file():
        return [f"{relative_path}: missing (recorded for {licence_id} in {PROVENANCE_RELATIVE})"]
    actual = sha256_file(path)
    if actual != expected:
        return [f"{relative_path}: sha256 {actual} does not match {PROVENANCE_RELATIVE} {licence_id} {expected}"]
    return []


def licence_errors(root: Path = ROOT) -> list[str]:
    """Verify adopted licence texts and their root copies against PROVENANCE.json."""
    entries, errors = provenance_entries(root)
    for licence_id, entry in sorted(entries.items()):
        licence_file = entry.get("file")
        if not isinstance(licence_file, str) or not licence_file:
            errors.append(f"{PROVENANCE_RELATIVE}: {licence_id} has no file")
            continue
        errors.extend(hash_error(root, licence_file, entry.get("sha256"), licence_id))
    for copy_name, licence_id in sorted(ROOT_LICENCE_COPIES.items()):
        if licence_id in entries:
            errors.extend(hash_error(root, copy_name, entries[licence_id].get("sha256"), licence_id))
    return errors


def validate(document: object, root: Path = ROOT) -> list[str]:
    errors = schema_errors(document)
    if not isinstance(document, dict):
        return errors or ["<root>: policy must be a mapping"]
    errors.extend(rfc_reference_errors(document))
    if document.get("phase") in LEGAL_OR_LATER:
        errors.extend(licence_errors(root))
    return errors


def main(argv: list[str]) -> int:
    # CI passes the path explicitly; a candidate policy can be validated
    # without touching the committed file.
    policy_path = Path(argv[1]) if len(argv) > 1 else DEFAULT_POLICY_PATH
    if not policy_path.is_file():
        print(f"RELEASE POLICY INVALID\n  {policy_path}: file not found", file=sys.stderr)
        return 1
    document = load_yaml(policy_path)
    errors = validate(document)
    if errors:
        print("RELEASE POLICY INVALID", file=sys.stderr)
        for error in errors:
            print(f"  {error}", file=sys.stderr)
        return 1
    approvals = document.get("approvals") or []
    print(f"release policy OK (phase={document['phase']}, approvals={len(approvals)})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
