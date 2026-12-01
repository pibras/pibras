# Licence Applicability Map

> **Status:** **ADOPTED 2026-08-23**. The split was approved by the owner at
> the `legal` gate (`governance/release-policy.yaml`, phase
> `legal_approved`), which was a maintainer session approval and not an
> external legal opinion (see `GOVERNANCE.md`). The root `LICENSE` carries
> the dual-licence notice and names the licensor. The verbatim texts live at
> `LICENSE-CODE` (Apache-2.0) and `LICENSE-DOCS` (CC BY 4.0).
>
> **Revision 2026-12-01:** path rules rewritten as an ordered, non-overlapping
> list (see "Changes in the 2026-12-01 revision"). Ratification: see
> "Ratification record (2026-12-01 revision)" below.

## Adopted split

| Licence | Covers |
|---|---|
| Apache-2.0 | Code, schemas, SDKs, validators, tests, and other technical artifacts |
| CC BY 4.0 | Documentation and specification text |

Licensor for both: **PIBRAS Maintainers / IBVI** (see root `LICENSE`).

## Path rules

Rules are evaluated **top to bottom; the first matching rule wins**. Every
tracked file matches exactly one rule. Paths are relative to the repository
root, and `**` matches any depth.

| # | Paths | Licence | Rationale |
|---|---|---|---|
| 1 | `LICENSE-CODE`, `licenses/Apache-2.0.txt` | n/a (verbatim third-party text) | Apache License 2.0 text, reproduced unchanged. Not relicensed by this project. |
| 2 | `LICENSE-DOCS`, `licenses/CC-BY-4.0.txt` | n/a (verbatim third-party text) | CC BY 4.0 legal code, reproduced unchanged. Not relicensed by this project. |
| 3 | `LICENSE`, `NOTICE` | n/a (licence notice) | The project's licence notice and its attribution notice. Neither is itself licensed content: they state the terms that apply to the rest of the tree. |
| 4 | `licenses/**` (remaining: `APPLICABILITY.md`, `PROVENANCE.json`) | Apache-2.0 | Licensing metadata. Owner resolution of 2026-08-23 (`licenses/**` → Apache-2.0), now excluding the verbatim texts of rules 1–2. |
| 5 | `governance/**` | Apache-2.0 | Machine-validated policy metadata. Owner resolution of 2026-08-23. |
| 6 | `tests/**` (all file types, including `tests/README.md` and any `*.md` under `tests/`) | Apache-2.0 | Executable conformance corpus and test code. Owner resolution of 2026-08-23 for `tests/golden/`. |
| 7 | `examples/**` | Apache-2.0 | Conformance examples. Owner resolution of 2026-08-23. |
| 8 | `schema/**`, `types/**`, `db/**`, `src/**`, `scripts/**` | Apache-2.0 | Schemas, types, DDL, reference implementation, validators. |
| 9 | `openapi.yaml` | Apache-2.0 | Machine-readable contract. Owner resolution of 2026-08-23. |
| 10 | `.github/**`, `.omo/**`, `.gitignore`, `.npmrc`, `.python-version`, `.secrets.baseline`, `pyproject.toml`, `uv.lock`, `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json` | Apache-2.0 | CI, tracked evidence manifests, tooling configuration and manifests. `.github/**` includes `.github/CODEOWNERS` and `.github/PULL_REQUEST_TEMPLATE.md`: repository-automation configuration, licensed Apache-2.0 even though the template is Markdown. |
| 11 | `AGENTS.md` | Apache-2.0 | Instructions for automation tools: configuration, not specification prose. |
| 12 | `mappings/**/*.md` | CC BY 4.0 | Mapping guides (prose). |
| 13 | `mappings/**` (any other file type) | Apache-2.0 | Executable or machine-readable mapping artifacts. |
| 14 | `docs/**` (all files, including `docs/VERSIONING.md`, `docs/rfcs/`, `docs/migrations/`, `docs/plans/`) | CC BY 4.0 | Normative and informative documentation. |
| 15 | Root `*.md` not matched above (`README.md`, `GOVERNANCE.md`, `RFC_PROCESS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `MAINTAINERS.md`) | CC BY 4.0 | Project documentation. `CODE_OF_CONDUCT.md` adapts the Contributor Covenant 2.1, which is itself published under CC BY 4.0 (see `NOTICE`). |
| 16 | Any other tracked file (catch-all) | Apache-2.0 | Default for technical artifacts. A file that reaches this rule must be called out in review, and this map updated (`CONTRIBUTING.md`, maintainer checklist item 6). |

⚠️ **Open boundary case, pending the external legal opinion:** code samples
inside CC BY 4.0 documents, such as the SQL in `docs/migrations/`. Until it is
resolved, they follow the licence of the containing document (CC BY 4.0). No
additional Apache-2.0 grant is made for them.

## Changes in the 2026-12-01 revision

| Change | Before | After |
|---|---|---|
| Evaluation order | Unordered table with overlapping rows | First match wins, catch-all last |
| Licence texts | `licenses/**` (Apache-2.0) and `LICENSE*` (n/a) overlapped for the texts | Rules 1–2 separate the verbatim texts (n/a) from licensing metadata (rule 4) |
| `tests/**/*.md` | Matched both `tests/` (Apache-2.0) and `*.md` (CC BY 4.0) | Apache-2.0 (rule 6) |
| `AGENTS.md` | Implicitly CC BY 4.0 as a root `*.md` | Apache-2.0 (rule 11) |
| `VERSIONING.md` | Listed as a root file | Correct path `docs/VERSIONING.md` (rule 14) |
| `mappings/` non-Markdown files | Not covered | Apache-2.0 (rule 13) |
| `src/**`, `.github/**`, `.omo/**`, root dotfiles | Implicit | Explicit (rules 8, 10) |
| New root community files | — | CC BY 4.0 (rule 15) |
| `NOTICE` | Not present | Licence notice (rule 3) |
| `.github/CODEOWNERS`, `.github/PULL_REQUEST_TEMPLATE.md` | Not present | Apache-2.0 via `.github/**` (rule 10) |
| `tsconfig.build.json` | Fell through to the catch-all (rule 16) | Listed in rule 10 |

The 2026-08-23 owner resolutions for `openapi.yaml`, `examples/`,
`tests/golden/`, `governance/*.yaml` and `licenses/**` are preserved.

## Ratification record (2026-12-01 revision)

The ordered path rules above were first integrated at `5ca1228` and are
recorded here as **ratified by the maintainer** at the request of the owner in
the Wave 2 documentation pass (2026-12-01). Limits of this record, stated
plainly:

- It is a single-maintainer ratification, like the three release gates
  (`GOVERNANCE.md`, `MAINTAINERS.md`). It is not an external legal opinion and
  not an independent review.
- No immutable `review_reference` (pull-request URL) is recorded for this
  revision yet. It is to be added in the pull request that merges this pass.
  Until then the ratification has no machine-checkable reference.
- The map itself is now checked by `tests/contracts/test_governance_docs.py`:
  every tracked file must match a rule **other than** the catch-all (rule 16),
  and the map must keep exactly 16 rules.

## Adoption record (2026-08-23)

1. The owner approved the split and the three boundary resolutions
   (`openapi.yaml`, `examples/` + `tests/golden/`, `governance/*.yaml` +
   `licenses/**` → Apache-2.0).
2. The root `LICENSE` was replaced with the dual-licence notice. The texts
   were copied verbatim to `LICENSE-CODE` and `LICENSE-DOCS`.
3. The legal-gate approval was appended to `governance/release-policy.yaml`,
   with `phase: legal_approved`.
4. Verified via `scripts/validate_release_policy.py` and
   `tests/contracts/test_release_policy.py`.

## Provenance and hash verification

Source URLs, retrieval timestamps, sizes and SHA-256 hashes for both texts are
recorded in [`licenses/PROVENANCE.json`](PROVENANCE.json). The root copies
must be byte-identical to them:

| File | Must equal | SHA-256 | Bytes |
|---|---|---|---|
| `licenses/Apache-2.0.txt` | `PROVENANCE.json` entry `Apache-2.0` | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` | 11358 |
| `LICENSE-CODE` | `licenses/Apache-2.0.txt` | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` | 11358 |
| `licenses/CC-BY-4.0.txt` | `PROVENANCE.json` entry `CC-BY-4.0` | `9ba9550ad48438d0836ddab3da480b3b69ffa0aac7b7878b5a0039e7ab429411` | 18657 |
| `LICENSE-DOCS` | `licenses/CC-BY-4.0.txt` | `9ba9550ad48438d0836ddab3da480b3b69ffa0aac7b7878b5a0039e7ab429411` | 18657 |

Re-verify with:

```bash
shasum -a 256 LICENSE-CODE licenses/Apache-2.0.txt LICENSE-DOCS licenses/CC-BY-4.0.txt
cmp LICENSE-CODE licenses/Apache-2.0.txt && cmp LICENSE-DOCS licenses/CC-BY-4.0.txt
```

Last manual verification: 2026-12-01, at base commit `5411f62`. All four
hashes and sizes match.

**CI enforcement.** Since `5ca1228`, CI verifies these hashes on every pull
request: the "Validate governance gates" step of the `contracts` job in
`.github/workflows/ci.yml` runs
`scripts/validate_release_policy.py governance/release-policy.yaml`, which
recomputes the SHA-256 of `LICENSE-CODE`, `LICENSE-DOCS` and the two
`licenses/*.txt` files and compares it with `licenses/PROVENANCE.json` (while
the policy phase is `legal_approved` or later). Byte sizes are **not** checked
by CI, and neither is the table above; the manual commands remain useful for
local inspection. See the control
table in `docs/REPOSITORY.md`.
