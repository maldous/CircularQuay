"""Synthetic fixtures for the fenced Sonar-CXX readback."""

import contextlib
import copy
import io
import json
import runpy
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_cxx_import as verifier


HEAD = "a" * 40
TREE = "b" * 40
ANALYSIS = "11111111-1111-1111-1111-111111111111"
TEST = "tools/quota-helper/tests/identity_runtime.c"
HEADER = "tools/quota-helper/quota.h"
PRODUCTION = sorted(f"tools/quota-helper/{name}.c" for name in ("helper", "identity", "main", "quota"))
CXX = [*PRODUCTION, TEST, HEADER]
BYTES = b"line one\nline two\nline three\n"
COUNTS = dict(lines_to_cover=2, uncovered_lines=0, conditions_to_cover=2, uncovered_conditions=0)
ZERO = dict.fromkeys(COUNTS, 0)


def encoded(data):
    return json.dumps(data).encode()


def component(path, qualifier="FIL", language="cxx"):
    return {"path": path, "key": "cq:" + path, "qualifier": qualifier, "language": language,
            "measures": [] if qualifier == "UTS" else [{"metric": "ncloc", "value": "3"}]}


def page(components, index=1, total=None):
    return {"baseComponent": {"key": "cq", "qualifier": "TRK"},
            "paging": {"pageIndex": index, "pageSize": 500, "total": len(components) if total is None else total},
            "components": components}


class CxxReadback(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.directory = Path(fixture.name).resolve()
        self.evidence = self.directory / "evidence"
        self.pages = self.directory / "pages"
        self.evidence.mkdir()
        self.pages.mkdir(mode=0o700)
        (self.evidence / "native-c-static").mkdir()
        self.names = [*CXX, "plain.go", "tools/quota-helper/Makefile"]
        self.tracked = {name: format(index + 1, "040x") for index, name in enumerate(self.names)}
        self.xml = ET.Element("coverage", version="1")
        for name in PRODUCTION:
            file = ET.SubElement(self.xml, "file", path=name)
            ET.SubElement(file, "lineToCover", lineNumber="1", covered="true", branchesToCover="2", coveredBranches="2")
            ET.SubElement(file, "lineToCover", lineNumber="3", covered="true")
        text = ET.tostring(self.xml)
        self.native = {
            "schema": "cq-native-c-coverage-producer/1", "method": "local-gcc-synthetic-capture",
            "status": "measured", "measured_scope": "quota-helper-production-translation-units",
            "checkout_revision": HEAD, "checkout_tree": TREE, "passed": True, "measured_complete": True,
            "coverage_xml_role": "same-job-synthetic-coverage", "coverage_xml_sha256": verifier.digest(text),
            "checkout_source_inventory": [self.source_entry(name) for name in self.names if name != "plain.go"],
            "compared_sources": [
                {"path": name, "checkout_source_sha256": verifier.digest(BYTES), **COUNTS,
                 "missed_lines": [], "missed_branch_outcomes": []}
                for name in PRODUCTION
            ],
            "totals": {field: 4 * count for field, count in COUNTS.items()},
            "capture": {"steps": [{"step": name, "exit": 0}
                                  for name in ("notes", "layout", "fixtures", "counters")]},
        }
        self.static = {
            "schema": "cq-native-c-static/1", "passed": True,
            "source": {"commit": HEAD, "expected_commit": HEAD, "tree": TREE, "inputs_match_checkout": True,
                       "files_sha256": {name: verifier.digest(BYTES) for name in self.names}},
            "checks": self.static_entries(),
        }
        self.index = page([*(component(name) for name in PRODUCTION), component(HEADER),
                           component(TEST, "UTS"), component("plain.go", "FIL", "go")])
        breakdown_files = [*PRODUCTION, HEADER, "plain.go"]
        self.breakdown = {
            "schema": "cq-sonar-coverage-breakdown/1", "status": "complete", "revision": HEAD,
            "tree": TREE, "analysis_id": ANALYSIS, "report_sha256": {"native-c-coverage.xml": verifier.digest(text)},
            "indexed_files": len(breakdown_files), "public_tracked_files": len(breakdown_files),
            "untracked_indexed_files": 0,
            "files": [{"path": name, "blob": self.tracked[name], "language": "cxx" if name in CXX else "go",
                       "measures": self.measures(name)} for name in breakdown_files],
        }
        self.write(text)
        mock = patch.object(verifier, "git_read", side_effect=self.git_read)
        self.git = mock.start()
        self.addCleanup(mock.stop)

    def source_entry(self, name):
        role = {TEST: "test-tu", HEADER: "header", "tools/quota-helper/Makefile": "support"}.get(name, "production-tu")
        return {"path": name, "git_blob": self.tracked[name], "sha256": verifier.digest(BYTES),
                "source_lines": 3, "bytes": len(BYTES), "role": role}

    @staticmethod
    def static_entries():
        units = [(name, "default", []) for name in [*PRODUCTION, TEST]]
        units += [(PRODUCTION[2], "fixture-main", ["-Dmain=start_helper"]),
                  (TEST, "coverage-format", ["-DQUOTA_TEST_WRAP_FORMAT"])]
        return [{"kind": kind, "unit": name, "variant": variant, "extra_flags": flags, "exit": 0,
                 "diagnostic_bytes": 0, "diagnostic_sha256": verifier.digest(b""),
                 "output_bytes": 1, "output_sha256": "c" * 64,
                 **({"findings": 0} if kind == "clang-analyze" else {})}
                for name, variant, flags in units for kind in ("gcc-compile", "clang-analyze")]

    @staticmethod
    def measures(name):
        return dict.fromkeys(COUNTS) if name == HEADER else {field: str(count) for field, count in COUNTS.items()}

    def write(self, xml=None):
        if xml is not None:
            (self.evidence / "native-c-coverage.xml").write_bytes(xml)
        (self.evidence / "native-c-coverage.json").write_bytes(encoded(self.native))
        (self.evidence / "native-c-static" / "receipt.json").write_bytes(encoded(self.static))
        (self.evidence / "coverage-breakdown.json").write_bytes(encoded(self.breakdown))
        (self.pages / "cxx-files-1.json").write_bytes(encoded(self.index))

    def git_read(self, root, *args):
        if args[0] == "rev-parse":
            return f"{HEAD}\n{TREE}\n".encode()
        if args[0] == "ls-tree":
            return "".join(f"100644 blob {blob}\t{name}\0" for name, blob in self.tracked.items()).encode()
        if args[0] == "cat-file" and args[-1] in self.tracked.values():
            return BYTES
        raise AssertionError(args)

    def verify(self):
        return verifier.verify(self.directory, HEAD, self.evidence, self.pages)

    def refuse(self, reason):
        self.write()
        with self.assertRaisesRegex(verifier.Refused, f"^{reason}$"):
            self.verify()

    def test_exact_head_all_languages_and_fixture_roles(self):
        receipt = self.verify()
        self.assertEqual(receipt["revision"], HEAD)
        self.assertEqual(receipt["analysis_id"], ANALYSIS)
        self.assertEqual(receipt["checked_cxx_files"], len(CXX))
        self.assertTrue(receipt["correspondence_verified"])
        self.assertEqual(verifier.git_identity(self.directory, "HEAD"), (HEAD, TREE))

    def test_malformed_source_identity_and_unsupported_track(self):
        original = copy.deepcopy(self.native)
        for key, value, expected in (
            ("sha256", "f" * 64, "c-source-identity"), ("git_blob", "a" * 40, "c-source-identity"),
            ("bytes", True, "count"), ("bytes", 1, "c-source-size"),
            ("role", "support", "c-inventory"),
        ):
            with self.subTest(key=key, expected=expected):
                self.native = copy.deepcopy(original)
                self.native["checkout_source_inventory"][0][key] = value
                self.refuse(expected)
        self.native = original
        self.tracked["new.mm"] = "d" * 40
        self.refuse("unsupported-c-family-source")
        del self.tracked["new.mm"]
        self.tracked["tools/quota-helper/other.c"] = "d" * 40
        self.refuse("unsupported-c-translation-unit")
        del self.tracked["tools/quota-helper/other.c"]
        del self.tracked[HEADER]
        self.refuse("c-source-incomplete")

    def test_wrong_head_mode_and_tree_handling(self):
        with self.assertRaisesRegex(verifier.Refused, "git-revision"):
            verifier.verify(self.directory, "f" * 40, self.evidence, self.pages)
        raw = self.git_read(self.directory, "ls-tree")
        for invalid, reason in (
            (raw[:-1], "git-tree-framing"), (raw + raw, "git-tree-entry"),
            (b"\0", "git-tree-empty"), (raw.replace(b"100644", b"120000", 1), "c-git-mode"),
        ):
            with self.subTest(reason=reason):
                self.git.side_effect = lambda root, *args: invalid if args[0] == "ls-tree" else self.git_read(root, *args)
                self.refuse(reason)
        self.git.side_effect = lambda root, *args: b"" if args[0] == "ls-tree" else self.git_read(root, *args)
        self.refuse("git-tree-framing")

    def test_comparator_stale_and_uncovered_receipts(self):
        original = copy.deepcopy(self.native)
        for field, value, reason in (
            ("status", "compared", "producer-identity"),
            ("checkout_revision", "f" * 40, "producer-revision"),
            ("measured_complete", False, "producer-measurement"),
            ("coverage_xml_role", "diagnostic-only", "producer-xml"),
            ("coverage_xml_sha256", "f" * 64, "producer-xml"),
        ):
            with self.subTest(field=field):
                self.native = copy.deepcopy(original)
                self.native[field] = value
                self.refuse(reason)
        self.native = copy.deepcopy(original)
        self.native["compared_sources"].pop()
        self.refuse("producer-files")
        self.native = copy.deepcopy(original)
        self.native["compared_sources"][0]["uncovered_conditions"] = 1
        self.refuse("producer-counts")
        self.native = copy.deepcopy(original)
        self.native["compared_sources"][0]["missed_lines"] = [1]
        self.refuse("producer-uncovered")
        self.native = original
        self.native["totals"]["conditions_to_cover"] = 42
        self.refuse("producer-totals")
        self.native["capture"]["steps"][1]["exit"] = 2
        self.refuse("producer-capture")

    def test_xml_strict_raw_scope_and_counters(self):
        xml = ET.tostring(self.xml)
        name = PRODUCTION[0].encode()
        for old, new, reason in (
            (b"<coverage", b'<!DOCTYPE coverage><coverage', "xml-declaration"),
            (b'version="1"', b'version="2"', "xml-root"),
            (name, b"untracked.c", "xml-file"),
            (PRODUCTION[1].encode(), name, "xml-file"),
            (b'covered="true"', b'covered="false"', "xml-uncovered"),
            (b'lineNumber="3"', b'lineNumber="1"', "xml-line"),
            (b'lineNumber="1"', b'lineNumber="9"', "xml-line"),
            (b'coveredBranches="2"', b'coveredBranches="1"', "xml-uncovered-branch"),
            (b'coveredBranches="2"', b'extra="2"', "xml-attributes"),
            (b'lineNumber="3" covered="true"', b'lineNumber="3" covered="true" extra="no"', "xml-attributes"),
        ):
            with self.subTest(reason=reason):
                candidate = xml.replace(old, new, 1)
                with self.assertRaisesRegex(verifier.Refused, f"^{reason}$"):
                    verifier.xml_coverage(candidate, verifier.rows(self.native["checkout_source_inventory"], "path"))
        self.xml[0].clear()
        self.xml[0].set("path", PRODUCTION[0])
        with self.assertRaisesRegex(verifier.Refused, "xml-empty-file"):
            verifier.xml_coverage(ET.tostring(self.xml), verifier.rows(self.native["checkout_source_inventory"], "path"))
        self.xml.remove(self.xml[0])
        with self.assertRaisesRegex(verifier.Refused, "xml-incomplete"):
            verifier.xml_coverage(ET.tostring(self.xml), verifier.rows(self.native["checkout_source_inventory"], "path"))

    def test_static_receipt_checks_and_compiler_inventory(self):
        original = copy.deepcopy(self.static)
        for owner, field, value, reason in (
            ("static", "passed", 1, "static-pass"),
            ("source", "expected_commit", None, "static-source"),
            ("source", "files_sha256", dict.fromkeys(CXX, "d" * 64), "static-source-hash"),
            ("gcc", "unit", "unknown.c", "static-step-identity"),
            ("gcc", "exit", 1, "static-step-failure"),
            ("gcc", "output_bytes", 0, "static-output"),
            ("clang", "findings", 1, "static-findings"),
        ):
            with self.subTest(field=field):
                self.static = copy.deepcopy(original)
                target = {"static": self.static, "source": self.static["source"],
                          "gcc": self.static["checks"][0], "clang": self.static["checks"][1]}[owner]
                target[field] = value
                self.refuse(reason)
        self.static = original
        self.static["checks"].pop()
        self.refuse("static-steps-incomplete")

    def test_page_identity_and_complete_scope(self):
        original = copy.deepcopy(self.index)
        for owner, field, value, reason in (
            ("project", "key", "wrong", "page-project"),
            ("paging", "pageIndex", 2, "page-position"),
            ("paging", "total", 4001, "page-total"),
            ("paging", "total", 1, "page-length"),
            ("component", "path", "untracked.c", "component-path"),
            ("component", "key", "cq:wrong.c", "component-identity"),
            ("component", "language", "c xx", "component-language"),
            ("component", "language", "cpp", "component-cxx-scope"),
            ("component", "qualifier", "UTS", "component-cxx-role"),
            ("component", "measures", [{"metric": "other", "value": "1"}], "component-cxx-metric"),
            ("component", "measures", [], "component-cxx-analysis"),
        ):
            with self.subTest(field=field):
                self.index = copy.deepcopy(original)
                target = {"project": self.index["baseComponent"], "paging": self.index["paging"],
                          "component": self.index["components"][0]}[owner]
                target[field] = value
                self.refuse(reason)
        self.index = copy.deepcopy(original)
        self.index["components"][1] = self.index["components"][0]
        self.refuse("component-path")
        self.index = page(original["components"][:-2])
        self.refuse("component-cxx-missing")
        self.index = original
        self.pages.chmod(0o755)
        self.refuse("page-directory")
        self.pages.chmod(0o700)
        (self.pages / "cxx-files-2.json").write_text("{}")
        self.refuse("page-inventory")

    def test_multi_page_readback(self):
        others = [f"additional/{number:03}.go" for number in range(495)]
        self.tracked.update(dict.fromkeys(others, "f" * 40))
        extra = [component(path, language="go") for path in others]
        items = self.index["components"] + extra
        self.index = page(items[:500], total=len(items))
        last = self.pages / "cxx-files-2.json"
        self.refuse("page-inventory")
        last.write_bytes(encoded(page(items[500:], index=2, total=len(items))))
        known = {name: ("100644", "blob", blob) for name, blob in self.tracked.items()}
        roles = verifier.c_paths(known)
        self.assertEqual(len(verifier.read_index(self.pages, known, roles)), len(items))
        last.write_bytes(encoded(page(items[500:-1], index=2, total=len(items)-1)))
        with self.assertRaisesRegex(verifier.Refused, "page-drift"):
            verifier.read_index(self.pages, known, roles)

    def test_breakdown_report_count_and_source_correspondence(self):
        original = copy.deepcopy(self.breakdown)
        for field, value, reason in (
            ("status", "partial", "breakdown-status"),
            ("tree", "f" * 40, "breakdown-revision"),
            ("analysis_id", "wrong", "breakdown-analysis"),
            ("report_sha256", {"native-c-coverage.xml": "f" * 64}, "breakdown-report"),
            ("indexed_files", 1, "breakdown-file-count"),
        ):
            with self.subTest(field=field):
                self.breakdown = copy.deepcopy(original)
                self.breakdown[field] = value
                self.refuse(reason)
        for field, value, reason in (
            ("blob", "f" * 40, "breakdown-file-identity"),
            ("measures", {**self.measures(PRODUCTION[0]), "lines_to_cover": None}, "sonar-count-missing"),
            ("measures", {**self.measures(PRODUCTION[0]), "uncovered_lines": "1"}, "sonar-counter-mismatch"),
            ("measures", {**self.measures(PRODUCTION[0]), "uncovered_conditions": "00"}, "decimal-count"),
        ):
            with self.subTest(field=field, reason=reason):
                self.breakdown = copy.deepcopy(original)
                self.breakdown["files"][0][field] = value
                self.refuse(reason)
        self.breakdown = copy.deepcopy(original)
        self.breakdown["files"].pop()
        self.refuse("breakdown-files")
        self.breakdown = original
        self.breakdown["files"][-2]["measures"] = dict.fromkeys(COUNTS, "0")
        self.write()
        self.assertTrue(self.verify()["correspondence_verified"])

    def test_bounded_regular_read_and_json_duplicate(self):
        target = self.evidence / "native-c-coverage.json"
        target.write_bytes(b'{"key":1,"key":2}')
        with self.assertRaisesRegex(verifier.Refused, "json-duplicate-key"):
            verifier.read_json(target)
        target.write_bytes(b"")
        with self.assertRaisesRegex(verifier.Refused, "file-bound"):
            verifier.read_json(target)
        alias = self.evidence / "alias"
        alias.symlink_to(target)
        with self.assertRaisesRegex(verifier.Refused, "file-path"):
            verifier.read_json(alias)

    def test_git_output_boundary(self):
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"reply")):
            self.assertEqual(REAL_GIT_READ(self.directory, "rev-parse", "HEAD"), b"reply")
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"x" * (verifier.LIMIT + 1))):
            with self.assertRaisesRegex(verifier.Refused, "git-output-bound"):
                REAL_GIT_READ(self.directory, "rev-parse", "HEAD")

    def test_cli_script_dispatch(self):
        script = verifier.__file__
        with patch.object(sys, "argv", [script]), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as stopped:
                runpy.run_path(script, run_name="__main__")
        self.assertEqual(stopped.exception.code, 2)

    def test_cli_redacted_result_and_failure(self):
        args = ["--revision", HEAD, "--evidence", str(self.evidence), "--pages", str(self.pages)]
        output, error = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(error):
            self.assertEqual(verifier.main(args), 0)
            self.static["passed"] = False
            self.write()
            self.assertEqual(verifier.main(args), 1)
            (self.evidence / "native-c-coverage.xml").unlink()
            self.assertEqual(verifier.main(args), 1)
        self.assertTrue(json.loads(output.getvalue())["correspondence_verified"])
        self.assertEqual(error.getvalue().splitlines(), ["cxx-import-readback-refused:static-pass",
                                                        "cxx-import-readback-refused:malformed-or-unavailable"])


REAL_GIT_READ = verifier.git_read


if __name__ == "__main__":
    unittest.main()
