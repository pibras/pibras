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
| `GOVERNANCE.md`, `RFC_PROCESS.md`, `MAINTAINERS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md` | Governance and community documents |
| `LICENSE`, `NOTICE`, `LICENSE-CODE`, `LICENSE-DOCS`, `licenses/` | Licence notice, attribution notice, verbatim texts, applicability map, provenance |
| `docs/PIBRAS-STANDARD-v0.2.md` | Current normative standard |
| `docs/exposure-policy.md`, `docs/lgpd.md`, `docs/privacy-operations.md`, `docs/entity-resolution.md` | Normative companion documents (v0.2) |
| `docs/PROPERTY-STANDARD-v0.1.md`, `docs/PIBRAS-STANDARD-v0.1.md`, `docs/REVIEW.md`, `docs/REVIEW-FOLLOWUP.md` | Historical, non-authoritative (brand-exempt) |
| `docs/VERSIONING.md`, `docs/REPOSITORY.md`, `docs/CONFORMANCE.md` | Process (`CONFORMANCE.md`: conformance levels and how to prove them) |
| `docs/rfcs/` | RFCs (`accepted-NNN-*`, `draft-*`) |
| `docs/migrations/` | Migration guides between versions |
| `docs/plans/` | Locked execution plan and its amendment notes |
| `docs/profiles/`, `docs/vision/`, `docs/lgpd-mitos-e-realidade.md` | Informative material |
| `schema/` | JSON Schema 2020-12 (`mbras.schema.json`, a v1 compatibility path) and `release-policy.schema.json` |
| `types/` | Zod/TypeScript (`mbras.ts`, a v1 compatibility path) |
| `db/schema.sql`, `db/migrations/v0.1.0-to-v0.2/001_reconcile.sql` | Reference PostgreSQL DDL and the executable v0.1.0 to v0.2 migration SQL |
| `openapi.yaml` | Reference OpenAPI 3.1 surface |
| `examples/` | Canonical example payload |
| `mappings/` | v0.1.0 → v0.2 mapping, schema.org, RESO (blocked), portal feeds |
| `src/` | Reference implementation (ingestion, dedupe, survivorship, policy, distribution, API, CLI) |
| `scripts/` | Validators, governance gates, QA scripts, `smoke_adoption.mjs` (adoption smoke test of `dist/`) |
| `tests/golden/`, `tests/contracts/`, `tests/postgres/`, `tests/types/` | Conformance corpus, contract gates, database behaviour tests, TypeScript tests |
| `governance/` | `release-policy.yaml` and `plan-lock.json` |
| `.github/workflows/ci.yml` | CI |
| `.github/CODEOWNERS`, `.github/PULL_REQUEST_TEMPLATE.md` | Review ownership and pull-request checklist |
| `CODE_OF_CONDUCT.md`, `NOTICE` | Community conduct (Contributor Covenant 2.1) and licence attribution notice |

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
  immutability, does not exist. Since `5ca1228` the `contracts` job of
  `.github/workflows/ci.yml` (step "Verify immutable plan against
  governance/plan-lock.json") recomputes the plan SHA-256 and fails on a
  mismatch, so the pinned hash is **machine-enforced in CI**. What remains
  open is the *procedure* question above (same-path re-pin versus a new
  versioned path), which CI cannot decide.

## Controls: what CI enforces and what is still manual

State at `b253ca4` (Wave 2). The authoritative definition of every CI control is
`.github/workflows/ci.yml`; this table is a reading aid and must be updated
whenever that file changes.

| Control | Enforced by | Where | Status |
|---|---|---|---|
| Plan hash equals `governance/plan-lock.json` | Inline Python in the `contracts` job (step "Verify immutable plan against governance/plan-lock.json") | `ci.yml` | **In CI.** The local `scripts/qa/task-1.sh` also checks it, and its clone-sentinel check flags `.omo`, which conflicts with the two tracked `.omo/evidence` manifests above (undecided) |
| `LICENSE-CODE`/`LICENSE-DOCS` equal `licenses/*.txt` and `PROVENANCE.json` (SHA-256) | `scripts/validate_release_policy.py governance/release-policy.yaml`, step "Validate governance gates" | `ci.yml` | **In CI** (SHA-256 only, while the phase is `legal_approved` or later; byte sizes are not checked). Hashes are recorded in `licenses/APPLICABILITY.md` |
| Release policy gates (`identity`, `rfc`, `legal`), approvals and `review_reference` | `scripts/validate_release_policy.py` and `tests/contracts/test_release_policy.py` | `ci.yml` (`uv run pytest`) | **In CI** |
| Neutral identity (no branded uppercase token outside exempt paths, banner on exempt files) | `scripts/check_identity.py` | `ci.yml`, step "Validate governance gates" | **In CI** |
| `tests/postgres/property_public.sql` (fail-closed `property_public`, default-deny case) | `psql -v ON_ERROR_STOP=1 -f tests/postgres/property_public.sql` against PostgreSQL 16, after `db/schema.sql` | `ci.yml`, step "Run property_public behavioral test on PostgreSQL 16" | **In CI.** Closes erratum N7 of PIBRAS-RFC-001 |
| Deep contract parity JSON Schema x Zod x DDL x OpenAPI (`DEEP-VER`, `DEEP-ENUM`, `DEEP-MNY`, `DEEP-ENT`, `DEEP-TS`, `DEEP-SQL`, `DEEP-PII`) | `scripts/check_deep_contract_parity.py` | `ci.yml`, step "Deep contract parity" | **In CI.** Complements the six narrow rules of `scripts/check_contract_parity.py` |
| QA script `scripts/qa/task-3.sh` | `bash scripts/qa/task-3.sh --report "$RUNNER_TEMP/task-3-manifest.json"` | `ci.yml`, step "Validate governance gates" | **In CI** |
| `tests/postgres/governance.sql` (append-only trails, history trigger, ownership total, integrity constraints, `pibras_public_reader` privileges; each rule has a positive control and negative cases with the exact SQLSTATE) | `psql -v ON_ERROR_STOP=1 -f tests/postgres/governance.sql` against PostgreSQL 16, after `db/schema.sql` | `ci.yml`, step "Run governance behavioral test on PostgreSQL 16" | **In CI** |
| Build of the published surface (`dist/`) and package contents | `npm run build`, then `npm pack --dry-run --json` | `ci.yml`, step "Build, pack (dry run) and smoke-test adoption" | **In CI.** Nothing is published: the package stays `private` |
| Adoption smoke test (compiled CLI and `dist/` consumable from plain Node ESM) | `node scripts/smoke_adoption.mjs` | same step | **In CI** |
| QA manifest kept as evidence | `actions/upload-artifact` of `task-3-manifest.json` (30-day retention, `if-no-files-found: error`) | `ci.yml`, step "Upload task-3 QA manifest" | **In CI.** Before, the manifest was written to `$RUNNER_TEMP` and discarded |
| Shell lint of `scripts/qa/*.sh` | `shellcheck` | `ci.yml`, step "Lint QA shell scripts" | **In CI** |
| Documentation governance (RFC-001 items covered by the migration guide, every tracked file covered by a licence rule, mandatory community files present) | `tests/contracts/test_governance_docs.py` | `ci.yml` (`uv run pytest`) | **In CI** |
| Meta-tests of the gates themselves: each mutation of a DDL copy, fixture copy or throwaway git repository must turn the gate red (`test_conformance_runner.py`), and each isolated contract mutation must fail exactly the expected `DEEP-*` rules (`test_deep_parity.py`) | `tests/contracts/test_conformance_runner.py`, `tests/contracts/test_deep_parity.py` | `ci.yml` (`uv run pytest`) | **In CI.** They prove the checkers can fail; they do not extend what the checkers cover |
| TypeScript runtime agrees with the golden corpus (survivorship, matcher, policy evaluator, portal feed, money) | `tests/types/golden-cross-check.test.ts` | `ci.yml` (`npm run test:types`) | **In CI.** One known divergence is registered as `todo` (heuristic score 0.65 vs 0.82 in `unit.dedupe-review-band.json`) |
| DCO `Signed-off-by` on every commit | Maintainer checklist item 7 (`CONTRIBUTING.md`) | — | **Manual.** Policy effective 2026-12-01; no CI job. Pull requests carry a sign-off checkbox (`.github/PULL_REQUEST_TEMPLATE.md`), which is a reminder and not enforcement |
| Branch protection, required reviews, signed tags | GitHub repository settings | — | **Not verifiable from the repository** (see "Protected main") |
| Migration SQL for B1 to B5 and hardening H (`db/migrations/v0.1.0-to-v0.2/001_reconcile.sql`) executed against a seeded v0.1.0 database | — | — | **Not tested.** The SQL is an executable file now, and `tests/contracts/test_deep_parity.py` fails if its copied functions and view diverge from `db/schema.sql`, but no CI job applies it to a v0.1.0 database |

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
