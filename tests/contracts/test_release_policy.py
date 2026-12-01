"""Release-policy gate tests.

The plan requires that `rfc_accepted` record an approval with an "immutable
review reference". That was not enforced by
schema/release-policy.schema.json: an rfc-gate entry with no reference
validated cleanly, so the governance gate was weaker than the documentation
describing it.

Phase gates are cumulative: final ⊇ rc ⊇ legal ⊇ rfc ⊇ identity. Before this
was enforced, a policy in `rc` or `final` validated without any legal approval.
The negative cases below remove exactly one required gate from an otherwise
complete chain and pin the single resulting error.

While the project has a single maintainer, the gate is one reviewable
approval — not a count of distinct approvers. These tests pin the documented
rule to the executable one.
"""

from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = ROOT / "schema" / "release-policy.schema.json"
POLICY_PATH = ROOT / "governance" / "release-policy.yaml"
VALIDATOR_PATH = ROOT / "scripts" / "validate_release_policy.py"

PHASE_GATES = {
    "identity": ["identity"],
    "rfc_accepted": ["identity", "rfc"],
    "legal_approved": ["identity", "rfc", "legal"],
    "rc": ["identity", "rfc", "legal", "rc"],
    "final": ["identity", "rfc", "legal", "rc", "final"],
}
LICENCE_FILES = [
    "LICENSE-CODE",
    "LICENSE-DOCS",
    "licenses/Apache-2.0.txt",
    "licenses/CC-BY-4.0.txt",
    "licenses/PROVENANCE.json",
]


def schema() -> dict:
    return json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))


def validator() -> Draft202012Validator:
    # Mirrors scripts/validate_release_policy.py: format assertions are on.
    return Draft202012Validator(schema(), format_checker=Draft202012Validator.FORMAT_CHECKER)


def identity_approval() -> dict:
    return {
        "gate": "identity",
        "approver": "Ronaldo",
        "date": "2026-07-10",
        "evidence": "session approval",
    }


def rfc_approval(approver: str) -> dict:
    return {
        "gate": "rfc",
        "approver": approver,
        "date": "2026-08-21",
        "review_reference": f"https://github.com/pibras/pibras/pull/7#{approver}",
    }


def gate_approval(gate: str) -> dict:
    if gate == "identity":
        return identity_approval()
    if gate == "rfc":
        return rfc_approval("alice")
    return {
        "gate": gate,
        "approver": "alice",
        "date": "2026-09-01",
        "review_reference": f"https://github.com/pibras/pibras/pull/10#{gate}",
    }


def chain(gates: list[str]) -> list[dict]:
    return [gate_approval(gate) for gate in gates]


def base_policy(phase: str, approvals: list[dict]) -> dict:
    return {
        "policy_version": "0.1.0",
        "phase": phase,
        "identity": {
            "neutral_org": "pibras",
            "canonical_host": "pibras.ibvi.ai",
            "repo_url": "https://github.com/pibras/pibras.git",
            "brand_exempt_paths": ["docs/REVIEW.md"],
        },
        "approvals": approvals,
    }


def run_validator_cli(document: dict, tmp_path: Path, cwd: Path = ROOT) -> subprocess.CompletedProcess[str]:
    """Run the real validator CLI against a candidate policy."""
    import yaml

    policy_file = tmp_path / "release-policy.yaml"
    policy_file.write_text(yaml.safe_dump(document), encoding="utf-8")
    return subprocess.run(
        [sys.executable, str(VALIDATOR_PATH), str(policy_file)],
        capture_output=True,
        text=True,
        cwd=cwd,
    )


def run_validator(document: dict, tmp_path: Path) -> int:
    return run_validator_cli(document, tmp_path).returncode


def errors(document: dict) -> list[str]:
    return [e.message for e in validator().iter_errors(document)]


def missing_gate_errors(document: dict) -> list[str]:
    """Return the gate const of each failing `contains` requirement."""
    found = []
    for error in validator().iter_errors(document):
        assert error.validator == "contains", f"unexpected error kind: {error.validator} {error.message}"
        assert list(error.path) == ["approvals"]
        found.append(error.validator_value["properties"]["gate"]["const"])
    return found


def release_policy_module():
    spec = importlib.util.spec_from_file_location("validate_release_policy", VALIDATOR_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TestRfcAcceptedRequiresApprovalWithReference:
    """The documented approval rule must be machine-enforced.

    While PIBRAS has a single maintainer, the gate is one rfc approval with
    an immutable review reference — not a count of distinct approvers. The
    gate's value is reviewability (a URL a third party can check), not
    headcount.
    """

    def test_rfc_approval_is_accepted(self, tmp_path) -> None:
        policy = base_policy("rfc_accepted", [identity_approval(), rfc_approval("alice")])
        assert errors(policy) == []
        assert run_validator(policy, tmp_path) == 0

    def test_missing_rfc_approval_is_rejected(self) -> None:
        policy = base_policy("rfc_accepted", [identity_approval()])
        assert errors(policy), (
            "rfc_accepted must not be reachable without any rfc-gate approval"
        )

    def test_rfc_approval_requires_a_review_reference(self) -> None:
        without_reference = rfc_approval("alice")
        del without_reference["review_reference"]
        policy = base_policy("rfc_accepted", [identity_approval(), without_reference])
        assert errors(policy), "the plan requires immutable review references"

    def test_review_reference_must_be_nonempty(self) -> None:
        empty_reference = rfc_approval("alice")
        empty_reference["review_reference"] = ""
        policy = base_policy("rfc_accepted", [identity_approval(), empty_reference])
        assert errors(policy), "an empty reference is not an immutable reference"

    def test_validator_rejects_approval_without_reference(self, tmp_path) -> None:
        # The schema catches the missing key; the validator's own presence
        # check is exercised through its CLI for defense in depth.
        without_reference = rfc_approval("alice")
        del without_reference["review_reference"]
        policy = base_policy("rfc_accepted", [identity_approval(), without_reference])
        assert run_validator(policy, tmp_path) != 0

    def test_multiple_approvals_are_still_accepted(self, tmp_path) -> None:
        # Nothing forbids more approvers; the gate is a floor, not a ceiling.
        policy = base_policy(
            "rfc_accepted",
            [identity_approval(), rfc_approval("alice"), rfc_approval("bob")],
        )
        assert run_validator(policy, tmp_path) == 0

    def test_earlier_phase_approval_is_still_required(self) -> None:
        policy = base_policy("rfc_accepted", [rfc_approval("alice")])
        assert errors(policy), "rfc_accepted must still carry the identity approval"


class TestIdentityPhaseUnchanged:
    """Hardening rfc_accepted must not break the phase currently in use."""

    def test_current_committed_policy_validates(self) -> None:
        result = subprocess.run(
            [sys.executable, str(VALIDATOR_PATH), str(POLICY_PATH)],
            capture_output=True,
            text=True,
            cwd=ROOT,
        )
        assert result.returncode == 0, result.stderr or result.stdout

    def test_identity_phase_needs_only_one_identity_approval(self) -> None:
        policy = base_policy("identity", [identity_approval()])
        assert errors(policy) == []


class TestCumulativePhaseGates:
    """final ⊇ rc ⊇ legal ⊇ rfc ⊇ identity, each enforced by the schema."""

    @pytest.mark.parametrize("phase", list(PHASE_GATES))
    def test_complete_chain_validates(self, phase: str) -> None:
        assert errors(base_policy(phase, chain(PHASE_GATES[phase]))) == []

    @pytest.mark.parametrize(
        ("phase", "missing"),
        [(phase, gate) for phase, gates in PHASE_GATES.items() for gate in gates],
    )
    def test_each_required_gate_is_enforced(self, phase: str, missing: str) -> None:
        gates = [gate for gate in PHASE_GATES[phase] if gate != missing]
        assert missing_gate_errors(base_policy(phase, chain(gates))) == [missing]

    def test_rc_without_legal_fails(self, tmp_path) -> None:
        policy = base_policy("rc", chain(["identity", "rfc", "rc"]))
        assert missing_gate_errors(policy) == ["legal"]
        result = run_validator_cli(policy, tmp_path)
        assert result.returncode == 1
        assert "approvals:" in result.stderr

    def test_final_without_legal_fails(self, tmp_path) -> None:
        policy = base_policy("final", chain(["identity", "rfc", "rc", "final"]))
        assert missing_gate_errors(policy) == ["legal"]
        result = run_validator_cli(policy, tmp_path)
        assert result.returncode == 1
        assert "approvals:" in result.stderr

    def test_final_without_rc_fails(self) -> None:
        policy = base_policy("final", chain(["identity", "rfc", "legal", "final"]))
        assert missing_gate_errors(policy) == ["rc"]

    @pytest.mark.parametrize("phase", ["legal_approved", "rc", "final"])
    def test_later_phases_inherit_rfc_reference_requirement(self, phase: str) -> None:
        approvals = chain(PHASE_GATES[phase])
        without_reference = [dict(a) for a in approvals]
        del without_reference[1]["review_reference"]
        assert without_reference[1]["gate"] == "rfc"
        assert missing_gate_errors(base_policy(phase, without_reference)) == ["rfc"]

    @pytest.mark.parametrize("phase", ["legal_approved", "rc", "final"])
    def test_complete_chain_passes_cli_with_licence_check(self, phase: str, tmp_path) -> None:
        result = run_validator_cli(base_policy(phase, chain(PHASE_GATES[phase])), tmp_path)
        assert result.returncode == 0, result.stderr


class TestApprovalDateFormat:
    """Approval dates are real calendar dates (format: date + FORMAT_CHECKER, R5-09)."""

    @pytest.mark.parametrize("bad_date", ["2026-99-99", "2026-02-30", "2026-13-01", "2026-00-10"])
    def test_impossible_date_is_rejected_by_schema(self, bad_date: str) -> None:
        approval = identity_approval()
        approval["date"] = bad_date
        found = [
            (list(error.path), error.validator)
            for error in validator().iter_errors(base_policy("identity", [approval]))
        ]
        assert found == [(["approvals", 0, "date"], "format")]

    def test_pattern_alone_would_accept_the_impossible_date(self) -> None:
        # Guards the reason for the change: without FORMAT_CHECKER the schema
        # treats "format" as an annotation and 2026-99-99 slips through.
        approval = identity_approval()
        approval["date"] = "2026-99-99"
        assert list(Draft202012Validator(schema()).iter_errors(base_policy("identity", [approval]))) == []

    def test_validator_cli_rejects_impossible_date(self, tmp_path) -> None:
        approvals = chain(PHASE_GATES["legal_approved"])
        approvals[1] = {**approvals[1], "date": "2026-99-99"}
        result = run_validator_cli(base_policy("legal_approved", approvals), tmp_path)
        assert result.returncode == 1
        assert "approvals/1/date: '2026-99-99' is not a 'date'" in result.stderr

    def test_valid_dates_still_pass(self, tmp_path) -> None:
        approval = identity_approval()
        approval["date"] = "2028-02-29"  # leap day
        assert errors(base_policy("identity", [approval])) == []
        assert run_validator(base_policy("identity", [approval]), tmp_path) == 0


class TestLicenceProvenance:
    """From legal_approved onwards the approved licence bytes are pinned."""

    @pytest.fixture
    def licence_root(self, tmp_path) -> Path:
        root = tmp_path / "repo"
        for relative_path in LICENCE_FILES:
            target = root / relative_path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative_path, target)
        return root

    def test_committed_licences_match_provenance(self) -> None:
        assert release_policy_module().licence_errors(ROOT) == []

    def test_copied_licences_match_provenance(self, licence_root: Path) -> None:
        assert release_policy_module().licence_errors(licence_root) == []

    @pytest.mark.parametrize("tampered", ["LICENSE-CODE", "LICENSE-DOCS", "licenses/Apache-2.0.txt", "licenses/CC-BY-4.0.txt"])
    def test_tampered_licence_is_rejected(self, licence_root: Path, tampered: str) -> None:
        path = licence_root / tampered
        path.write_bytes(path.read_bytes() + b"\n")
        found = release_policy_module().licence_errors(licence_root)
        assert len(found) == 1
        assert found[0].startswith(f"{tampered}: sha256 ")

    def test_missing_provenance_is_rejected(self, licence_root: Path) -> None:
        (licence_root / "licenses" / "PROVENANCE.json").unlink()
        found = release_policy_module().licence_errors(licence_root)
        assert found == ["licenses/PROVENANCE.json: missing (required from phase legal_approved)"]

    def test_missing_root_licence_copy_is_rejected(self, licence_root: Path) -> None:
        (licence_root / "LICENSE-DOCS").unlink()
        found = release_policy_module().licence_errors(licence_root)
        assert len(found) == 1
        assert found[0].startswith("LICENSE-DOCS: missing")

    def test_validator_is_independent_of_cwd(self, tmp_path) -> None:
        elsewhere = tmp_path / "elsewhere"
        elsewhere.mkdir()
        result = subprocess.run(
            [sys.executable, str(VALIDATOR_PATH), str(POLICY_PATH)],
            capture_output=True,
            text=True,
            cwd=elsewhere,
        )
        assert result.returncode == 0, result.stderr
