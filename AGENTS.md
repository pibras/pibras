# PIBRAS Agent Instructions

Guidance for contributors and coding agents working in this repository. It
must stay portable: never reference files that exist only on one machine
(absolute home-directory paths, personal dotfiles, local agent state).

## Scope

This repository is the PIBRAS standard workspace. Keep changes focused on the
standard artifacts in `docs/`, `schema/`, `types/`, `db/`, `openapi.yaml`,
`examples/`, `mappings/`, and `tests/golden/`. The reference implementation in
`src/` is non-normative and must follow the standard, never the reverse.

Normative authority, licensing, and the adoption quickstart are documented in
`README.md`. Normative changes go through `RFC_PROCESS.md`.

## Shell commands

- Use the pinned toolchain (`README.md`, section "Verificação local"): run
  validators via `uv run scripts/...` and TypeScript checks via `npm run ...`.
  Do not call `python3 scripts/validate_*.py` directly.
- If your environment provides an output-filtering shell wrapper (for example
  RTK), you may prefix commands with it, once per segment in chained commands.
  Such wrappers are optional local tooling, not a project requirement.
- Do not edit lockfiles (`uv.lock`, `package-lock.json`) by hand. Regenerate
  them only as part of an intentional dependency change.
- Keep agent or orchestration state out of tracked files; local state
  directories are listed in `.gitignore`.

## Before proposing a change

Run the canonical checks listed in `README.md` (the same ones CI runs) and
report any failure as-is. The identity gate (`scripts/check_identity.py`)
rejects sponsor-branded tokens outside the exempt historical documents.
