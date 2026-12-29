"""Offline strict Sonar schema, threshold, privacy and bounded-input contracts."""

from __future__ import annotations

import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).parents[1] / "sonar_metric_contract.py"
SPEC = importlib.util.spec_from_file_location("sonar_metric_contract", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
METRICS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(METRICS)


def response() -> dict:
    """Return fabricated values in the pinned current and period-only shapes."""
    return {"component": {"key": "cq", "measures": [
        {"metric": "coverage", "value": "100.0"},
        {"metric": "new_coverage", "period": {"index": 1, "value": "100.0"}},
        {"metric": "duplicated_lines_density", "value": "0.0"},
        {"metric": "new_duplicated_lines_density", "period": {"index": 1, "value": "0.0"}},
        {"metric": "violations", "value": "0"},
        {"metric": "security_hotspots", "value": "0"},
    ]}}


def encoded(document: object) -> bytes:
    return json.dumps(document, separators=(",", ":")).encode("utf-8")


def breakdown() -> dict:
    """Use a complete synthetic readback with enough outcomes for rounding."""
    new_counts = {
        "new_lines_to_cover": "25000", "new_uncovered_lines": "0",
        "new_conditions_to_cover": "5000", "new_uncovered_conditions": "0",
    }
    return {
        "schema": "cq-sonar-coverage-breakdown/1", "status": "complete",
        "revision": "a" * 40, "tree": "b" * 40, "analysis_id": "00000000-0000-0000-0000-000000000001",
        "indexed_files": 1, "public_tracked_files": 1, "untracked_indexed_files": 0, "pages": 1,
        "files": [{"path": "synthetic.go", "blob": "c" * 40, "language": "go", "measures": dict(new_counts)}],
        "project": {
            "coverage": "100.0", "lines_to_cover": "30000", "uncovered_lines": "0",
            "conditions_to_cover": "10000", "uncovered_conditions": "0",
            "new_coverage": "100.0", **new_counts,
        },
        "weighted_counts": {"covered": 40000, "total": 40000},
    }


def write_breakdown(directory: Path) -> Path:
    path = directory / "coverage-breakdown.json"
    path.write_bytes(encoded(breakdown()))
    return path


class SonarMetricContracts(unittest.TestCase):
    def assert_codes(self, document: object, *codes: str) -> None:
        self.assertEqual(codes, METRICS.evaluate_metrics(encoded(document), encoded(breakdown())))

    def test_pinned_period_values_and_exact_thresholds_pass(self) -> None:
        document = response()
        original = copy.deepcopy(document)
        self.assert_codes(document)
        self.assertEqual(original, document)
        document["component"]["measures"][1]["period"].pop("index")
        document["component"]["measures"][3]["period"].pop("index")
        self.assert_codes(document)  # The shipped example permits an omitted index.
        document["component"]["measures"] = document["component"]["measures"][:4]
        self.assert_codes(document)  # Separate issue/hotspot gates remain separate.

    def test_each_current_and_new_threshold_is_mandatory(self) -> None:
        for index, value, code in [
            (0, "99.9", "sonar-coverage-not-100"),
            (1, "99.99", "sonar-coverage-not-100"),
            (2, "0.1", "sonar-duplication-not-zero"),
            (3, "0.01", "sonar-duplication-not-zero"),
        ]:
            with self.subTest(metric=index):
                document = response()
                self.set_percentage(document, index, value)
                self.assert_codes(document, code)
        document = response()
        document["component"]["measures"][0]["value"] = "73.9"
        document["component"]["measures"][2]["value"] = "1.0"
        self.assert_codes(document, "sonar-coverage-not-100", "sonar-duplication-not-zero")

    def test_rounded_percentages_cannot_hide_one_missed_outcome(self) -> None:
        primary = encoded(response())
        for name in ("uncovered_lines", "uncovered_conditions", "new_uncovered_lines", "new_uncovered_conditions"):
            with self.subTest(counter=name):
                receipt = breakdown()
                receipt["project"][name] = "1"
                if not name.startswith("new_"):
                    receipt["weighted_counts"]["covered"] -= 1
                else:
                    receipt["files"][0]["measures"][name] = "1"
                self.assertEqual(("sonar-coverage-not-100",), METRICS.evaluate_metrics(primary, encoded(receipt)))

    def test_condition_misses_are_optional_only_with_explicit_zero_denominator(self) -> None:
        primary = encoded(response())
        for prefix in ("", "new_"):
            with self.subTest(scope=prefix):
                receipt = breakdown()
                project = receipt["project"]
                del project[prefix + "uncovered_conditions"]
                self.assertEqual(("sonar-coverage-evidence-missing",), METRICS.evaluate_metrics(primary, encoded(receipt)))
                project[prefix + "conditions_to_cover"] = "0"
                if not prefix:
                    receipt["weighted_counts"] = {"covered": 30000, "total": 30000}
                else:
                    file_counts = receipt["files"][0]["measures"]
                    file_counts["new_conditions_to_cover"] = "0"
                    del file_counts["new_uncovered_conditions"]
                self.assertEqual((), METRICS.evaluate_metrics(primary, encoded(receipt)))
                del project[prefix + "conditions_to_cover"]
                self.assertEqual(("sonar-coverage-evidence-missing",), METRICS.evaluate_metrics(primary, encoded(receipt)))

    def test_new_project_counts_match_each_file_counter_sum(self) -> None:
        primary = encoded(response())
        receipt = breakdown()
        first = receipt["files"][0]
        second = copy.deepcopy(first)
        second["path"] = "other.go"
        first["measures"].update(new_lines_to_cover="24000", new_conditions_to_cover="4000")
        second["measures"].update(new_lines_to_cover="1000", new_conditions_to_cover="1000")
        receipt["files"].append(second)
        receipt["indexed_files"] = receipt["public_tracked_files"] = 2
        self.assertEqual((), METRICS.evaluate_metrics(primary, encoded(receipt)))
        for counter in ("new_lines_to_cover", "new_uncovered_lines", "new_conditions_to_cover", "new_uncovered_conditions"):
            with self.subTest(counter=counter):
                incorrect = copy.deepcopy(receipt)
                values = incorrect["files"][1]["measures"]
                values[counter] = str(int(values[counter]) + 1)
                self.assertEqual(("sonar-coverage-evidence-invalid",), METRICS.evaluate_metrics(primary, encoded(incorrect)))

    def test_missing_file_scope_remains_unqualified(self) -> None:
        primary = encoded(response())
        receipt = breakdown()
        counters = receipt["files"][0]["measures"]
        del counters["new_uncovered_conditions"]
        self.assertEqual(("sonar-coverage-evidence-missing",), METRICS.evaluate_metrics(primary, encoded(receipt)))
        unknown = {name: None for name in counters}
        unknown["new_uncovered_conditions"] = None
        receipt = breakdown()
        receipt["files"].append({"path": "unknown.go", "measures": unknown})
        receipt["indexed_files"] = receipt["public_tracked_files"] = 2
        self.assertEqual(("sonar-coverage-evidence-missing",), METRICS.evaluate_metrics(primary, encoded(receipt)))
        receipt["files"][1]["measures"] = dict.fromkeys(unknown, "0")
        self.assertEqual((), METRICS.evaluate_metrics(primary, encoded(receipt)))

    def test_exact_coverage_refuses_malformed_incomplete_or_conflicting_receipts(self) -> None:
        primary = encoded(response())
        self.assertEqual(("sonar-coverage-evidence-missing",), METRICS.evaluate_metrics(primary, None))
        invalid = (
            ("status", "untracked-source"), ("revision", "unbound"), ("tree", "unbound"),
            ("analysis_id", "wrong"), ("indexed_files", 2), ("files", []),
            ("public_tracked_files", True), ("untracked_indexed_files", 1), ("pages", 2),
            ("weighted_counts", {"covered": 39999, "total": 40000}),
        )
        for name, value in invalid:
            with self.subTest(field=name):
                receipt = breakdown()
                receipt[name] = value
                self.assertEqual(("sonar-coverage-evidence-invalid",), METRICS.evaluate_metrics(primary, encoded(receipt)))
        for raw in (b"", b'{"status":"complete","status":"unavailable"}', b"\xff",
                    encoded(breakdown()).ljust(METRICS.MAX_BREAKDOWN_BYTES + 1, b" ")):
            self.assertEqual(("sonar-coverage-evidence-invalid",), METRICS.evaluate_metrics(primary, raw))

    def test_exact_coverage_refuses_missing_or_inapplicable_project_counts(self) -> None:
        primary = encoded(response())
        for name in ("lines_to_cover", "uncovered_lines", "new_lines_to_cover", "new_uncovered_lines", "new_coverage"):
            receipt = breakdown()
            del receipt["project"][name]
            self.assertEqual(("sonar-coverage-evidence-missing",), METRICS.evaluate_metrics(primary, encoded(receipt)), name)
        for changes in (
            {"lines_to_cover": "0", "conditions_to_cover": "0"},
            {"new_lines_to_cover": "0", "new_conditions_to_cover": "0"},
            {"uncovered_lines": "30001"}, {"new_uncovered_conditions": "5001"},
            {"uncovered_conditions": "01"}, {"new_lines_to_cover": 25000}, {"coverage": "99.9"},
        ):
            receipt = breakdown()
            receipt["project"].update(changes)
            self.assertEqual(("sonar-coverage-evidence-invalid",), METRICS.evaluate_metrics(primary, encoded(receipt)), changes)

    def test_missing_baseline_and_each_ratio_remain_failures(self) -> None:
        for index, code in [(0, "sonar-coverage-evidence-missing"), (1, "sonar-coverage-evidence-missing"),
                            (2, "sonar-duplication-evidence-missing"), (3, "sonar-duplication-evidence-missing")]:
            with self.subTest(metric=index):
                document = response()
                document["component"]["measures"].pop(index)
                self.assert_codes(document, code)
        document = response()
        document["component"]["measures"] = document["component"]["measures"][::2]
        self.assert_codes(document, "sonar-coverage-evidence-missing", "sonar-duplication-evidence-missing")

    def test_duplicate_and_unknown_metric_identities_are_not_cardinality_proofs(self) -> None:
        for replacement in [response()["component"]["measures"][0],
                            {"metric": "private-unrequested-metric", "value": "0"},
                            {"metric": ["coverage"], "value": "100"},
                            {"value": "100"}, "private-non-object-measure"]:
            with self.subTest(shape=type(replacement).__name__):
                document = response()
                document["component"]["measures"][1] = replacement
                self.assert_codes(document, METRICS.INVALID_EVIDENCE)
        document = response()
        document["component"]["measures"][5] = document["component"]["measures"][4]
        self.assert_codes(document, METRICS.INVALID_EVIDENCE)

    def test_percentages_refuse_nonfinite_coerced_or_out_of_range_values(self) -> None:
        for value in [None, True, 100, 100.0, "NaN", "Infinity", "-Infinity", "1e2", " 100", "+100",
                      "-0", "01", "100.1", "9" * 33, "", "0x0"]:
            with self.subTest(value_type=type(value).__name__):
                document = response()
                self.set_percentage(document, 1, value)
                self.assert_codes(document, "sonar-coverage-evidence-invalid")
                document = response()
                self.set_percentage(document, 2, value)
                self.assert_codes(document, "sonar-duplication-evidence-invalid")

    def test_current_and_period_shapes_cannot_fall_back_or_conflict(self) -> None:
        for replacement in [
            {"metric": "new_coverage", "value": "100"},
            {"metric": "new_coverage", "value": "100", "period": {"value": "100"}},
            {"metric": "new_coverage", "period": []},
            {"metric": "new_coverage", "period": {}},
            {"metric": "new_coverage", "period": {"index": True, "value": "100"}},
            {"metric": "new_coverage", "period": {"index": 2, "value": "100"}},
        ]:
            with self.subTest(shape=replacement):
                document = response()
                document["component"]["measures"][1] = replacement
                self.assert_codes(document, "sonar-coverage-evidence-invalid")
        document = response()
        document["component"]["measures"][0]["period"] = {"value": "100"}
        self.assert_codes(document, "sonar-coverage-evidence-invalid")
        document["component"]["measures"][0].pop("value")
        self.assert_codes(document, "sonar-coverage-evidence-invalid")

    def test_optional_count_shapes_cannot_smuggle_invalid_evidence(self) -> None:
        for replacement in [{"metric": "violations", "value": True},
                            {"metric": "violations", "value": "0.0"},
                            {"metric": "violations", "value": "-1"},
                            {"metric": "violations", "value": "1" * 33},
                            {"metric": "violations", "value": "0", "period": {"value": "0"}}]:
            with self.subTest(shape=replacement):
                document = response()
                document["component"]["measures"][4] = replacement
                self.assert_codes(document, METRICS.INVALID_EVIDENCE)

    def test_document_identity_shape_and_size_are_bounded(self) -> None:
        for document in [None, [], {}, {"component": None},
                         {"component": {"key": "private-other-project", "measures": []}},
                         {"component": {"key": "cq", "measures": {}}},
                         {"component": {"key": "cq", "measures": [None] * 7}}]:
            with self.subTest(shape=type(document).__name__):
                self.assert_codes(document, METRICS.INVALID_EVIDENCE)
        for raw in [b"", "not-bytes", b"\xff", b"{", b'{"component":{},"component":{}}', b'{"private":NaN}',
                    b'{"private":Infinity}', b'{"private":-Infinity}', encoded(response()) + b" null"]:
            with self.subTest(raw_type=type(raw).__name__):
                self.assertEqual((METRICS.INVALID_EVIDENCE,), METRICS.evaluate_metrics(raw, encoded(breakdown())))
        padded = encoded(response()).ljust(METRICS.MAX_INPUT_BYTES, b" ")
        self.assertEqual((), METRICS.evaluate_metrics(padded, encoded(breakdown())))
        self.assertEqual((METRICS.INVALID_EVIDENCE,), METRICS.evaluate_metrics(padded + b" ", encoded(breakdown())))
        with mock.patch.object(METRICS.json, "loads", side_effect=RecursionError("private-parser-detail")):
            self.assertEqual((METRICS.INVALID_EVIDENCE,), METRICS.evaluate_metrics(b"{}", encoded(breakdown())))

    def test_cli_pass_threshold_and_evidence_exits_are_sanitized(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "private-metrics.json"
            receipt = write_breakdown(Path(directory))
            arguments = [str(path), str(receipt)]
            path.write_bytes(encoded(response()))
            self.assert_main(arguments, 0, "")
            self.assert_main([str(path)], 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.ARGUMENT_STAGE + "\n")
            self.assert_main([str(path), str(Path(directory) / "private-missing-breakdown")], 2,
                             "sonar-coverage-evidence-missing\n")
            link = Path(directory) / "private-breakdown-link"
            link.symlink_to(receipt)
            self.assert_main([str(path), str(link)], 2, "sonar-coverage-evidence-missing\n")
            receipt.write_bytes(encoded(breakdown()).ljust(METRICS.MAX_BREAKDOWN_BYTES + 1, b" "))
            self.assert_main(arguments, 2, "sonar-coverage-evidence-missing\n")
            receipt.write_bytes(encoded(breakdown()))
            document = response()
            document["component"]["measures"][0]["value"] = "73.9"
            path.write_bytes(encoded(document))
            self.assert_main(arguments, 1, "sonar-coverage-not-100\n")
            document["component"]["measures"].pop(1)
            path.write_bytes(encoded(document))
            self.assert_main(arguments, 2, "sonar-coverage-evidence-missing\n")
            path.write_bytes(b'{"private-api-body":"must-not-echo"}')
            self.assert_main(arguments, 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.SCHEMA_STAGE + "\n")
            self.assert_main([str(Path(directory) / "private-missing-file"), str(receipt)], 2,
                             METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
            self.assert_main([directory, str(receipt)], 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
        self.assert_main([], 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.ARGUMENT_STAGE + "\n")
        self.assert_main(["private-argument", "private-extra", "private-third"], 2,
                         METRICS.INVALID_EVIDENCE + "\n" + METRICS.ARGUMENT_STAGE + "\n")
        self.assert_main(["private\x00path", "private-breakdown"], 2,
                         METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")

    def test_stage_markers_distinguish_real_read_refusal_from_schema_refusal(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "private-metrics.json"
            receipt = write_breakdown(Path(directory))
            raw = b'{"private-api-body":"must-not-echo"}'
            path.write_bytes(raw)
            with mock.patch.object(METRICS, "evaluate_metrics", wraps=METRICS.evaluate_metrics) as evaluate:
                self.assert_main([str(Path(directory) / "private-missing-file"), str(receipt)], 2,
                                 METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
                evaluate.assert_not_called()
                self.assert_main([str(path), str(receipt)], 2,
                                 METRICS.INVALID_EVIDENCE + "\n" + METRICS.SCHEMA_STAGE + "\n")
                evaluate.assert_called_once_with(raw, encoded(breakdown()))
            with mock.patch.object(METRICS, "read_evidence", wraps=METRICS.read_evidence) as read:
                self.assert_main([], 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.ARGUMENT_STAGE + "\n")
                read.assert_not_called()

    def test_current_only_shape_still_requires_both_new_ratios_without_a_stage_failure(self) -> None:
        document = {"component": {"key": "cq", "name": "CircularQuay", "qualifier": "TRK", "measures": [
            {"metric": "coverage", "value": "74.6", "bestValue": False},
            {"metric": "duplicated_lines_density", "value": "0.0", "bestValue": True},
            {"metric": "violations", "value": "1", "bestValue": False},
            {"metric": "security_hotspots", "value": "0", "bestValue": True},
        ]}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "current-metrics.json"
            path.write_bytes(encoded(document))
            receipt = write_breakdown(Path(directory))
            self.assert_main([str(path), str(receipt)], 2,
                             "sonar-coverage-evidence-missing\nsonar-duplication-evidence-missing\n")

    def test_owned_file_bounds_final_link_and_metadata_drift_refuse(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "metrics.json"
            receipt = write_breakdown(Path(directory))
            arguments = [str(path), str(receipt)]
            padded = encoded(response()).ljust(METRICS.MAX_INPUT_BYTES, b" ")
            path.write_bytes(padded)
            self.assert_main(arguments, 0, "")
            path.write_bytes(padded + b" ")
            self.assert_main(arguments, 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
            path.write_bytes(b"")
            self.assert_main(arguments, 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
            path.write_bytes(encoded(response()))
            link = Path(directory) / "private-link"
            link.symlink_to(path)
            self.assert_main([str(link), str(receipt)], 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
            self.assert_mutation_refused(path, "mtime")
            self.assertEqual(encoded(response()), path.read_bytes())

    def test_owned_descriptor_short_and_grown_reads_refuse(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "metrics.json"
            path.write_bytes(encoded(response()))
            self.assert_mutation_refused(path, "shorten")
            path.write_bytes(encoded(response()))
            self.assert_mutation_refused(path, "grow")

    def test_script_entry_point_uses_only_the_owned_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "metrics.json"
            path.write_bytes(encoded(response()))
            receipt = write_breakdown(Path(directory))
            with mock.patch.object(sys, "argv", [str(SCRIPT), str(path), str(receipt)]):
                with (contextlib.redirect_stdout(io.StringIO()) as output,
                      contextlib.redirect_stderr(io.StringIO()) as errors):
                    with self.assertRaises(SystemExit) as result:
                        runpy.run_path(str(SCRIPT), run_name="__main__")
            self.assertEqual(0, result.exception.code)
            self.assertEqual("", output.getvalue())
            self.assertEqual("", errors.getvalue())

    def isolated_cli(self, root: Path, script: Path, path: Path, status: int, expected: bytes) -> None:
        """Run only the declared Python/stdlib helper with owned bounded I/O."""
        interpreter = Path(os.environ.get("CQ_ANALYZER_PYTHON", sys.executable))
        self.assertTrue(interpreter.is_absolute(), "declared interpreter must be absolute")
        closure = {
            "PATH": os.environ.get("PATH", os.defpath), "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"), "LANG": "C.UTF-8",
        }
        self.assertEqual({"PATH", "HOME", "TMPDIR", "LANG"}, set(closure))
        with tempfile.TemporaryFile(dir=root / "tmp") as output, \
                tempfile.TemporaryFile(dir=root / "tmp") as errors:
            try:
                result = subprocess.run(
                    [str(interpreter), "-B", "-I", "-S", str(script), str(path), str(root / "coverage-breakdown.json")],
                    env=closure, cwd=root, stdin=subprocess.DEVNULL,
                    stdout=output, stderr=errors, close_fds=True, timeout=5, check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                raise AssertionError("isolated metric subprocess unavailable or timed out") from None
            self.assertEqual(status, result.returncode)
            self.assertLessEqual(os.fstat(output.fileno()).st_size, 1024)
            self.assertEqual(0, os.fstat(errors.fileno()).st_size, "stderr must remain empty")
            output.seek(0)
            self.assertTrue(output.read(1025) == expected, "unexpected isolated fixed-code output")

    def test_isolated_subprocess_cli_keeps_strict_outputs_and_ignores_ambient_modules(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_breakdown(root)
            (root / "home").mkdir(mode=0o700)
            (root / "tmp").mkdir(mode=0o700)
            runner = root / "runner"
            runner.mkdir(mode=0o700)
            script = runner / SCRIPT.name
            original = SCRIPT.read_bytes()
            script.write_bytes(original)
            # These files must never execute. -I excludes the script/ambient
            # search paths and -S disables global/user site initialization.
            shadow = "raise RuntimeError('synthetic ambient module selected')\n"
            (runner / "json.py").write_text(shadow)
            (runner / "sitecustomize.py").write_text(shadow)
            current = response()
            current["component"]["measures"] = [current["component"]["measures"][i] for i in (0, 2, 4, 5)]
            current["component"]["measures"][0]["value"] = "81.9"
            cases = (
                ("strict", encoded(response()), 0, b""),
                ("current-only", encoded(current), 2,
                 b"sonar-coverage-evidence-missing\nsonar-duplication-evidence-missing\n"),
                ("invalid", b'{"synthetic":"unrecognized"}', 2,
                 (METRICS.INVALID_EVIDENCE + "\n" + METRICS.SCHEMA_STAGE + "\n").encode()),
            )
            ambient = {"PYTHONPATH": str(runner), "PYTHONHOME": str(runner),
                       "PYTHONSTARTUP": str(runner / "sitecustomize.py"), "LD_LIBRARY_PATH": str(runner)}
            with mock.patch.dict(os.environ, ambient):
                for name, raw, status, expected in cases:
                    with self.subTest(case=name):
                        path = root / (name + ".json")
                        path.write_bytes(raw)
                        path.chmod(0o400)
                        self.isolated_cli(root, script, path, status, expected)
                        self.assertEqual(hashlib.sha256(raw).hexdigest(), hashlib.sha256(path.read_bytes()).hexdigest())
                self.isolated_cli(root, script, root / "missing.json", 2,
                                  (METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n").encode())
            self.assertEqual(hashlib.sha256(original).hexdigest(), hashlib.sha256(script.read_bytes()).hexdigest())
            self.assertFalse((runner / "__pycache__").exists())

    def test_workflow_keeps_one_primary_call_under_the_declared_stdlib_closure(self) -> None:
        workflow = (SCRIPT.parent / "run-sonar-evidence.sh").read_text()
        lines = [line.strip() for line in workflow.splitlines() if line.lstrip().startswith("metric_failures=")]
        expected = ('metric_failures="$(env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" '
                    'LANG=C.UTF-8 "$CQ_ANALYZER_PYTHON" -I -S .github/scripts/sonar_metric_contract.py '
                    '"$evidence/metrics.json" "$evidence/coverage-breakdown.json" 2>"$state/metric-contract.stderr")"')
        self.assertEqual([expected], lines)
        self.assertEqual(1, workflow.count('"$CQ_ANALYZER_PYTHON" -I -S .github/scripts/sonar_metric_contract.py'))

    def test_workflow_fails_when_breakdown_hash_command_fails(self) -> None:
        workflow = (SCRIPT.parent / "run-sonar-evidence.sh").read_text()
        start = workflow.index('breakdown_input_sha=""\n')
        end = workflow.index("\nmetric_failures=", start)
        snippet = workflow[start:end]
        setup = """set -uo pipefail
evidence="$1"
state="$1"
result=0
fail() { printf '%s\\n' "$1"; result=1; }
sha256sum() { printf '%064d  -\\n' 0; return 1; }
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_breakdown(root)
            process = subprocess.run(
                ["bash", "--noprofile", "--norc", "-c", setup + snippet + '\nexit "$result"\n', "fixture", str(root)],
                env={"PATH": os.defpath}, cwd=root, capture_output=True, text=True, timeout=5, check=False,
            )
            self.assertEqual(1, process.returncode)
            self.assertEqual("sonar-coverage-breakdown-input-metadata-unavailable\n", process.stdout)
            self.assertEqual("", process.stderr)
            self.assertEqual("breakdown_metadata=unavailable\n", (root / "metric-contract-outcome.txt").read_text())

    def set_percentage(self, document: dict, index: int, value: object) -> None:
        measure = document["component"]["measures"][index]
        if index in (1, 3):
            measure["period"]["value"] = value
        else:
            measure["value"] = value

    def assert_mutation_refused(self, path: Path, mutation: str) -> None:
        receipt = write_breakdown(path.parent)
        real_fstat = os.fstat
        calls = 0

        def observe_and_mutate(descriptor: int):
            nonlocal calls
            observed = real_fstat(descriptor)
            calls += 1
            if calls == 1:
                self.mutate_owned_file(path, mutation, observed.st_mtime_ns)
            return observed

        with mock.patch.object(METRICS.os, "fstat", side_effect=observe_and_mutate):
            self.assert_main([str(path), str(receipt)], 2, METRICS.INVALID_EVIDENCE + "\n" + METRICS.READ_STAGE + "\n")
        self.assertEqual(2, calls)

    def mutate_owned_file(self, path: Path, mutation: str, modified: int) -> None:
        if mutation == "mtime":
            os.utime(path, ns=(modified, modified + 2_000_000_000))
        elif mutation == "shorten":
            path.write_bytes(path.read_bytes()[:-1])
        else:
            self.assertEqual("grow", mutation)
            path.write_bytes(path.read_bytes() + b" ")

    def assert_main(self, arguments: list[str], status: int, text: str) -> None:
        with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()) as errors:
            self.assertEqual(status, METRICS.main(arguments))
        self.assertEqual(text, output.getvalue())
        self.assertEqual("", errors.getvalue())


if __name__ == "__main__":
    unittest.main()
