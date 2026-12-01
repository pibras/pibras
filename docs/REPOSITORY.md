# PIBRAS Repository Policy

## Remote and identity

The canonical remote is configured as `origin`:
`https://github.com/pibras/pibras.git`, with default branch `main`. It was
added once the neutral identity had been approved at the `identity` gate
(2026-07-10, `governance/release-policy.yaml`; plan Todo 3). Nothing in the
repository may embed a non-neutral organization identity in URLs, schema
`$id`s or normative documentation. `scripts/check_identity.py` enforces this
in CI; see `GOVERNANCE.md` for what "neutral" does and does not mean today.

## Repository layout

| Path | Content |
|---|---|
| `README.md` | Authority index: the status and role of every document |
| `GOVERNANCE.md`, `RFC_PROCESS.md`, `MAINTAINERS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md` | Governance and community documents |
| `LICENSE`, `LICENSE-CODE`, `LICENSE-DOCS`, `licenses/` | Licence notice, verbatim texts, applicability map, provenance |
| `docs/PIBRAS-STANDARD-v0.2.md` | Current normative standard |
| `docs/exposure-policy.md`, `docs/lgpd.md`, `docs/privacy-operations.md`, `docs/entity-resolution.md` | Normative companion documents (v0.2) |
| `docs/PROPERTY-STANDARD-v0.1.md`, `docs/PIBRAS-STANDARD-v0.1.md`, `docs/REVIEW.md`, `docs/REVIEW-FOLLOWUP.md` | Historical, non-authoritative (brand-exempt) |
| `docs/VERSIONING.md`, `docs/REPOSITORY.md` | Process |
| `docs/rfcs/` | RFCs (`accepted-NNN-*`, `draft-*`) |
| `docs/migrations/` | Migration guides between versions |
| `docs/plans/` | Locked execution plan and its amendment notes |
| `docs/profiles/`, `docs/vision/`, `docs/lgpd-mitos-e-realidade.md` | Informative material |
| `schema/` | JSON Schema 2020-12 (`mbras.schema.json`, a v1 compatibility path) and `release-policy.schema.json` |
| `types/` | Zod/TypeScript (`mbras.ts`, a v1 compatibility path) |
| `db/schema.sql` | Reference PostgreSQL DDL |
| `openapi.yaml` | Reference OpenAPI 3.1 surface |
| `examples/` | Canonical example payload |
| `mappings/` | v0.1.0 → v0.2 mapping, schema.org, RESO (blocked), portal feeds |
| `src/` | Reference implementation (ingestion, dedupe, survivorship, policy, distribution, API, CLI) |
| `scripts/` | Validators, governance gates, QA scripts |
| `tests/golden/`, `tests/contracts/`, `tests/postgres/`, `tests/types/` | Conformance corpus, contract gates, database behaviour tests, TypeScript tests |
| `governance/` | `release-policy.yaml` and `plan-lock.json` |
| `.github/workflows/ci.yml` | CI |

## Local state

`.omo/`, `.claude/`, `.codegraph`, `.artifacts/`, `.worktrees/`, caches,
secrets and other local agent state are excluded via `.gitignore` and must not
be tracked. Two exceptions predate this rule and are still tracked:
`.omo/evidence/task-4-manifest.json` and `.omo/evidence/task-5-manifest.json`.
The other evidence manifests are local only, so third parties cannot audit
them.

## Execution plan and lock

The approved execution plan is tracked at
`docs/plans/pibras-10-of-10-public-standard.md`, with its SHA-256 pinned in
`governance/plan-lock.json`. The plan is approved input: Todo and gate
checkboxes in it are never used as execution state.

What actually happened (recorded in
`docs/plans/pibras-10-of-10-amendment-notes.md`):

- The plan was edited twice after the baseline (`c075ae1`, `5b82938`). On
  2026-08-23 the owner ratified both edits, and the lock was re-pinned **on
  the same path** to
  `5ec73b315716131d9a07021c4a28549730d6463a93b1c4035512d04ff73a4c94`.
- `plan-lock.json` itself says a correction requires a **new versioned plan
  path**. The same-path re-pin departs from that procedure. Reconciling the
  two, either by superseding the plan under a new path or by amending the
  lock's stated procedure, is an open governance decision for the owner.
- `scripts/check_plan_evidence.py`, which the plan names as the enforcer of
  immutability, does not exist. The lock is therefore **declarative**, not
  machine-enforced.

## Checks that are still manual

| Check | Last manual result | Enforcement gap |
|---|---|---|
| Plan hash equals `governance/plan-lock.json` | Match, 2026-12-01 at `5411f62` | Not in CI; only checked by the local `scripts/qa/task-1.sh`. That script's clone-sentinel check also flags `.omo`, which conflicts with the two tracked `.omo/evidence` manifests above |
| `LICENSE-CODE`/`LICENSE-DOCS` equal `licenses/*.txt` and `PROVENANCE.json` | Match, 2026-12-01 at `5411f62` (`licenses/APPLICABILITY.md`) | Not in CI |
| DCO `Signed-off-by` on every commit | Policy effective 2026-12-01 (`CONTRIBUTING.md`) | Not in CI |
| Every PIBRAS-RFC-001 item covered by `docs/migrations/v0.1.0-to-v0.2.md` | Covered, 2026-12-01 (guide §0) | No test |
| `tests/postgres/property_public.sql` | Passes locally per `6e58cff` | At base `5411f62`, CI only applied `db/schema.sql`. Wiring it into the `contracts` job is owned by remediation front M5; check `.github/workflows/ci.yml` at the revision in use |

## Tags

| Tag | Commit | Meaning |
|---|---|---|
| `pibras-baseline` | `5c18963` (2026-07-10) | v0.1.0 technical baseline. The first commit on `main` (`chore(repo): establish PIBRAS baseline`) |
| `v0.2.0-internal.1` | `0c571c4` (2026-07-14) | Internal tag that **predates** the acceptance of v0.2; not a release |

The accepted v0.2 (2026-08-21) has no public release tag yet.

## Branch topology

- `main`: the integration branch, mirrored at `origin/main`.
- `release/**`: release-preparation branches; CI runs on pushes to them. The
  `release/pibras-v1` branch described at bootstrap no longer exists.
- Short-lived topic branches (`fix/*`, `docs/*`, `governance/*`, …) open PRs
  against `main`.

## Protected main

`main` is meant to accept changes only through reviewed PRs with green CI. No
direct pushes; tags are created locally, verified, then pushed explicitly.
Branch protection is a GitHub setting and cannot be verified from the
repository contents. Its configuration was **not verified** as of 2026-12-01.

## Linear history

Integration into `main` uses rebase or squash (fast-forward) semantics. Merge
commits are not permitted, so that history stays linear and evidence maps 1:1
to commits. One merge commit (`93ebc38`, 2026-07-10) predates enforcement.

## RC / final tag policy

- Release candidates: annotated tags `v<MAJOR>.<MINOR>.<PATCH>-rc.<N>`.
- Final releases: annotated, signed tags `v<MAJOR>.<MINOR>.<PATCH>`.
- A final tag is created only after all release gates (F1–F5) pass and the RC
  bundle evidence is complete. `v1.0.0` additionally requires the governance
  prerequisites in `GOVERNANCE.md`.
- Tags are never moved or deleted. A bad tag is superseded by the next RC or
  patch tag.
- Pre/post-tag evidence for the release Todo stays outside the RC bundle, as
  the plan's verification strategy defines.
