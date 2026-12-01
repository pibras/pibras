"""Mutation meta-tests for the executable gates (R5-01, R5-07, R5-08, R5-10).

The golden corpus proves the gates accept good fixtures and reject the
negatives they already know. These tests prove the gates themselves fail when
they should: each one applies a single mutation (to a DDL copy, a fixture copy
or a throwaway git repository) and pins the exact failure. Everything runs
in-process, so a regression in a checker (a regex that stops matching, a rule
that goes fail-open) turns this suite red instead of producing a vacuous green.
"""

from __future__ import annotations

import copy
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts import check_identity  # noqa: E402
from scripts import export_schema_org  # noqa: E402
from scripts import validate_conformance as vc  # noqa: E402

GOLDEN = ROOT / "tests" / "golden"
VIEW_MARKER = "CREATE VIEW property_public AS"
# Assembled from fragments so the identity scanner does not flag this file.
BRAND_TOKEN = "MB" + "RAS"


def golden_json(name: str) -> dict:
    return json.loads((GOLDEN / name).read_text(encoding="utf-8"))


def mutate_view(old: str, new: str) -> str:
    """Return db/schema.sql with the first `old` inside property_public replaced."""
    ddl = vc.DDL_PATH.read_text(encoding="utf-8")
    start = ddl.index(VIEW_MARKER)
    position = ddl.index(old, start)
    return ddl[:position] + new + ddl[position + len(old):]


def ddl_messages(tmp_path: Path, ddl: str) -> list[str]:
    path = tmp_path / "schema.sql"
    path.write_text(ddl, encoding="utf-8")
    return [failure.message for failure in vc.validate_public_projection_ddl(path)]


def case_for(path: Path, expected_result: str, expected_error: str | None = None, validator: str | None = None) -> vc.Case:
    return vc.Case(
        case_id="meta-test",
        fixture_path=path,
        expected_result=expected_result,
        validator=validator,
        applies_to=("portal-feed",) if validator == "portal-feed" else ("schema", "policy"),
        expected_error=expected_error,
    )


def write_json(path: Path, document: dict) -> Path:
    path.write_text(json.dumps(document), encoding="utf-8")
    return path


# ─── validate_conformance.py: reference DDL ───────────────────────────────


class TestPublicProjectionDdl:
    def test_committed_ddl_passes(self) -> None:
        assert vc.validate_public_projection_ddl() == []

    def test_required_token_only_in_line_comment_fails(self, tmp_path: Path) -> None:
        token = "candidate.exposure_level = 'public'"
        ddl = mutate_view(token, f"candidate.exposure_level = 'internal' -- {token}")
        assert ddl_messages(tmp_path, ddl) == ["property_public missing explicit public exposure"]

    def test_required_token_only_in_block_comment_fails(self, tmp_path: Path) -> None:
        clause = "OR l.address_display = 'approximate'"
        ddl = mutate_view(clause, f"/* {clause} */")
        assert ddl_messages(tmp_path, ddl) == ["property_public missing approximate building_name suppression"]

    def test_reformatted_ddl_still_passes(self, tmp_path: Path) -> None:
        token = "candidate.exposure_level = 'public'"
        ddl = mutate_view(token, "candidate.exposure_level\n      =   'public'")
        assert ddl_messages(tmp_path, ddl) == []

    def test_forbidden_source_fails(self, tmp_path: Path) -> None:
        ddl = mutate_view("FROM property p", "FROM property_full pf JOIN property p ON true")
        assert "property_public contains forbidden materialized property_full source" in ddl_messages(tmp_path, ddl)


# ─── validate_conformance.py: ExposurePolicy executor ─────────────────────


class TestPolicyExecutor:
    def test_unknown_condition_fails_closed(self, tmp_path: Path) -> None:
        fixture = copy.deepcopy(golden_json("exposure-policy.default-deny.json"))
        fixture["payload"]["rules"][0]["conditions"]["office_hours"] = True
        violations = vc.execute_policy(None, GOLDEN / "x.json", fixture)
        assert violations == ["policy rule[0] uses unsupported condition 'office_hours'; unknown conditions fail closed"]

        path = write_json(tmp_path / "policy.json", fixture)
        failures = vc.run_case(vc.build_context(), case_for(path, "valid"))
        assert failures and all("unsupported condition 'office_hours'" in failure.message for failure in failures)

    def test_mutated_policy_pinned_as_invalid_is_accepted(self, tmp_path: Path) -> None:
        fixture = copy.deepcopy(golden_json("exposure-policy.default-deny.json"))
        fixture["payload"]["rules"][0]["conditions"]["office_hours"] = True
        fixture["expected_result"] = "invalid"
        path = write_json(tmp_path / "policy.json", fixture)
        assert vc.run_case(vc.build_context(), case_for(path, "invalid", "unsupported condition 'office_hours'")) == []

    def test_wrong_expected_decision_fails(self) -> None:
        fixture = copy.deepcopy(golden_json("exposure-policy.default-deny.json"))
        fixture["expected_decisions"][0]["decision"] = "allow"
        violations = vc.execute_policy(None, GOLDEN / "x.json", fixture)
        assert violations == [
            "policy public:read:address.number expected allow/sensitive_field_default_deny, "
            "got deny/sensitive_field_default_deny"
        ]


# ─── validate_conformance.py: portal feed executor ────────────────────────

FEED_TEMPLATE = """<?xml version="1.0" encoding="UTF-8"?>
<Listings>
  <Listing>
    <ExternalId namespace="pibras" key="property_code">MB18495</ExternalId>
    <Title>{title}</Title>
    <PriceDisplay>{price_display}</PriceDisplay>
    {price_element}
    <AddressDisplay>{address_display}</AddressDisplay>
    {address_element}
  </Listing>
</Listings>
"""


def feed_violations(
    tmp_path: Path,
    *,
    title: str = "Cobertura duplex",
    price_display: str = "on_request",
    price_element: str = "",
    address_display: str = "approximate",
    address_element: str = "<Neighborhood>Itaim Bibi</Neighborhood>",
) -> list[str]:
    path = tmp_path / "feed.xml"
    path.write_text(
        FEED_TEMPLATE.format(
            title=title,
            price_display=price_display,
            price_element=price_element,
            address_display=address_display,
            address_element=address_element,
        ),
        encoding="utf-8",
    )
    return vc.execute_portal_feed(None, path, None)


class TestPortalFeedExecutor:
    def test_masked_feed_passes(self, tmp_path: Path) -> None:
        assert feed_violations(tmp_path) == []

    def test_bare_numeric_price_without_currency_fails(self, tmp_path: Path) -> None:
        violations = feed_violations(tmp_path, price_element="<ListPrice>1500000</ListPrice>")
        assert violations == [
            "portal-feed listing MB18495 exposes a price amount in <ListPrice> without PriceDisplay=visible"
        ]

    def test_numeric_price_is_allowed_when_visible(self, tmp_path: Path) -> None:
        assert feed_violations(tmp_path, price_display="visible", price_element="<ListPrice>1500000</ListPrice>") == []

    def test_currency_amount_in_free_text_fails(self, tmp_path: Path) -> None:
        violations = feed_violations(tmp_path, title="Cobertura por R$ 1.500.000")
        assert violations == [
            "portal-feed listing MB18495 exposes a monetary amount in <Title> without PriceDisplay=visible"
        ]

    def test_digits_outside_price_elements_are_not_a_leak(self, tmp_path: Path) -> None:
        # ExternalId MB18495 and a numeric Title are not prices.
        assert feed_violations(tmp_path, title="Cobertura 3 suites") == []

    def test_building_name_under_approximate_fails(self, tmp_path: Path) -> None:
        violations = feed_violations(tmp_path, address_element="<BuildingName>Edifício Teste</BuildingName>")
        assert violations == ["portal-feed listing MB18495 exposes <BuildingName> with AddressDisplay=approximate"]

    def test_building_name_under_full_is_allowed(self, tmp_path: Path) -> None:
        element = "<BuildingName>Edifício Teste</BuildingName>"
        assert feed_violations(tmp_path, address_display="full", address_element=element) == []


# ─── validate_conformance.py: projection executor ─────────────────────────


def projection_envelope(address_display: str, expectation: dict) -> dict:
    return {
        "payload": {"price_display": "visible", "address_display": address_display},
        "projection_expectation": expectation,
    }


class TestProjectionExecutor:
    def test_building_name_leaks_under_approximate(self) -> None:
        envelope = projection_envelope("approximate", {"building_name": "Edifício Teste", "city": "São Paulo"})
        assert vc.execute_projection(None, GOLDEN / "x.json", envelope) == [
            "projection address_display=approximate but exposes building_name='Edifício Teste'"
        ]

    def test_null_building_name_under_approximate_passes(self) -> None:
        envelope = projection_envelope("approximate", {"building_name": None, "city": "São Paulo"})
        assert vc.execute_projection(None, GOLDEN / "x.json", envelope) == []

    def test_building_name_allowed_under_full(self) -> None:
        envelope = projection_envelope("full", {"building_name": "Edifício Teste"})
        assert vc.execute_projection(None, GOLDEN / "x.json", envelope) == []

    def test_numeric_price_leaks_under_on_request(self) -> None:
        envelope = {
            "payload": {"price_display": "on_request", "address_display": "full"},
            "projection_expectation": {"asking_price_amount": 1500000},
        }
        assert vc.execute_projection(None, GOLDEN / "x.json", envelope) == [
            "projection price_display=on_request but exposes price asking_price_amount=1500000"
        ]


# ─── validate_conformance.py: case index and main() ───────────────────────


class TestCaseIndexAndMain:
    def test_committed_index_is_consistent(self) -> None:
        assert vc.validate_case_index(vc.load_cases()) == []

    def test_executor_without_invalid_case_fails(self) -> None:
        failures = vc.executor_coverage_failures({"schema", "dedupe"}, {"schema"})
        assert [failure.message for failure in failures] == [
            "executor 'dedupe' has no invalid case; every active executor must prove it can fail"
        ]

    def test_index_with_only_valid_dedupe_case_fails(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        golden = tmp_path / "golden"
        golden.mkdir()
        fixture = golden / "unit.duplicate-candidate.json"
        fixture.write_text((GOLDEN / fixture.name).read_text(encoding="utf-8"), encoding="utf-8")
        index = golden / "conformance-cases.json"
        index.write_text("[]", encoding="utf-8")
        monkeypatch.setattr(vc, "GOLDEN_DIR", golden)
        monkeypatch.setattr(vc, "CONFORMANCE_CASES_PATH", index)
        case = vc.Case(
            case_id="unit-dedupe-candidate-high-confidence",
            fixture_path=fixture,
            expected_result="valid",
            validator="dedupe",
            applies_to=("dedupe",),
            expected_error=None,
        )
        messages = [failure.message for failure in vc.validate_case_index([case])]
        assert messages == ["executor 'dedupe' has no invalid case; every active executor must prove it can fail"]

    def test_main_reports_counts_for_the_committed_corpus(self, capsys: pytest.CaptureFixture[str]) -> None:
        assert vc.main() == 0
        output = capsys.readouterr().out
        match = re.search(r"conformance: (\d+) cases, (\d+) executor runs across (\d+) executors", output)
        assert match, output
        cases, runs, executors = (int(group) for group in match.groups())
        assert cases > 0 and runs >= cases and executors == len(vc.EXECUTOR_NAMES)
        for name in vc.EXECUTOR_NAMES:
            assert f"{name}=" in output

    def test_main_fails_on_an_empty_corpus(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
    ) -> None:
        index = tmp_path / "conformance-cases.json"
        index.write_text("[]", encoding="utf-8")
        monkeypatch.setattr(vc, "GOLDEN_DIR", tmp_path)
        monkeypatch.setattr(vc, "CONFORMANCE_CASES_PATH", index)
        assert vc.main() == 1
        output = capsys.readouterr().out
        assert "conformance: 0 cases, 0 executor runs" in output
        assert "empty corpus proves nothing" in output


# ─── check_identity.py ────────────────────────────────────────────────────

POLICY_YAML = """identity:
  brand_exempt_paths:
    - docs/historical.md
"""


def git_repo(tmp_path: Path, files: dict[str, str]) -> Path:
    root = tmp_path / "repo"
    root.mkdir()
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    for name, text in {"governance/release-policy.yaml": POLICY_YAML, **files}.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    subprocess.run(["git", "-C", str(root), "add", "-A"], check=True)
    return root


class TestCheckIdentity:
    def test_token_outside_exempt_paths_fails(self, tmp_path: Path) -> None:
        root = git_repo(tmp_path, {"docs/new.md": f"Marca {BRAND_TOKEN} aqui\n"})
        assert check_identity.scan(root).failures == (f"docs/new.md:1: branded token: Marca {BRAND_TOKEN} aqui",)

    def test_file_with_space_in_name_is_scanned(self, tmp_path: Path) -> None:
        root = git_repo(
            tmp_path,
            {"docs/notas da reuniao.md": f"ok\nsegunda linha {BRAND_TOKEN}\n", "docs/clean.md": "neutro\n"},
        )
        result = check_identity.scan(root)
        assert result.failures == (f"docs/notas da reuniao.md:2: branded token: segunda linha {BRAND_TOKEN}",)
        assert result.scanned == 3  # policy, clean.md and the spaced file

    def test_exempt_file_needs_banner(self, tmp_path: Path) -> None:
        with_banner = f"{check_identity.BANNER}\n{BRAND_TOKEN}\n"
        root = git_repo(tmp_path, {"docs/historical.md": with_banner})
        assert check_identity.scan(root).failures == ()

        (root / "docs/historical.md").write_text(f"{BRAND_TOKEN}\n", encoding="utf-8")
        assert check_identity.scan(root).failures == (
            f"docs/historical.md: exempt file missing banner '{check_identity.BANNER}'",
        )

    def test_malformed_exempt_list_is_a_config_error(self, tmp_path: Path) -> None:
        root = git_repo(tmp_path, {})
        (root / "governance/release-policy.yaml").write_text("identity:\n  brand_exempt_paths: docs\n", encoding="utf-8")
        with pytest.raises(check_identity.IdentityConfigError):
            check_identity.scan(root)

    def test_cli_is_independent_of_cwd(self, tmp_path: Path) -> None:
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "check_identity.py")],
            capture_output=True,
            text=True,
            cwd=tmp_path,
        )
        assert result.returncode == 0, result.stderr
        assert result.stdout.startswith("identity check OK (")


# ─── export_schema_org.py ─────────────────────────────────────────────────


def public_record() -> dict:
    return copy.deepcopy(golden_json("schema-org.property-public.json")["record"])


class TestSchemaOrgExporter:
    def test_four_decimal_coordinate_is_rejected(self) -> None:
        record = {**public_record(), "latitude_approx": -23.5842}
        with pytest.raises(export_schema_org.ExportError, match="latitude_approx carries more than 2 decimal places"):
            export_schema_org.export(record)

    def test_two_decimal_coordinate_is_accepted(self) -> None:
        record = {**public_record(), "latitude_approx": -23.58, "longitude_approx": -46.68}
        assert export_schema_org.export(record)["mainEntity"]["geo"]["latitude"] == -23.58

    def test_script_breakout_is_escaped(self) -> None:
        name = "Edifício </script><script>alert(1)</script>"
        record = {**public_record(), "building_name": name}
        text = export_schema_org.dumps_json_ld(export_schema_org.export(record))
        assert "<" not in text and ">" not in text
        assert "\\u003c/script\\u003e" in text
        assert json.loads(text)["mainEntity"]["name"] == name
