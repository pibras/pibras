"""Release-policy gate tests.

The plan requires that `rfc_accepted` record an approval with an "immutable
review reference". That was not enforced by
schema/release-policy.schema.json: an rfc-gate entry with no reference
validated cleanly, so the governance gate was weaker than the documentation
describing it.

While the project has a single maintainer, the gate is one reviewable
approval — not a count of distinct approvers. These tests pin the documented
rule to the executable one.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = ROOT / "schema" / "release-policy.schema.json"
POLICY_PATH = ROOT / "governance" / "release-policy.yaml"


def schema() -> dict:
    return json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))


def validator() -> Draft202012Validator:
    return Draft202012Validator(
        schema(), format_checker=Draft202012Validator.FORMAT_CHECKER
    )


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


def run_validator(document: dict, tmp_path: Path) -> int:
    """Run the real validator CLI against a candidate policy."""
    import yaml

    policy_file = tmp_path / "release-policy.yaml"
    policy_file.write_text(yaml.safe_dump(document), encoding="utf-8")
    result = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "validate_release_policy.py"), str(policy_file)],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    return result.returncode


def errors(document: dict) -> list[str]:
    return [e.message for e in validator().iter_errors(document)]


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
        # The CLI must enforce the same gate as standalone schema validation.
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
            [sys.executable, str(ROOT / "scripts" / "validate_release_policy.py"), str(POLICY_PATH)],
            capture_output=True,
            text=True,
            cwd=ROOT,
        )
        assert result.returncode == 0, result.stderr or result.stdout

    def test_identity_phase_needs_only_one_identity_approval(self) -> None:
        policy = base_policy("identity", [identity_approval()])
        assert errors(policy) == []


# The documented phase order defines which approvals a release must retain.
PHASE_GATES = [
    ("identity", "identity"),
    ("rfc_accepted", "rfc"),
    ("legal_approved", "legal"),
    ("rc", "rc"),
    ("final", "final"),
]


def approvals_through(phase: str) -> list[dict]:
    approvals = []
    for phase_name, gate in PHASE_GATES:
        approvals.append({
            "gate": gate,
            "approver": "Ronaldo",
            "date": "2026-08-23",
            "review_reference": "https://github.com/pibras/pibras/pull/7#pullrequestreview-1",
        })
        if phase_name == phase:
            return approvals
    raise ValueError(phase)


@pytest.mark.parametrize("phase", [phase for phase, _ in PHASE_GATES])
def test_complete_approval_chain_is_accepted(phase: str, tmp_path: Path) -> None:
    policy = base_policy(phase, approvals_through(phase))
    assert errors(policy) == []
    assert run_validator(policy, tmp_path) == 0


@pytest.mark.parametrize(
    ("phase", "missing_gate"),
    [(phase, gate) for phase, _ in PHASE_GATES for gate in (a["gate"] for a in approvals_through(phase))],
)
def test_each_approval_in_the_chain_is_required(phase: str, missing_gate: str, tmp_path: Path) -> None:
    approvals = [a for a in approvals_through(phase) if a["gate"] != missing_gate]
    policy = base_policy(phase, approvals)
    assert errors(policy), f"{phase} must reject missing {missing_gate} approval"
    assert run_validator(policy, tmp_path) == 1


@pytest.mark.parametrize(
    ("phase", "gate"),
    [
        ("rfc_accepted", "rfc"),
        ("legal_approved", "rfc"),
        ("rc", "rfc"),
        ("final", "rfc"),
        ("rc", "rc"),
        ("final", "rc"),
        ("final", "final"),
    ],
)
@pytest.mark.parametrize("reference", [None, "", "   "])
def test_review_reference_must_belong_to_the_required_gate(
    phase: str, gate: str, reference: str | None, tmp_path: Path,
) -> None:
    approvals = approvals_through(phase)
    for approval in approvals:
        if approval["gate"] == gate:
            if reference is None:
                del approval["review_reference"]
            else:
                approval["review_reference"] = reference
    policy = base_policy(phase, approvals)
    assert errors(policy), f"{gate} must have its own nonblank review_reference"
    assert run_validator(policy, tmp_path) == 1


@pytest.mark.parametrize("bad_date", ["2026-99-99", "2026-13-01", "2026-00-10", "2026-02-30", "2026-02-29"])
def test_invalid_calendar_approval_date_is_rejected(bad_date: str, tmp_path: Path) -> None:
    approval = identity_approval()
    approval["date"] = bad_date
    policy = base_policy("identity", [approval])
    assert errors(policy), f"invalid calendar date {bad_date} must fail schema format check"
    assert run_validator(policy, tmp_path) == 1


@pytest.mark.parametrize("good_date", ["2026-07-10", "2024-02-29"])
def test_valid_calendar_approval_date_is_accepted(good_date: str, tmp_path: Path) -> None:
    approval = identity_approval()
    approval["date"] = good_date
    policy = base_policy("identity", [approval])
    assert errors(policy) == []
    assert run_validator(policy, tmp_path) == 0
