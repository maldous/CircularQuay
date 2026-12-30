"""Validate pinned Sonar measure shapes without inventing unavailable evidence."""

from __future__ import annotations

import json
import os
import re
import stat
import sys
from decimal import Decimal
from typing import Any, NamedTuple

MAX_INPUT_BYTES = 64 << 10
MAX_BREAKDOWN_BYTES = 8 << 20
PERCENT = re.compile(r"(?:0|[1-9][0-9]*)(?:\.[0-9]+)?")
COUNT = re.compile(r"0|[1-9][0-9]*")
SOURCE_ID = re.compile(r"[0-9a-f]{40}")
ANALYSIS_ID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
INVALID_EVIDENCE = "sonar-metric-evidence-invalid"
ARGUMENT_STAGE = "sonar-metric-stage-arguments-refused"
READ_STAGE = "sonar-metric-stage-read-refused"
SCHEMA_STAGE = "sonar-metric-stage-schema-refused"
OPTIONAL_COUNTS = frozenset({"violations", "security_hotspots"})
REQUIRED_METRICS = frozenset({
    "coverage", "new_coverage", "duplicated_lines_density", "new_duplicated_lines_density",
})
ALLOWED_METRICS = REQUIRED_METRICS | OPTIONAL_COUNTS

# SonarSource/sonarqube 26.10.0.133078, MeasureDtoToWsMeasure, writes
# new_* measures as PeriodValue. No baseline or applicability is inferred here.


class InvalidEvidence(ValueError):
    """The bounded response does not satisfy the pinned measure contract."""


class Family(NamedTuple):
    """One unchanged overall-and-new-code threshold and its fixed diagnostics."""

    metrics: tuple[str, str]
    expected: Decimal
    missing: str
    invalid: str
    failed: str


FAMILIES = (
    Family(("coverage", "new_coverage"), Decimal(100),
           "sonar-coverage-evidence-missing", "sonar-coverage-evidence-invalid", "sonar-coverage-not-100"),
    Family(("duplicated_lines_density", "new_duplicated_lines_density"), Decimal(0),
           "sonar-duplication-evidence-missing", "sonar-duplication-evidence-invalid", "sonar-duplication-not-zero"),
)
EVIDENCE_FAILURES = frozenset({INVALID_EVIDENCE}) | frozenset(
    code for family in FAMILIES for code in (family.missing, family.invalid)
)


def require(condition: bool) -> None:
    """Refuse malformed evidence without echoing any supplied field or value."""
    if not condition:
        raise InvalidEvidence(INVALID_EVIDENCE)


def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject duplicate JSON members rather than accepting a last-writer value."""
    result: dict[str, Any] = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def reject_constant(_value: str) -> None:
    """Reject JSON extensions such as NaN and Infinity."""
    raise InvalidEvidence(INVALID_EVIDENCE)


def metric_index(document: Any) -> dict[str, dict[str, Any]]:
    """Bind only the six requested, unique metric identities to project cq."""
    require(isinstance(document, dict))
    component = document.get("component")
    require(isinstance(component, dict) and component.get("key") == "cq")
    measures = component.get("measures")
    require(isinstance(measures, list) and len(measures) <= len(ALLOWED_METRICS))
    result: dict[str, dict[str, Any]] = {}
    for measure in measures:
        require(isinstance(measure, dict))
        name = measure.get("metric")
        require(isinstance(name, str) and name in ALLOWED_METRICS and name not in result)
        if name in OPTIONAL_COUNTS:
            validate_count(measure)
        result[name] = measure
    return result


def validate_count(measure: dict[str, Any]) -> None:
    """Validate optional count shape without replacing the separate issue gates."""
    require("period" not in measure)
    exact_count(measure.get("value"))


def exact_count(value: Any) -> int:
    require(isinstance(value, str))
    require(len(value) <= 32 and COUNT.fullmatch(value) is not None)
    return int(value)


def percentage(measure: dict[str, Any], on_new_code: bool) -> Decimal:
    """Read current value or pinned new-code period.value, never a fallback."""
    if on_new_code:
        require("value" not in measure)
        period = measure.get("period")
        require(isinstance(period, dict))
        require("index" not in period or type(period["index"]) is int and period["index"] == 1)
        value = period.get("value")
    else:
        require("period" not in measure)
        value = measure.get("value")
    require(isinstance(value, str))
    require(len(value) <= 32 and PERCENT.fullmatch(value) is not None)
    number = Decimal(value)
    require(Decimal(0) <= number <= Decimal(100))
    return number


def family_failure(measures: dict[str, dict[str, Any]], family: Family) -> str | None:
    """Keep unavailable or invalid evidence distinct from a measured failure."""
    if any(name not in measures for name in family.metrics):
        return family.missing
    try:
        values = [percentage(measures[name], name.startswith("new_")) for name in family.metrics]
    except InvalidEvidence:
        return family.invalid
    if any(value != family.expected for value in values):
        return family.failed
    return None


def decode_evidence(data: bytes, maximum: int) -> Any:
    require(isinstance(data, bytes) and 0 < len(data) <= maximum)
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=reject_constant)


def coverage_breakdown(data: bytes) -> dict[str, Any]:
    """Admit only the complete project/file receipt from the fenced readback."""
    document = decode_evidence(data, MAX_BREAKDOWN_BYTES)
    require(isinstance(document, dict))
    require(document.get("schema") == "cq-sonar-coverage-breakdown/1" and document.get("status") == "complete")
    for name, pattern in (("revision", SOURCE_ID), ("tree", SOURCE_ID), ("analysis_id", ANALYSIS_ID)):
        value = document.get(name)
        require(isinstance(value, str) and pattern.fullmatch(value) is not None)
    total = document.get("indexed_files")
    files = document.get("files")
    require(type(total) is int and 1 <= total <= 4000 and isinstance(files, list) and len(files) == total)
    require(type(document.get("public_tracked_files")) is int and document["public_tracked_files"] == total)
    require(type(document.get("untracked_indexed_files")) is int and document["untracked_indexed_files"] == 0)
    require(type(document.get("pages")) is int and document["pages"] == (total + 499) // 500)
    require(isinstance(document.get("project"), dict))
    return document


def exact_coverage_counts(values: dict[str, Any], prefix: str) -> tuple[int, int, int, int] | None:
    required = tuple(values.get(prefix + name) for name in (
        "lines_to_cover", "uncovered_lines", "conditions_to_cover",
    ))
    if any(value is None for value in required):
        return None
    lines, missed_lines, conditions = map(exact_count, required)
    uncovered_conditions = values.get(prefix + "uncovered_conditions")
    if uncovered_conditions is None and conditions != 0:
        return None
    missed_conditions = 0 if uncovered_conditions is None else exact_count(uncovered_conditions)
    require(missed_lines <= lines and missed_conditions <= conditions)
    return lines, missed_lines, conditions, missed_conditions


def new_file_counts(files: list[Any]) -> tuple[int, ...] | None:
    """Sum each exact new-code counter without converting absent scopes to zero."""
    totals = [0, 0, 0, 0]
    for file in files:
        require(isinstance(file, dict) and isinstance(file.get("measures"), dict))
        counts = exact_coverage_counts(file["measures"], "new_")
        if counts is None:
            return None
        for index, count in enumerate(counts):
            totals[index] += count
    return tuple(totals)


def exact_coverage_failure(
    data: bytes | None, measures: dict[str, dict[str, Any]], family: Family,
) -> str | None:
    if data is None:
        return family.missing
    try:
        document = coverage_breakdown(data)
        project = document["project"]
        overall = exact_coverage_counts(project, "")
        new_code = exact_coverage_counts(project, "new_")
        if overall is None or new_code is None or any(project.get(name) is None for name in family.metrics):
            return family.missing
        for name in family.metrics:
            require(percentage({"value": project[name]}, False) == percentage(measures[name], name.startswith("new_")))
        lines, missed_lines, conditions, missed_conditions = overall
        total, missed = lines + conditions, missed_lines + missed_conditions
        new_lines, new_missed_lines, new_conditions, new_missed_conditions = new_code
        require(total > 0 and new_lines + new_conditions > 0)
        weighted = document.get("weighted_counts")
        require(isinstance(weighted, dict) and type(weighted.get("total")) is int and type(weighted.get("covered")) is int)
        require(weighted["total"] == total and weighted["covered"] == total - missed)
        file_counts = new_file_counts(document["files"])
        if file_counts is None:
            return family.missing
        require(file_counts == new_code)
    except (ValueError, RecursionError):
        return family.invalid
    return family.failed if missed or new_missed_lines or new_missed_conditions else None


def evaluate_metrics(data: bytes, breakdown: bytes | None) -> tuple[str, ...]:
    """Return fixed failure codes for the strict percentages and exact coverage."""
    try:
        measures = metric_index(decode_evidence(data, MAX_INPUT_BYTES))
    except (ValueError, RecursionError):
        return (INVALID_EVIDENCE,)
    coverage, duplication = FAMILIES
    coverage_failure = family_failure(measures, coverage) or exact_coverage_failure(breakdown, measures, coverage)
    failures = (coverage_failure, family_failure(measures, duplication))
    return tuple(code for code in failures if code is not None)


def read_evidence(path: str, maximum: int = MAX_INPUT_BYTES) -> bytes:
    """Read one bounded regular Linux workflow file without following its final link."""
    descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as stream:
        before = os.fstat(stream.fileno())
        require(stat.S_ISREG(before.st_mode) and 0 < before.st_size <= maximum)
        data = stream.read(maximum + 1)
        after = os.fstat(stream.fileno())
        require(len(data) == before.st_size and len(data) <= maximum)
        require((before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns))
    return data


def main(arguments: list[str] | None = None) -> int:
    """Exit 0 for a strict pass, 1 for measured failure, 2 for unavailable evidence."""
    arguments = sys.argv[1:] if arguments is None else arguments
    failures = (INVALID_EVIDENCE,)
    stage = ARGUMENT_STAGE
    if len(arguments) == 2:
        stage = READ_STAGE
        try:
            data = read_evidence(arguments[0])
            stage = SCHEMA_STAGE
            try:
                breakdown = read_evidence(arguments[1], MAX_BREAKDOWN_BYTES)
            except (OSError, ValueError):
                breakdown = None
            failures = evaluate_metrics(data, breakdown)
        except (OSError, ValueError):
            failures = (INVALID_EVIDENCE,)
    for code in failures:
        print(code)
    # The original generic failure and exit remain mandatory. This fixed label
    # reports only the last attempted boundary, never an error, value or path.
    if failures == (INVALID_EVIDENCE,):
        print(stage)
    if any(code in EVIDENCE_FAILURES for code in failures):
        return 2
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
