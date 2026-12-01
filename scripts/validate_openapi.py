#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.13.9"
# dependencies = [
#     "PyYAML==6.0.3",
# ]
# ///

# ─── How to run ───
# 1. Install uv 0.9.7 (if not installed):
#      curl -LsSf https://astral.sh/uv/install.sh | sh
# 2. Run directly (no venv, no pip install needed):
#      uv run scripts/validate_openapi.py
# 3. Or make executable and run:
#      chmod +x scripts/validate_openapi.py && ./scripts/validate_openapi.py
# ──────────────────

from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import yaml

type Scalar = bool | float | int | str | None
type YamlValue = Scalar | list[YamlValue] | dict[str, YamlValue]
type YamlObject = dict[str, YamlValue]

ROOT: Final = Path(__file__).resolve().parents[1]
OPENAPI_PATH: Final = ROOT / "openapi.yaml"
SCHEMA_PATH: Final = ROOT / "schema" / "mbras.schema.json"
APPROVED_SCHEMA_REF_ROOT: Final = "./schema/mbras.schema.json#/$defs/"
COMPONENT_REF_ROOT: Final = "#/components/"
REQUIRED_PATHS: Final = frozenset(
    (
        "/units/{unit_id}",
        "/properties/{property_id}",
        "/listings/{listing_id}",
        "/properties/{property_id}/exposure-policy",
        "/conformance/cases",
    )
)
# Normative write/read operations that the v0.2 contract must keep exposing.
REQUIRED_OPERATIONS: Final = frozenset(
    (
        ("get", "/units/{unit_id}/public"),
        ("get", "/properties/{property_id}/public"),
        ("post", "/privacy/sharing-decisions"),
        ("post", "/privacy/sharing-events"),
        ("post", "/privacy/dsar-propagations"),
    )
)
# Business-key conflicts that the DDL enforces with UNIQUE constraints.
REQUIRED_CONFLICT_RESPONSES: Final = frozenset(
    (
        ("post", "/privacy/sharing-events"),
        ("post", "/privacy/dsar-propagations"),
    )
)
# Every secured operation must declare the secured error surface; parameterized
# operations must additionally declare 400 (path-parameter validation)
# and 404 (missing resource).
SECURITY_RESPONSES: Final = frozenset(("401", "403"))
PARAMETERIZED_RESPONSES: Final = frozenset(("400", "404"))
# src/api/server.ts parseJsonBody: missing/malformed body -> 400, body over
# MAX_JSON_BODY_BYTES -> 413. Every operational POST reads a JSON body.
OPERATIONAL_BODY_RESPONSES: Final = frozenset(("400", "413"))
# Fields of the operational error envelope actually emitted by sendError().
OPERATIONAL_ERROR_FIELDS: Final = frozenset(("success", "error", "code", "error_id"))
PATH_TEMPLATE: Final = re.compile(r"\{([^{}]+)\}")
HTTP_METHODS: Final = ("get", "post", "put", "patch", "delete")
SUCCESS_STATUSES: Final = {
    "get": frozenset(("200",)),
    "post": frozenset(("200", "201", "202")),
    "put": frozenset(("200", "204")),
    "patch": frozenset(("200", "204")),
    "delete": frozenset(("200", "204")),
}
# Two surfaces, kept apart on purpose: the normative v0.2 resource contract and
# the operational routes actually served by src/api/server.ts.
SURFACE_NORMATIVE: Final = "normative"
SURFACE_OPERATIONAL: Final = "operational-reference"
OPERATIONAL_PREFIX: Final = "/api/v1/"
OPERATIONAL_PUBLIC_PATHS: Final = frozenset(("/health",))
SERVER_PATH: Final = ROOT / "src" / "api" / "server.ts"
SERVER_ROUTE: Final = re.compile(
    r'(?:(?:url\.)?pathname === "(?P<path1>/[^"]*)" && method === "(?P<method1>[A-Z]+)")'
    r'|(?:\["(?P<method2>[A-Z]+) (?P<path2>/[^"]*)",\s*handle)'
)
EXPECTED_LICENSE: Final = "Apache-2.0"


@dataclass(frozen=True, slots=True)
class CheckFailure:
    path: Path
    message: str


@dataclass(frozen=True, slots=True)
class ShapeError(Exception):
    location: str
    expected: str

    def __str__(self) -> str:
        return f"{self.location}: expected {self.expected}"


def normalize(value, location: str) -> YamlValue:
    if value is None:
        return None
    if isinstance(value, bool | int | float | str):
        return value
    if isinstance(value, list):
        return [normalize(item, f"{location}[]") for item in value]
    if isinstance(value, dict):
        normalized: YamlObject = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise ShapeError(location=location, expected="string keys")
            normalized[key] = normalize(item, f"{location}.{key}")
        return normalized
    raise ShapeError(location=location, expected="YAML scalar, array, or object")


def load_yaml(path: Path) -> YamlValue:
    try:
        loaded = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise ShapeError(location=str(path), expected=f"valid YAML ({exc})") from exc
    return normalize(loaded, str(path))


def load_json(path: Path) -> YamlValue:
    return normalize(json.loads(path.read_text(encoding="utf-8")), str(path))


def as_object(value: YamlValue | None, location: str) -> YamlObject:
    if isinstance(value, dict):
        return value
    raise ShapeError(location=location, expected="object")


def as_string(value: YamlValue | None, location: str) -> str:
    if isinstance(value, str):
        return value
    raise ShapeError(location=location, expected="string")


def references(value: YamlValue) -> list[str]:
    refs: list[str] = []
    if isinstance(value, dict):
        ref = value.get("$ref")
        if isinstance(ref, str):
            refs.append(ref)
        for child in value.values():
            refs.extend(references(child))
    if isinstance(value, list):
        for child in value:
            refs.extend(references(child))
    return refs


def validate_ref(ref: str, spec: YamlObject, canonical_schema: YamlObject) -> str | None:
    if ref.startswith(APPROVED_SCHEMA_REF_ROOT):
        defs = as_object(canonical_schema.get("$defs"), "schema.$defs")
        target = ref.removeprefix(APPROVED_SCHEMA_REF_ROOT)
        if target not in defs:
            return f"missing JSON Schema definition {target!r}"
        return None
    if ref.startswith(COMPONENT_REF_ROOT):
        components = as_object(spec.get("components"), "components")
        section_name, _, target = ref.removeprefix(COMPONENT_REF_ROOT).partition("/")
        section = as_object(components.get(section_name), f"components.{section_name}")
        if target not in section:
            return f"missing OpenAPI component {section_name}/{target}"
        return None
    return f"external ref does not use approved root {APPROVED_SCHEMA_REF_ROOT!r}"


def components_section(spec: YamlObject, name: str) -> YamlObject:
    return as_object(as_object(spec.get("components"), "components").get(name), f"components.{name}")


def resolve_parameter(param: YamlValue, spec: YamlObject, location: str) -> YamlObject:
    param_obj = as_object(param, location)
    ref = param_obj.get("$ref")
    if isinstance(ref, str) and ref.startswith("#/components/parameters/"):
        return as_object(
            components_section(spec, "parameters").get(ref.removeprefix("#/components/parameters/")),
            ref,
        )
    return param_obj


def validate_security_scheme(spec: YamlObject) -> list[CheckFailure]:
    failures: list[CheckFailure] = []
    try:
        schemes = components_section(spec, "securitySchemes")
    except ShapeError:
        return [CheckFailure(OPENAPI_PATH, "components.securitySchemes missing")]
    bearer = schemes.get("bearerAuth")
    if not isinstance(bearer, dict) or bearer.get("type") != "http" or bearer.get("scheme") != "bearer":
        failures.append(CheckFailure(OPENAPI_PATH, "bearerAuth security scheme must be type=http scheme=bearer"))
    global_security = spec.get("security")
    if not (
        isinstance(global_security, list)
        and any(isinstance(entry, dict) and "bearerAuth" in entry for entry in global_security)
    ):
        failures.append(CheckFailure(OPENAPI_PATH, "global security must require bearerAuth"))
    return failures


def validate_error_fixtures(spec: YamlObject) -> list[CheckFailure]:
    failures: list[CheckFailure] = []
    try:
        examples = components_section(spec, "examples")
    except ShapeError:
        return [CheckFailure(OPENAPI_PATH, "components.examples missing (auth/policy fixtures required)")]
    expected_fixtures = {
        "MissingAuthError": "unauthorized",
        "PolicyDeniedError": "policy_denied",
        "InvalidPathParameterError": "invalid_path_parameter",
    }
    for fixture_name, expected_code in expected_fixtures.items():
        fixture = examples.get(fixture_name)
        if not isinstance(fixture, dict):
            failures.append(CheckFailure(OPENAPI_PATH, f"missing error fixture components.examples.{fixture_name}"))
            continue
        value = fixture.get("value")
        if not (isinstance(value, dict) and value.get("code") == expected_code and isinstance(value.get("message"), str)):
            failures.append(
                CheckFailure(
                    OPENAPI_PATH,
                    f"fixture {fixture_name} must be an Error payload with code={expected_code!r}",
                )
            )
    return failures


def validate_path_parameters(
    path_name: str, operation_obj: YamlObject, spec: YamlObject, method: str = "get"
) -> list[CheckFailure]:
    failures: list[CheckFailure] = []
    label = method.upper()
    template_names = PATH_TEMPLATE.findall(path_name)
    parameters = operation_obj.get("parameters")
    declared: dict[str, YamlObject] = {}
    if isinstance(parameters, list):
        for index, param in enumerate(parameters):
            resolved = resolve_parameter(param, spec, f"paths.{path_name}.{method}.parameters[{index}]")
            if resolved.get("in") == "path":
                declared[as_string(resolved.get("name"), f"{path_name} parameter name")] = resolved
    for template_name in template_names:
        resolved = declared.get(template_name)
        if resolved is None:
            failures.append(CheckFailure(OPENAPI_PATH, f"{path_name} {label} missing path parameter {template_name!r}"))
            continue
        if resolved.get("required") is not True:
            failures.append(CheckFailure(OPENAPI_PATH, f"{path_name} path parameter {template_name!r} must be required"))
        schema = resolved.get("schema")
        if not (isinstance(schema, dict) and schema.get("type") == "string" and schema.get("format") == "uuid"):
            failures.append(
                CheckFailure(
                    OPENAPI_PATH,
                    f"{path_name} path parameter {template_name!r} must validate as string/uuid",
                )
            )
    for declared_name in declared:
        if declared_name not in template_names:
            failures.append(
                CheckFailure(OPENAPI_PATH, f"{path_name} declares unknown path parameter {declared_name!r}")
            )
    return failures


def iter_operations(spec: YamlObject) -> list[tuple[str, str, YamlObject]]:
    """Every (method, path, operation) declared in the spec, in document order."""
    paths = as_object(spec.get("paths"), "paths")
    operations: list[tuple[str, str, YamlObject]] = []
    for path_name, path_item in paths.items():
        path_obj = as_object(path_item, f"paths.{path_name}")
        for method in HTTP_METHODS:
            operation = path_obj.get(method)
            if operation is not None:
                operations.append((method, path_name, as_object(operation, f"paths.{path_name}.{method}")))
    return operations


def is_secured(operation_obj: YamlObject, spec: YamlObject) -> bool:
    """An explicit `security: []` opts the operation out of the global scheme."""
    security = operation_obj.get("security", spec.get("security"))
    return isinstance(security, list) and len(security) > 0


def validate_request_body(method: str, path_name: str, operation_obj: YamlObject) -> list[CheckFailure]:
    label = f"{path_name} {method.upper()}"
    body = operation_obj.get("requestBody")
    if not isinstance(body, dict):
        return [CheckFailure(OPENAPI_PATH, f"{label} missing requestBody")]
    failures: list[CheckFailure] = []
    if body.get("required") is not True:
        failures.append(CheckFailure(OPENAPI_PATH, f"{label} requestBody must be required"))
    content = body.get("content")
    json_body = content.get("application/json") if isinstance(content, dict) else None
    if not (isinstance(json_body, dict) and isinstance(json_body.get("schema"), dict)):
        failures.append(CheckFailure(OPENAPI_PATH, f"{label} requestBody must declare an application/json schema"))
    return failures


def validate_surface(method: str, path_name: str, operation_obj: YamlObject) -> list[CheckFailure]:
    label = f"{path_name} {method.upper()}"
    surface = operation_obj.get("x-pibras-surface")
    operational_path = path_name.startswith(OPERATIONAL_PREFIX) or path_name in OPERATIONAL_PUBLIC_PATHS
    if surface == SURFACE_NORMATIVE and operational_path:
        return [CheckFailure(OPENAPI_PATH, f"{label} is normative but lives on the operational surface")]
    if surface == SURFACE_OPERATIONAL and not operational_path:
        return [CheckFailure(OPENAPI_PATH, f"{label} is operational-reference but outside {OPERATIONAL_PREFIX}* or /health")]
    if surface not in (SURFACE_NORMATIVE, SURFACE_OPERATIONAL):
        return [CheckFailure(OPENAPI_PATH, f"{label} must declare x-pibras-surface ({SURFACE_NORMATIVE} | {SURFACE_OPERATIONAL})")]
    return []


def validate_operation(method: str, path_name: str, operation_obj: YamlObject, spec: YamlObject) -> list[CheckFailure]:
    label = f"{path_name} {method.upper()}"
    failures: list[CheckFailure] = []
    if operation_obj.get("operationId") is None:
        failures.append(CheckFailure(OPENAPI_PATH, f"{label} missing operationId"))
    failures.extend(validate_surface(method, path_name, operation_obj))
    responses = as_object(operation_obj.get("responses"), f"paths.{path_name}.{method}.responses")
    if not SUCCESS_STATUSES[method] & responses.keys():
        expected = "/".join(sorted(SUCCESS_STATUSES[method]))
        failures.append(CheckFailure(OPENAPI_PATH, f"{label} missing success response ({expected})"))
    required_statuses: set[str] = set()
    if is_secured(operation_obj, spec):
        required_statuses |= set(SECURITY_RESPONSES)
    surface = operation_obj.get("x-pibras-surface")
    if PATH_TEMPLATE.search(path_name):
        required_statuses |= set(PARAMETERIZED_RESPONSES)
    if method != "get":
        failures.extend(validate_request_body(method, path_name, operation_obj))
        if surface == SURFACE_NORMATIVE:
            required_statuses.add("400")
    if method == "post" and surface == SURFACE_OPERATIONAL:
        required_statuses |= set(OPERATIONAL_BODY_RESPONSES)
    for status in sorted(required_statuses - responses.keys()):
        failures.append(CheckFailure(OPENAPI_PATH, f"{label} missing {status} response"))
    failures.extend(validate_path_parameters(path_name, operation_obj, spec, method))
    return failures


def validate_operations(spec: YamlObject) -> list[CheckFailure]:
    paths = as_object(spec.get("paths"), "paths")
    failures: list[CheckFailure] = []
    missing_paths = REQUIRED_PATHS - paths.keys()
    for missing in sorted(missing_paths):
        failures.append(CheckFailure(OPENAPI_PATH, f"missing required path {missing}"))
    operations = iter_operations(spec)
    declared = {(method, path_name): operation for method, path_name, operation in operations}
    for method, path_name in sorted(REQUIRED_OPERATIONS - declared.keys()):
        failures.append(CheckFailure(OPENAPI_PATH, f"missing required operation {method.upper()} {path_name}"))
    for key in sorted(REQUIRED_CONFLICT_RESPONSES & declared.keys()):
        responses = as_object(declared[key].get("responses"), f"paths.{key[1]}.{key[0]}.responses")
        if "409" not in responses:
            failures.append(CheckFailure(OPENAPI_PATH, f"{key[1]} {key[0].upper()} missing 409 response"))
    seen_ids: dict[str, str] = {}
    for method, path_name, operation_obj in operations:
        failures.extend(validate_operation(method, path_name, operation_obj, spec))
        operation_id = operation_obj.get("operationId")
        if isinstance(operation_id, str):
            if operation_id in seen_ids:
                failures.append(
                    CheckFailure(OPENAPI_PATH, f"operationId {operation_id!r} reused by {path_name} and {seen_ids[operation_id]}")
                )
            seen_ids[operation_id] = path_name
    return failures


def validate_server_routes(spec: YamlObject) -> list[CheckFailure]:
    """Every route served by src/api/server.ts must be documented as operational-reference.

    A static cross-check: the reference server and the spec can no longer
    drift apart silently (the original gap was zero routes in common).
    """
    if not SERVER_PATH.is_file():
        return [CheckFailure(OPENAPI_PATH, f"reference server not found at {SERVER_PATH.relative_to(ROOT)}")]
    served = {
        (
            (match.group("method1") or match.group("method2")).lower(),
            match.group("path1") or match.group("path2"),
        )
        for match in SERVER_ROUTE.finditer(SERVER_PATH.read_text(encoding="utf-8"))
    }
    if not served:
        return [CheckFailure(OPENAPI_PATH, "no routes recognised in src/api/server.ts; update SERVER_ROUTE")]
    declared = {(method, path_name): operation for method, path_name, operation in iter_operations(spec)}
    failures: list[CheckFailure] = []
    for method, path_name in sorted(served):
        operation = declared.get((method, path_name))
        if operation is None:
            failures.append(CheckFailure(OPENAPI_PATH, f"server route {method.upper()} {path_name} is not documented"))
        elif operation.get("x-pibras-surface") != SURFACE_OPERATIONAL:
            failures.append(CheckFailure(OPENAPI_PATH, f"server route {method.upper()} {path_name} must be x-pibras-surface: {SURFACE_OPERATIONAL}"))
    for (method, path_name), operation in sorted(declared.items()):
        if operation.get("x-pibras-surface") == SURFACE_OPERATIONAL and (method, path_name) not in served:
            failures.append(CheckFailure(OPENAPI_PATH, f"operational route {method.upper()} {path_name} is documented but not served"))
    return failures


def validate_info(spec: YamlObject, canonical_schema: YamlObject) -> list[CheckFailure]:
    """One standard version across artifacts, and an explicit code licence."""
    info = as_object(spec.get("info"), "info")
    failures: list[CheckFailure] = []
    schema_version = canonical_schema.get("version")
    if info.get("version") != schema_version:
        failures.append(
            CheckFailure(OPENAPI_PATH, f"info.version {info.get('version')!r} differs from schema version {schema_version!r}")
        )
    license_obj = info.get("license")
    if not (isinstance(license_obj, dict) and license_obj.get("identifier") == EXPECTED_LICENSE):
        failures.append(CheckFailure(OPENAPI_PATH, f"info.license.identifier must be {EXPECTED_LICENSE!r}"))
    return failures


def validate_operational_error(spec: YamlObject) -> list[CheckFailure]:
    """OperationalError must declare every field the reference server emits."""
    schemas = components_section(spec, "schemas")
    error = schemas.get("OperationalError")
    if not isinstance(error, dict):
        return [CheckFailure(OPENAPI_PATH, "components.schemas.OperationalError missing")]
    properties = error.get("properties")
    declared = set(properties) if isinstance(properties, dict) else set()
    return [
        CheckFailure(OPENAPI_PATH, f"OperationalError must declare {name!r} (emitted by src/api/server.ts)")
        for name in sorted(OPERATIONAL_ERROR_FIELDS - declared)
    ]


def validate_policy_decision(spec: YamlObject) -> list[CheckFailure]:
    """Sharing decisions must speak the full PolicyDecision vocabulary."""
    schemas = components_section(spec, "schemas")
    response = schemas.get("SharingDecisionResponse")
    if not isinstance(response, dict):
        return [CheckFailure(OPENAPI_PATH, "components.schemas.SharingDecisionResponse missing")]
    properties = as_object(response.get("properties"), "SharingDecisionResponse.properties")
    decision = properties.get("decision")
    failures: list[CheckFailure] = []
    if not (isinstance(decision, dict) and decision.get("$ref") == "#/components/schemas/PolicyDecision"):
        failures.append(CheckFailure(OPENAPI_PATH, "SharingDecisionResponse.decision must reference PolicyDecision"))
    required = response.get("required")
    if not (isinstance(required, list) and "applied_rule_ids" in required):
        failures.append(CheckFailure(OPENAPI_PATH, "SharingDecisionResponse must require applied_rule_ids"))
    return failures


def validate_openapi() -> list[CheckFailure]:
    spec = as_object(load_yaml(OPENAPI_PATH), "openapi")
    canonical_schema = as_object(load_json(SCHEMA_PATH), "schema")
    failures: list[CheckFailure] = []
    version = as_string(spec.get("openapi"), "openapi")
    if not version.startswith("3.1."):
        failures.append(CheckFailure(OPENAPI_PATH, f"OpenAPI version must be 3.1.x, got {version}"))
    failures.extend(validate_info(spec, canonical_schema))
    failures.extend(validate_security_scheme(spec))
    failures.extend(validate_error_fixtures(spec))
    failures.extend(validate_operations(spec))
    failures.extend(validate_server_routes(spec))
    failures.extend(validate_operational_error(spec))
    failures.extend(validate_policy_decision(spec))
    for ref in references(spec):
        ref_failure = validate_ref(ref, spec, canonical_schema)
        if ref_failure is not None:
            failures.append(CheckFailure(OPENAPI_PATH, f"{ref}: {ref_failure}"))
    return failures


def main() -> int:
    failures = validate_openapi()
    if not failures:
        print("PASS: OpenAPI contract validated")
        return 0
    for failure in failures:
        print(f"FAIL {failure.path.relative_to(ROOT)}: {failure.message}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
