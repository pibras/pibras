#!/usr/bin/env python3
"""Build the canonical static site into a new directory; never deploy it."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
# Public Git commit in pibras/pibras, not a credential.
SOURCE_COMMIT = "7c65ff9a99c7d9a086d95ec7a8d28032d4d1efee"  # pragma: allowlist secret
SCHEMA_PATH = "schema/mbras.schema.json"
CANONICAL_ID = f"https://pibras.ibvi.ai/{SCHEMA_PATH}"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new directory for the static site")
    args = parser.parse_args()
    try:
        schema = subprocess.check_output(
            ["git", "cat-file", "blob", f"{SOURCE_COMMIT}:{SCHEMA_PATH}"], cwd=ROOT
        )
    except subprocess.CalledProcessError:
        parser.exit(1, f"Cannot read the pinned schema from {SOURCE_COMMIT}; check Git history.\n")
    if json.loads(schema).get("$id") != CANONICAL_ID:
        parser.exit(1, "Pinned schema does not declare its expected canonical URL.\n")

    index = (ROOT / "site/index.html").read_bytes()
    try:
        args.output.mkdir()
    except OSError as exc:
        parser.exit(1, f"Cannot create a new output directory: {exc}\n")
    target = args.output / SCHEMA_PATH
    target.parent.mkdir()
    target.write_bytes(schema)
    (args.output / "index.html").write_bytes(index)
    (args.output / ".nojekyll").touch()
    print(f"{hashlib.sha256(schema).hexdigest()}  {target}  git:{SOURCE_COMMIT}")


if __name__ == "__main__":
    main()
