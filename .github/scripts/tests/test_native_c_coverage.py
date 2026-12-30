"""Inert fixtures for GCOV identity, layout, counters and output contracts."""

from __future__ import annotations

import argparse
import contextlib
import copy
import gzip
import importlib.util
import io
import json
import runpy
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable
from unittest import mock


SCRIPT = Path(__file__).parents[1] / "native_c_coverage.py"
SPEC = importlib.util.spec_from_file_location("native_c_coverage", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
COVERAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(COVERAGE)
REVISION = "1" * 40
TREE = "2" * 40
SYSTEM_HEADER = "/usr/include/example/bits/synthetic.h"


def report_unit(path: str, layout: bool) -> dict:
    count = 0 if layout else 1
    function = {"name": "fixture", "start_line": 1, "start_column": 3, "end_line": 3,
                "end_column": 2, "blocks": 4, "blocks_executed": 4 * count, "execution_count": count}
    branch = [{"fallthrough": flag, "throw": False, "count": count} for flag in (True, False)]
    lines = [{"line_number": number, "count": count, "unexecuted_block": layout,
              "function_name": "fixture", "branches": outcomes} for number, outcomes in ((2, branch), (3, []))]
    return {"file": path, "functions": [function], "lines": lines}


class NativeCoverageContracts(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.source = self.root / "source"
        self.helper = self.source / COVERAGE.HELPER
        self.layout = self.root / "layout"
        self.measured = self.root / "measured"
        self.capture = self.root / "capture"
        for path in (self.layout, self.measured, self.helper / "tests"):
            path.mkdir(parents=True)
        self.xml = self.root / "coverage.xml"
        self.receipt = self.root / "coverage.json"
        self.revision, self.tree = REVISION, TREE
        self.blobs = {}
        self.entries = []
        files = [f"{unit}.c" for unit in COVERAGE.UNITS] + ["quota.h", "tests/fixture.c", "Makefile"]
        for index, name in enumerate(files, 3):
            path = self.helper / name
            contents = (f"owned test source {name}\n" + "first row\nlast row\n").encode()
            path.write_bytes(contents)
            blob = f"{index:040x}"
            self.blobs[blob] = contents
            self.entries.append(f"100644 blob {blob}\t{path.relative_to(self.source).as_posix()}\0")
        for unit in COVERAGE.UNITS:
            self.write_report(unit, True, self.report(unit, True))
            self.write_report(unit, False, self.report(unit, False))

    def git_fixture(self, source: Path, *args: str) -> bytes:
        self.assertEqual(self.source, source)
        if args == ("rev-parse", "--show-toplevel"):
            return (str(self.source) + "\n").encode()
        if args[0] == "rev-parse":
            return f"{self.revision}\n{self.tree}\n".encode()
        if "status" in args:
            return b""
        if args[0] == "ls-tree":
            return "".join(self.entries).encode()
        self.assertEqual("cat-file", args[0])
        return self.blobs[args[2]]

    def report(self, unit: str, layout: bool) -> dict:
        return {"current_working_directory": str(self.helper), "data_file": f"/synthetic/{unit}-coverage.gcno",
                "gcc_version": "13.3.0", "format_version": "1", "files": [report_unit(unit + ".c", layout)]}

    def write_report(self, unit: str, layout: bool, value: object) -> Path:
        directory = self.layout if layout else self.measured
        path = directory / f"{unit}-coverage.gcov.json.gz"
        path.write_bytes(gzip.compress(json.dumps(value).encode()))
        return path

    def evaluate(self) -> tuple[bytes, dict]:
        with mock.patch.object(COVERAGE, "git_read", side_effect=self.git_fixture):
            return COVERAGE.evaluate(self.source, self.revision, self.layout, self.measured)

    def assert_invalid(self, operation, *args, code: str = COVERAGE.INVALID) -> None:
        with self.assertRaises(COVERAGE.InvalidEvidence) as caught:
            operation(*args)
        self.assertEqual(code, str(caught.exception))

    def arguments(self, revision: str | None = None) -> list[str]:
        return [str(SCRIPT), "--source", str(self.source), "--revision", revision or self.revision, "--layout", str(self.layout),
                "--reports", str(self.measured), "--xml", str(self.xml), "--receipt", str(self.receipt)]

    def cli(self) -> tuple[int, str]:
        with (mock.patch.object(sys, "argv", self.arguments()), contextlib.redirect_stderr(io.StringIO()) as error,
              mock.patch.object(COVERAGE, "git_read", side_effect=self.git_fixture)):
            status = COVERAGE.main()
        return status, error.getvalue()

    def assert_unqualified(self, receipt: dict, measured_complete: bool | None) -> None:
        self.assertEqual("counter-layout-comparison", receipt["method"])
        self.assertEqual("supplied-counters", receipt["measured_scope"])
        self.assertIs(measured_complete, receipt["measured_complete"])
        for field in ("passed", "qualified", "source_binding_authenticated", "denominator_binding_authenticated"):
            self.assertIs(False, receipt[field])

    def test_complete_report_stays_unqualified_with_diagnostic_xml(self) -> None:
        for layout in (True, False):
            document = self.report("helper", layout)
            document["files"].append(report_unit(SYSTEM_HEADER, layout))
            self.write_report("helper", layout, document)
        self.assertEqual((1, COVERAGE.UNQUALIFIED + "\n"), self.cli())
        xml = self.xml.read_bytes()
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual(COVERAGE.digest(xml), receipt["coverage_xml_sha256"])
        self.assertEqual((REVISION, TREE, "compared"),
                         (receipt["checkout_revision"], receipt["checkout_tree"], receipt["status"]))
        self.assert_unqualified(receipt, True)
        self.assertEqual("diagnostic-only", receipt["coverage_xml_role"])
        self.assertIn(b"No qualification is established", xml)
        self.assertEqual(dict(zip(COVERAGE.COUNTERS, (8, 0, 8, 0))), receipt["totals"])
        measured = receipt["compared_sources"]
        self.assertEqual([SYSTEM_HEADER], measured[0]["compiler_system_headers"])
        self.assertEqual(COVERAGE.digest((self.source / measured[0]["path"]).read_bytes()), measured[0]["checkout_source_sha256"])
        roles = {Path(row["path"]).name: row["role"] for row in receipt["checkout_source_inventory"]}
        self.assertEqual({"helper.c": "production-tu", "identity.c": "production-tu", "main.c": "production-tu",
                          "quota.c": "production-tu", "quota.h": "header", "fixture.c": "test-tu",
                          "Makefile": "support"}, roles)
        self.assertEqual([row["path"] for row in measured], [node.get("path") for node in ET.fromstring(xml)])

    def test_missed_executions_retain_actual_receipt_and_xml(self) -> None:
        document = self.report("quota", False)
        unit = document["files"][0]
        unit["functions"][0]["blocks_executed"] = 2
        unit["lines"][0]["branches"][1]["count"] = 0
        unit["lines"][1]["count"] = 0
        self.write_report("quota", False, document)
        self.assertEqual((1, COVERAGE.UNQUALIFIED + "\n"), self.cli())
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual("compared", receipt["status"])
        self.assert_unqualified(receipt, False)
        self.assertEqual(dict(zip(COVERAGE.COUNTERS, (8, 1, 8, 1))), receipt["totals"])
        self.assertEqual([3], receipt["compared_sources"][-1]["missed_lines"])
        self.assertEqual([{"line": 2, "outcomes": [2]}], receipt["compared_sources"][-1]["missed_branch_outcomes"])
        result = ET.fromstring(self.xml.read_bytes())[-1]
        self.assertEqual({"lineNumber": "2", "covered": "true", "branchesToCover": "2", "coveredBranches": "1"}, result[0].attrib)
        self.assertEqual({"lineNumber": "3", "covered": "false"}, result[1].attrib)

    def test_changed_layout_and_missing_branches_fail_closed(self) -> None:
        original = report_unit("quota.c", False)
        layout = report_unit("quota.c", True)
        changed = (
            ("function blocks", lambda file: file["functions"][0].update(blocks=5)),
            ("missing line", lambda file: file["lines"].pop()),
            ("missing outcome", lambda file: file["lines"][0]["branches"].pop()),
            ("changed outcome", lambda file: file["lines"][0]["branches"][1].update(throw=True)),
        )
        for name, mutate in changed:
            with self.subTest(change=name):
                report = copy.deepcopy(original)
                mutate(report)
                self.assert_invalid(COVERAGE.matching_lines, layout, report, 3, code=COVERAGE.LAYOUT_MISMATCH)
        document = self.report("quota", False)
        document["files"][0]["lines"][0]["branches"].pop()
        self.write_report("quota", False, document)
        self.assertEqual((2, COVERAGE.LAYOUT_MISMATCH + "\n"), self.cli())
        self.assertFalse(self.xml.exists())
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual("invalid", receipt["status"])
        self.assert_unqualified(receipt, None)

    def test_older_reports_cannot_qualify_changed_header_and_tree(self) -> None:
        _, original = self.evaluate()
        path = self.helper / "quota.h"
        path.write_bytes(b"changed header outside production translation units\n")
        blob = "b" * 40
        record = f"100644 blob {blob}\t{path.relative_to(self.source).as_posix()}\0"
        self.entries = [record if entry.endswith("/quota.h\0") else entry for entry in self.entries]
        self.blobs[blob] = path.read_bytes()
        self.revision, self.tree = "3" * 40, "4" * 40

        self.assertEqual((1, COVERAGE.UNQUALIFIED + "\n"), self.cli())
        receipt = json.loads(self.receipt.read_bytes())
        self.assert_unqualified(receipt, True)
        self.assertEqual((self.revision, self.tree), (receipt["checkout_revision"], receipt["checkout_tree"]))
        self.assertNotEqual(original["checkout_source_inventory"], receipt["checkout_source_inventory"])
        self.assertEqual(original["compared_sources"], receipt["compared_sources"])

    def test_omitting_a_branch_pair_from_both_reports_cannot_qualify(self) -> None:
        def write_pair(branch_pairs: int) -> None:
            for layout in (True, False):
                report = self.report("helper", layout)
                line = report["files"][0]["lines"][0]
                line["branches"] *= branch_pairs
                self.write_report("helper", layout, report)

        write_pair(2)
        _, original = self.evaluate()
        write_pair(1)
        self.assertEqual((1, COVERAGE.UNQUALIFIED + "\n"), self.cli())
        receipt = json.loads(self.receipt.read_bytes())
        self.assert_unqualified(receipt, True)
        self.assertEqual(2, original["totals"]["conditions_to_cover"] - receipt["totals"]["conditions_to_cover"])
        self.assertEqual(8, receipt["totals"]["conditions_to_cover"])

    def test_missing_branch_denominator_is_invalid_even_when_layout_matches(self) -> None:
        for layout in (True, False):
            document = self.report("quota", layout)
            document["files"][0]["lines"][0]["branches"] = []
            self.write_report("quota", layout, document)
        self.assert_invalid(self.evaluate)

    def test_invalid_report_envelopes_refuse(self) -> None:
        path = self.measured / "quota-coverage.gcov.json.gz"
        valid = self.report("quota", False)
        for value in (None, {"format_version": "2"}, {**valid, "gcc_version": "13-unverified"},
                      {**valid, "current_working_directory": str(self.root)}, {**valid, "data_file": "wrong.gcno"},
                      {**valid, "files": None}, {**valid, "files": [None]}, {**valid, "files": []},
                      {**valid, "files": [report_unit("other.c", False)]},
                      {**valid, "files": valid["files"] * 2},
                      {**valid, "files": [report_unit(SYSTEM_HEADER, False)]},
                      {**valid, "files": valid["files"] + [report_unit("/usr/include/../other.h", False)]}):
            self.write_report("quota", False, value)
            self.assert_invalid(COVERAGE.read_report, path, "quota", self.helper)
        for raw in (b"", b'{"private":NaN}', b'{"format_version":"1","format_version":"1"}',
                    b" " * (COVERAGE.MAX_INPUT + 1)):
            path.write_bytes(gzip.compress(raw))
            self.assert_invalid(COVERAGE.read_report, path, "quota", self.helper)

    def test_invalid_function_and_line_counts_refuse(self) -> None:
        layout = report_unit("quota.c", True)
        mutations = (
            lambda row: row.update(functions=[]),
            lambda row: row["functions"].append(row["functions"][0]),
            lambda row: row["functions"][0].update(start_line=True),
            lambda row: row["functions"][0].update(blocks_executed=0),
            lambda row: row["functions"][0].update(execution_count=0),
            lambda row: row.update(lines=[]),
            lambda row: row["lines"].append(row["lines"][0]),
            lambda row: row["lines"][0].update(line_number=4),
            lambda row: row["lines"][0].update(function_name="unbound"),
            lambda row: row["lines"][0].update(unexecuted_block=1),
            lambda row: row["lines"][0].update(count=0),
            lambda row: row["lines"][0].update(count=-1),
            lambda row: row["lines"][0].update(branches=None),
            lambda row: row["lines"][0].update(branches=[None]),
            lambda row: row["lines"][0]["branches"][0].update(throw="false"),
            lambda row: row["lines"][0]["branches"][0].update(count=COVERAGE.MAX_COUNT + 1),
        )
        for mutate in mutations:
            report = report_unit("quota.c", False)
            mutate(report)
            self.assert_invalid(COVERAGE.matching_lines, layout, report, 3)
        counted_note = report_unit("quota.c", True)
        counted_note["lines"][0]["count"] = 1
        self.assert_invalid(COVERAGE.matching_lines, counted_note, report_unit("quota.c", False), 3)
        self.assert_invalid(COVERAGE.matching_lines, report_unit("quota.c", False), report_unit("quota.c", False), 3)

    def test_missing_report_and_changed_compiler_identity_refuse(self) -> None:
        path = self.measured / "quota-coverage.gcov.json.gz"
        path.unlink()
        self.assert_invalid(self.evaluate)
        document = self.report("quota", False)
        document["gcc_version"] = "13.4.0"
        self.write_report("quota", False, document)
        self.assert_invalid(self.evaluate)
        document["gcc_version"] = "13.3.0"
        document["data_file"] = "/elsewhere/quota-coverage.gcno"
        self.write_report("quota", False, document)
        self.assert_invalid(self.evaluate, code=COVERAGE.LAYOUT_MISMATCH)

    def test_untracked_and_changed_source_refuse(self) -> None:
        added = self.helper / "untracked.c"
        added.write_bytes(b"untracked synthetic unit")
        self.assert_invalid(self.evaluate)
        added.unlink()
        (self.helper / "quota.h").write_bytes(b"changed synthetic header")
        self.assert_invalid(self.evaluate)
        self.assert_invalid(COVERAGE.inventory, self.source, "unverified")
        self.assert_invalid(COVERAGE.source_kind, COVERAGE.HELPER / "extra.c")
        self.assert_invalid(COVERAGE.source_kind, COVERAGE.HELPER / "other" / "extra.c")

    def test_read_only_git_command_bounds_and_drift(self) -> None:
        with mock.patch.object(COVERAGE.subprocess, "run", return_value=argparse.Namespace(stdout=b"fixture")) as command:
            self.assertEqual(b"fixture", COVERAGE.git_read(self.source, "rev-parse", "HEAD"))
            self.assertEqual(["git", "-C", str(self.source), "rev-parse", "HEAD"], command.call_args.args[0])
            self.assertEqual("0", command.call_args.kwargs["env"]["GIT_OPTIONAL_LOCKS"])
            command.return_value = argparse.Namespace(stdout=b"x" * (COVERAGE.MAX_INPUT + 1))
            self.assert_invalid(COVERAGE.git_read, self.source, "ls-tree")
        with mock.patch.object(COVERAGE, "git_read", return_value=(TREE + "\n" + TREE + "\n").encode()):
            self.assert_invalid(COVERAGE.inventory, self.source, REVISION)
        with mock.patch.object(COVERAGE, "git_read", side_effect=self.git_fixture):
            first = COVERAGE.inventory(self.source, REVISION)
        with mock.patch.object(COVERAGE, "inventory", side_effect=[first, (TREE, [])]):
            self.assert_invalid(self.evaluate)

    def test_input_file_boundary_and_no_overwrite(self) -> None:
        path = self.root / "input"
        path.write_bytes(b"fixture")
        self.assertEqual(b"fixture", COVERAGE.read_regular(path))
        link = self.root / "link"
        link.symlink_to(path)
        self.assert_invalid(COVERAGE.read_regular, link)
        self.assert_invalid(COVERAGE.read_regular, self.root)
        with path.open("wb") as stream:
            stream.truncate(COVERAGE.MAX_INPUT + 1)
        self.assert_invalid(COVERAGE.read_regular, path)
        self.assert_invalid(COVERAGE.create_output, Path("relative.json"), b"fixture")
        with self.assertRaises(FileExistsError):
            COVERAGE.create_output(path, b"replacement")

    def test_sanitized_failures_preserve_prior_files(self) -> None:
        self.xml.write_bytes(b"existing XML")
        self.assertEqual((2, COVERAGE.INVALID + "\n"), self.cli())
        self.assertEqual(b"existing XML", self.xml.read_bytes())
        prior = self.receipt.read_bytes()
        self.assertEqual((2, COVERAGE.INVALID + "\n"), self.cli())
        self.assertEqual(prior, self.receipt.read_bytes())

    def test_main_entry_point_refuses_unavailable_source(self) -> None:
        with (mock.patch.object(sys, "argv", self.arguments("unverified")),
              contextlib.redirect_stderr(io.StringIO()) as error, self.assertRaises(SystemExit) as caught):
            runpy.run_path(str(SCRIPT), run_name="__main__")
        self.assertEqual(2, caught.exception.code)
        self.assertEqual(COVERAGE.INVALID + "\n", error.getvalue())

    def capture_fixture(self, problem: str = "") -> tuple[dict, list[str], Callable[..., dict]]:
        """Supply inert files for each of the four trusted subprocess calls."""
        tools = {name: {"path": "/synthetic/" + name, "sha256": "e" * 64} for name in COVERAGE.TOOLS}
        steps = []

        def step(name, argv, cwd, home, identities):
            build = self.capture / "build"
            self.assertEqual(self.capture / "home", home)
            self.assertEqual(tools, identities)
            steps.append(name)
            if name in ("notes", "fixtures"):
                self.assertEqual(self.source, cwd)
                self.assertEqual([
                    tools["make"]["path"], "-j1", "-C", str(self.helper), f"OUT={build}",
                    "CC=" + tools["gcc"]["path"], "COVERAGE_FLAGS=" + " ".join(COVERAGE.COMPILE_FLAGS),
                    "WARN=" + " ".join(COVERAGE.WARN_FLAGS), "coverage-notes" if name == "notes" else "test-coverage",
                ], argv)
                if name == "notes":
                    self.assertFalse(build.exists())
                    if problem != "no-notes":
                        build.mkdir()
                        for unit in COVERAGE.UNITS:
                            for suffix in ("gcno", "o"):
                                (build / f"{unit}-coverage.{suffix}").write_bytes((unit + suffix).encode())
                        if problem == "stale":
                            (build / "helper-coverage.gcda").write_bytes(b"stale")
                else:
                    for unit in COVERAGE.UNITS:
                        (build / f"{unit}-coverage.gcda").write_bytes((unit + " measured").encode())
                    if problem == "missing":
                        (build / "quota-coverage.gcda").unlink()
                    if problem == "notes-drift":
                        (build / "quota-coverage.gcno").write_bytes(b"changed")
            else:
                self.assertEqual(self.capture / ("layout" if name == "layout" else "reports"), cwd)
                self.assertEqual([tools["gcov"]["path"], *COVERAGE.GCOV_FLAGS,
                                  *(str(build / f"{unit}-coverage.gcno") for unit in COVERAGE.UNITS)], argv)
                for unit in COVERAGE.UNITS:
                    document = self.report(unit, name == "layout")
                    document["data_file"] = str(build / f"{unit}-coverage.gcno")
                    if problem == "retained" and name == "counters" and unit == "quota":
                        document["data_file"] = f"/older/{unit}-coverage.gcno"
                    if problem == "missed" and name == "counters" and unit == "quota":
                        document["files"][0]["lines"][0]["branches"][0]["count"] = 0
                    (cwd / f"{unit}-coverage.gcov.json.gz").write_bytes(gzip.compress(json.dumps(document).encode()))
                if problem == "layout-drift" and name == "counters":
                    path = self.capture / "layout" / "quota-coverage.gcov.json.gz"
                    path.write_bytes(gzip.compress(gzip.decompress(path.read_bytes()) + b" "))
            return {"step": name, "exit": 0, "log_bytes": 0, "log_sha256": COVERAGE.digest(b"")}

        return tools, steps, step

    def producer_args(self) -> list[str]:
        return [str(SCRIPT), "--source", str(self.source), "--revision", self.revision, "--produce", str(self.capture),
                "--xml", str(self.xml), "--receipt", str(self.receipt)]

    def run_producer(self, problem: str = "") -> tuple[int, list[str], dict]:
        tools, steps, step = self.capture_fixture(problem)
        final_tools = copy.deepcopy(tools)
        if problem == "compiler-drift":
            final_tools["gcc"]["sha256"] = "d" * 64
        with (mock.patch.object(COVERAGE, "git_read", side_effect=self.git_fixture),
              mock.patch.object(COVERAGE, "capture_tools", side_effect=[tools, final_tools]),
              mock.patch.object(COVERAGE, "capture_step", side_effect=step),
              mock.patch.object(sys, "argv", self.producer_args()), contextlib.redirect_stderr(io.StringIO())):
            status = COVERAGE.main()
        return status, steps, json.loads(self.receipt.read_bytes())

    def test_producer_captures_complete_measurement_without_qualification(self) -> None:
        status, steps, receipt = self.run_producer()
        self.assertEqual(0, status)
        self.assertEqual(["notes", "layout", "fixtures", "counters"], steps)
        self.assertEqual(COVERAGE.PRODUCER_SCHEMA, receipt["schema"])
        self.assertIs(True, receipt["passed"])
        self.assertIs(True, receipt["measured_complete"])
        self.assertIs(False, receipt["qualified"])
        self.assertEqual("same-job-synthetic-coverage", receipt["coverage_xml_role"])
        self.assertIn(b"No independent approval", self.xml.read_bytes())
        self.assertEqual(8, receipt["totals"]["conditions_to_cover"])
        capture = receipt["capture"]
        self.assertEqual(8, len(capture["notes_objects"]))
        self.assertEqual(12, len(capture["measured_objects"]))
        self.assertEqual(COVERAGE.digest((self.capture / "build" / "main-coverage.gcda").read_bytes()),
                         capture["measured_objects"]["main-coverage.gcda"])

    def test_producer_retains_measured_miss_as_failure(self) -> None:
        status, _, receipt = self.run_producer("missed")
        self.assertEqual(1, status)
        self.assertTrue(self.xml.is_file())
        self.assertIs(False, receipt["passed"])
        self.assertIs(False, receipt["measured_complete"])
        self.assertEqual(1, receipt["totals"]["uncovered_conditions"])

    def test_producer_rejects_stale_artifact_layout_and_counter_drift(self) -> None:
        expectations = {"stale": 1, "no-notes": 1, "missing": 3, "notes-drift": 3,
                        "retained": 4, "layout-drift": 4, "compiler-drift": 4}
        for problem, step_count in expectations.items():
            with self.subTest(problem=problem):
                self.capture = self.root / ("capture-" + problem)
                self.receipt = self.root / (problem + ".json")
                status, steps, receipt = self.run_producer(problem)
                self.assertEqual((2, step_count), (status, len(steps)))
                self.assertEqual("invalid", receipt["status"])
                self.assertIs(False, receipt["passed"])
                self.assertFalse(self.xml.exists())

    def test_producer_refuses_dirty_checkout_and_reused_or_in_checkout_paths(self) -> None:
        def dirty(source, *args):
            return b"?? changed\n" if "status" in args else self.git_fixture(source, *args)

        with mock.patch.object(COVERAGE, "git_read", side_effect=dirty):
            self.assert_invalid(COVERAGE.produce, self.source, self.revision, self.capture, self.xml,
                                self.receipt, code=COVERAGE.CAPTURE_ERROR)
        self.assertFalse(self.capture.exists())
        self.capture.mkdir()
        self.assert_invalid(COVERAGE.capture_paths, self.source, self.capture, self.xml, self.receipt,
                            code=COVERAGE.CAPTURE_ERROR)
        self.assert_invalid(COVERAGE.capture_paths, self.source, self.root / "fresh", self.source / "coverage.xml",
                            self.receipt, code=COVERAGE.CAPTURE_ERROR)
        with mock.patch.object(COVERAGE.os, "geteuid", return_value=0):
            self.assert_invalid(COVERAGE.capture_paths, self.source, self.root / "fresh", self.xml,
                                self.receipt, code=COVERAGE.CAPTURE_ERROR)

    def test_producer_refuses_mixed_arguments_and_in_checkout_failure_output(self) -> None:
        args = self.producer_args() + ["--layout", str(self.layout)]
        with mock.patch.object(sys, "argv", args), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(2, COVERAGE.main())
        self.assertEqual("invalid", json.loads(self.receipt.read_bytes())["status"])
        self.receipt = self.source / "unauthorized-receipt.json"
        with mock.patch.object(sys, "argv", self.producer_args()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(2, COVERAGE.main())
        self.assertFalse(self.receipt.exists())

    def test_capture_step_uses_fixed_environment_and_refuses_failed_exit(self) -> None:
        tools, _, _ = self.capture_fixture()
        home = self.root / "home"
        home.mkdir()
        command = [tools["gcov"]["path"], "-b", "-j", "synthetic.gcno"]

        def run(argv, **kwargs):
            self.assertEqual([tools["timeout"]["path"], "--kill-after=5s", "120s", *command], argv)
            self.assertEqual({"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": str(home), "TMPDIR": str(home)}, kwargs["env"])
            kwargs["stdout"].write(b"synthetic process log\n")
            return argparse.Namespace(returncode=0)

        with mock.patch.object(COVERAGE.subprocess, "run", side_effect=run):
            receipt = COVERAGE.capture_step("notes", command, self.root, home, tools)
        self.assertEqual(COVERAGE.digest(b"synthetic process log\n"), receipt["log_sha256"])
        with mock.patch.object(COVERAGE.subprocess, "run", return_value=argparse.Namespace(returncode=0)):
            receipt = COVERAGE.capture_step("layout", command, self.root, home, tools)
        self.assertEqual(0, receipt["log_bytes"])
        with mock.patch.object(COVERAGE.subprocess, "run", return_value=argparse.Namespace(returncode=1)):
            self.assert_invalid(COVERAGE.capture_step, "fixtures", command, self.root, home, tools,
                                code="native-c-coverage-fixtures-failed")

    def test_capture_tool_identification_bounds_and_requires_executable(self) -> None:
        files = {}
        for name in COVERAGE.TOOLS:
            path = self.root / name
            path.write_bytes(("synthetic " + name).encode())
            files[name] = path
        resolve = Path.resolve

        def resolve_tool(path, *args, **kwargs):
            return files[path.name] if path.parent == Path("/usr/bin") else resolve(path, *args, **kwargs)

        with mock.patch.object(Path, "resolve", resolve_tool), mock.patch.object(COVERAGE.os, "access", return_value=True):
            identities = COVERAGE.capture_tools()
        self.assertEqual(COVERAGE.digest(files["gcc"].read_bytes()), identities["gcc"]["sha256"])
        with mock.patch.object(Path, "resolve", resolve_tool), mock.patch.object(COVERAGE.os, "access", return_value=False):
            self.assert_invalid(COVERAGE.capture_tools, code=COVERAGE.CAPTURE_ERROR)

if __name__ == "__main__":
    unittest.main()
