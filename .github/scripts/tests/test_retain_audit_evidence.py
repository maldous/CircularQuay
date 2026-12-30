"""Synthetic disclosure, identity, file-boundary and retention-only contracts."""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).parents[1] / "retain_audit_evidence.py"
SPEC = importlib.util.spec_from_file_location("retain_audit_evidence", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
RETAIN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RETAIN)


class RetentionContracts(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        # Keep synthetic paths canonical without weakening production's no-alias guard.
        self.root = Path(self.temporary.name).resolve(strict=True)
        self.source = self.root / "source"
        self.source.mkdir(mode=0o700)
        (self.source / "owned.go").write_text("package example\n")
        self.git("init", "-q")
        self.git("add", "owned.go")
        self.git("-c", "user.name=Synthetic", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "Synthetic source")
        self.commit = self.git("rev-parse", "HEAD").decode().strip()
        self.audit = self.root / "audit"
        self.audit.mkdir(mode=0o700)
        self.output = self.root / "retained"
        self.coverage = b"mode: atomic\ngithub.com/maldous/CircularQuay/owned.go:1.1,1.9 1 0\n"
        self.report = {
            "version": 1, "profile": "source", "commit": self.commit,
            "passed": False, "production_qualified": False,
            "checks": [{"name": "coverage", "status": "failed", "required": True,
                        "code": "coverage_below_threshold", "diagnostic": "must-not-retain"}],
            "source": {"commit": self.commit, "tree": self.git("rev-parse", "HEAD^{tree}").decode().strip(),
                       "manifest_sha256": "b" * 64, "files": ["must-not-retain"]},
            "tool_manifest": {"path": "/private/must-not-retain"},
            "limitations": ["must-not-retain"],
        }
        self.write_inputs()

    def git(self, *arguments: str) -> bytes:
        return subprocess.check_output(
            ["git", "-c", "core.hooksPath=" + os.devnull, "-C", str(self.source), *arguments],
            stderr=subprocess.DEVNULL,
        )

    def write_inputs(self) -> None:
        (self.audit / "coverage.out").write_bytes(self.coverage)
        (self.audit / "report.json").write_text(json.dumps(self.report))
        for path in self.audit.iterdir():
            path.chmod(0o600)

    def retain(self) -> dict:
        return RETAIN.retain(self.source, self.audit, self.output, self.commit)

    def test_retains_failed_result_without_raw_diagnostics_or_private_paths(self) -> None:
        result = self.retain()
        self.assertFalse(result["audit_passed"])
        self.assertEqual({"coverage.out", "metadata.json"}, {p.name for p in self.output.iterdir()})
        data = (self.output / "metadata.json").read_bytes()
        self.assertNotIn(b"must-not-retain", data)
        metadata = json.loads(data)
        self.assertTrue(metadata["retention_only"])
        self.assertFalse(metadata["production_qualified"])
        self.assertEqual(self.commit, metadata["commit"])
        self.assertEqual(64, len(metadata["coverage_sha256"]))
        self.assertEqual(self.coverage, (self.output / "coverage.out").read_bytes())
        self.assertEqual(0o700, self.output.stat().st_mode & 0o777)
        self.assertEqual(0o600, (self.output / "coverage.out").stat().st_mode & 0o777)

    def test_does_not_recompute_or_promote_original_pass_flag(self) -> None:
        self.report["passed"] = True
        self.report["checks"][0]["status"] = "passed"
        self.write_inputs()
        self.assertTrue(self.retain()["audit_passed"])

    def runtime_report(self) -> dict:
        return dict(self.report, go_version="go1.27.5", platform="linux/amd64", tool_manifest={
            "tools": [{"id": "go", "sha256": "d" * 64,
                       "declared_version": "go version go1.27.5 linux/amd64",
                       "path": "/private/must-not-retain",
                       "probe": {"id": "go", "status": "passed"}}]})

    def test_retains_only_validated_runtime_identity_without_tool_paths(self) -> None:
        result = RETAIN.report_metadata(json.dumps(self.runtime_report()).encode(), self.commit)
        self.assertEqual("go1.27.5", result["go_version"])
        self.assertEqual("linux/amd64", result["platform"])
        self.assertEqual("d" * 64, result["go_tool_sha256"])
        self.assertNotIn("must-not-retain", json.dumps(result))
        self.assertFalse(result["passed"])

    def test_rejects_invalid_runtime_identity_and_never_infers_missing_digest(self) -> None:
        for key, value in (("go_version", "private/path"), ("go_version", True),
                           ("platform", "linux/../../private")):
            with self.subTest(key=key):
                report = dict(self.runtime_report(), **{key: value})
                with self.assertRaises(RETAIN.InvalidEvidence):
                    RETAIN.report_metadata(json.dumps(report).encode(), self.commit)
        report = self.runtime_report()
        report["tool_manifest"]["tools"][0]["sha256"] = "not-a-digest"
        with self.assertRaises(RETAIN.InvalidEvidence):
            RETAIN.report_metadata(json.dumps(report).encode(), self.commit)
        report["tool_manifest"]["tools"][0]["probe"]["status"] = "failed"
        result = RETAIN.report_metadata(json.dumps(report).encode(), self.commit)
        self.assertNotIn("go_tool_sha256", result)
        self.assertNotIn("go_version", RETAIN.report_metadata(json.dumps(self.report).encode(), self.commit))

    def test_rejects_mismatched_commit(self) -> None:
        self.report["commit"] = "c" * 40
        self.write_inputs()
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()
        self.assertFalse(self.output.exists())

    def test_rejects_dirty_source_and_wrong_source_revision(self) -> None:
        (self.source / "owned.go").write_text("package changed\n")
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()
        with self.assertRaises(RETAIN.InvalidEvidence):
            RETAIN.tracked_source(self.source, "c" * 40)

    def test_foreign_git_environment_cannot_hide_dirty_selected_source(self) -> None:
        other = self.root / "other"
        subprocess.run(["git", "clone", "-q", str(self.source), str(other)], check=True)
        (self.source / "owned.go").write_text("package changed\n")
        with mock.patch.dict(os.environ, {"GIT_DIR": str(other / ".git"),
                                         "GIT_WORK_TREE": str(other),
                                         "GIT_INDEX_FILE": str(other / ".git/index")}):
            with self.assertRaises(RETAIN.InvalidEvidence):
                self.retain()
        self.assertFalse(self.output.exists())

    def test_rejects_report_tree_unrelated_to_verified_commit(self) -> None:
        self.report["source"]["tree"] = "a" * 40
        self.write_inputs()
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()
        self.assertFalse(self.output.exists())

    def test_rejects_pass_claim_with_a_required_failed_check(self) -> None:
        self.report["passed"] = True
        with self.assertRaises(RETAIN.InvalidEvidence):
            RETAIN.report_metadata(json.dumps(self.report).encode(), self.commit)

    def test_rejects_unowned_or_untracked_profile_paths(self) -> None:
        for name in ("/private/secret.go", "example.invalid/outside.go",
                     RETAIN.MODULE + "../owned.go", RETAIN.MODULE + "absent.go"):
            with self.subTest(name=name):
                self.coverage = f"mode: atomic\n{name}:1.1,1.9 1 0\n".encode()
                self.write_inputs()
                with self.assertRaises(RETAIN.InvalidEvidence):
                    self.retain()

    def test_rejects_bad_coverage_grammar_and_bounds(self) -> None:
        rows = (b"mode: other\n", b"mode: set\n", b"mode: atomic\nraw diagnostic\n",
                ("mode: atomic\n" + RETAIN.MODULE + "owned.go:0.1,1.9 1 0\n").encode(),
                ("mode: atomic\n" + RETAIN.MODULE + "owned.go:2.1,1.9 1 0\n").encode(),
                ("mode: atomic\n" + RETAIN.MODULE + "owned.go:1.1,1.9 1 18446744073709551616\n").encode())
        for content in rows:
            with self.subTest(content=content):
                with self.assertRaises(RETAIN.InvalidEvidence):
                    RETAIN.validate_coverage(content, {"owned.go"})

    def test_rejects_duplicate_keys_and_nonfinite_report_values(self) -> None:
        for content in (b'{"version":1,"version":1}', b'{"value":NaN}'):
            with self.subTest(content=content):
                with self.assertRaises(RETAIN.InvalidEvidence):
                    RETAIN.report_metadata(content, self.commit)

    def test_rejects_invalid_report_types_and_qualification_claims(self) -> None:
        for field, value in (("passed", 1), ("version", True), ("production_qualified", True),
                             ("profile", "enterprise"), ("checks", "raw diagnostic")):
            with self.subTest(field=field):
                changed = dict(self.report, **{field: value})
                with self.assertRaises(RETAIN.InvalidEvidence):
                    RETAIN.report_metadata(json.dumps(changed).encode(), self.commit)

    def test_rejects_invalid_check_and_source_identity_fields(self) -> None:
        for check in ({"name": "private/path", "status": "failed", "required": True},
                      {"name": "coverage", "status": "unknown", "required": True},
                      {"name": "coverage", "status": [], "required": True},
                      {"name": "coverage", "status": "failed", "required": 1}):
            with self.subTest(check=check):
                with self.assertRaises(RETAIN.InvalidEvidence):
                    RETAIN.safe_check(check)
        with self.assertRaises(RETAIN.InvalidEvidence):
            RETAIN.source_identity({"commit": self.commit, "tree": "private/path"}, self.commit)

    def test_bounds_files_without_creating_output(self) -> None:
        with mock.patch.object(RETAIN, "MAX_REPORT", 16):
            with self.assertRaises(RETAIN.InvalidEvidence):
                self.retain()
        with mock.patch.object(RETAIN, "MAX_COVERAGE", 16):
            with self.assertRaises(RETAIN.InvalidEvidence):
                self.retain()
        self.assertFalse(self.output.exists())

    def test_rejects_symlink_and_hardlink_inputs(self) -> None:
        path = self.audit / "coverage.out"
        path.unlink()
        target = self.root / "original"
        target.write_bytes(self.coverage)
        target.chmod(0o600)
        path.symlink_to(target)
        with self.assertRaises(OSError):
            self.retain()
        path.unlink()
        os.link(target, path)
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()

    @unittest.skipUnless(hasattr(os, "mkfifo"), "FIFO creation is unavailable on this platform")
    def test_rejects_fifo_without_blocking(self) -> None:
        path = self.audit / "coverage.out"
        path.unlink()
        os.mkfifo(path, 0o600)
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()

    def test_rejects_shared_permissions_and_symlink_directory(self) -> None:
        self.audit.chmod(0o755)
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()
        self.audit.chmod(0o700)
        alias = self.root / "alias"
        alias.symlink_to(self.audit, target_is_directory=True)
        with self.assertRaises(RETAIN.InvalidEvidence):
            RETAIN.retain(self.source, alias, self.output, self.commit)

    def test_never_overwrites_output_or_writes_inside_source(self) -> None:
        self.output.mkdir(mode=0o700)
        sentinel = self.output / "keep"
        sentinel.write_text("unchanged")
        with self.assertRaises(FileExistsError):
            self.retain()
        self.assertEqual("unchanged", sentinel.read_text())
        with self.assertRaises(RETAIN.InvalidEvidence):
            RETAIN.retain(self.source, self.audit, self.source / "new", self.commit)

    def test_cli_preserves_retention_only_success_and_constant_failure(self) -> None:
        command = [sys.executable, "-B", str(SCRIPT), "--source", str(self.source),
                   "--audit", str(self.audit), "--output", str(self.output),
                   "--expected-commit", self.commit]
        result = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assertEqual(0, result.returncode)
        self.assertFalse(json.loads(result.stdout)["audit_passed"])
        failed = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assertEqual(1, failed.returncode)
        self.assertEqual("Bounded audit evidence was not retained.\n", failed.stdout)
        self.assertEqual("", failed.stderr)


class SourceProducerContracts(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve(strict=True)
        self.source = self.root / "source"
        self.source.mkdir(mode=0o700)
        self.audit = self.root / "audit"
        self.audit.mkdir(mode=0o700)
        self.output = self.root / "retained"
        self.commit, self.tree = "1" * 40, "2" * 40
        owned = RETAIN.MODULE.encode() + b"owned.go:"
        covered = owned + b"1.1,1.9 2 5\n"
        uncovered = owned + b"2.1,2.9 1 0\n"
        self.raw = b"mode: atomic\n" + uncovered + owned + b"1.1,1.9 2 0\n" + covered
        self.canonical = b"mode: atomic\n" + covered + uncovered
        self.provenance = {
            "raw_bytes": len(self.raw), "raw_sha256": hashlib.sha256(self.raw).hexdigest(),
            "canonical_bytes": len(self.canonical), "canonical_sha256": hashlib.sha256(self.canonical).hexdigest(),
        }
        self.summary = {"covered_statements": 2, "total_statements": 3, "statement_percent": 200 / 3, "files": 1}
        self.report = {
            "version": 1, "profile": "source", "commit": self.commit,
            "source": {"commit": self.commit, "tree": self.tree, "manifest_sha256": "3" * 64},
            "passed": False, "production_qualified": False,
            "checks": [{"name": "statement_coverage", "status": "failed", "required": True,
                        "code": "coverage_below_100_percent"}],
            "coverage_provenance": dict(self.provenance), "coverage": dict(self.summary),
            "limitations": ["private fixture note"],
        }
        git = mock.patch.object(RETAIN, "git_output", side_effect=self.git_observation)
        git.start()
        self.addCleanup(git.stop)

    def git_observation(self, source: Path, *arguments: str) -> bytes:
        self.assertEqual(self.source, source)
        return {
            ("rev-parse", "--show-toplevel"): str(self.source).encode(),
            ("rev-parse", "HEAD"): self.commit.encode(),
            ("rev-parse", "HEAD^{tree}"): self.tree.encode(),
            ("status", "--porcelain", "--untracked-files=no"): b"",
            ("ls-files", "-z", "--", "*.go"): b"owned.go\0",
        }[arguments]

    def write_inputs(self) -> bytes:
        report = json.dumps(self.report).encode()
        for name, data in (("coverage.out", self.raw), ("report.json", report)):
            path = self.audit / name
            path.write_bytes(data)
            path.chmod(0o600)
        return report

    def retain(self, *, producer: bool = True) -> dict:
        return RETAIN.retain(self.source, self.audit, self.output, self.commit, producer=producer)

    def run_producer_cli(self) -> tuple[int, str, str]:
        argv = [str(SCRIPT), "--source", str(self.source), "--audit", str(self.audit),
                "--output", str(self.output), "--expected-commit", self.commit, "--producer"]
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exit_code = RETAIN.main()
        return exit_code, out.getvalue(), err.getvalue()

    def test_producer_retains_canonical_and_original_without_promoting_failed_audit(self) -> None:
        original_report = self.write_inputs()
        exit_code, out, err = self.run_producer_cli()
        self.assertEqual((0, ""), (exit_code, err))
        self.assertEqual({"retained_files": 4, "commit": self.commit, "audit_passed": False}, json.loads(out))
        self.assertEqual(self.canonical, (self.output / "coverage.out").read_bytes())
        self.assertEqual(self.raw, (self.output / "raw" / "coverage.out").read_bytes())
        receipt = json.loads((self.output / "raw" / "receipt.json").read_bytes())
        self.assertEqual(dict(self.provenance, version=1, role="source", commit=self.commit, tree=self.tree), receipt)
        metadata = json.loads((self.output / "metadata.json").read_bytes())
        self.assertEqual(self.provenance["canonical_sha256"], metadata["coverage_sha256"])
        self.assertEqual(hashlib.sha256(original_report).hexdigest(), metadata["original_report_sha256"])
        self.assertEqual(self.report["checks"], metadata["checks"])
        self.assertFalse(metadata["passed"])
        self.assertFalse(metadata["production_qualified"])
        self.assertNotIn("private fixture note", json.dumps(metadata))
        self.assertEqual(original_report, (self.audit / "report.json").read_bytes())
        self.assertEqual(self.raw, (self.audit / "coverage.out").read_bytes())

    def test_producer_bounds_raw_and_canonical_independently_of_legacy_input(self) -> None:
        self.write_inputs()
        with mock.patch.object(RETAIN, "MAX_RAW_COVERAGE", len(self.raw) - 1):
            with self.assertRaises(RETAIN.InvalidEvidence):
                self.retain()
        with mock.patch.object(RETAIN, "MAX_COVERAGE", len(self.canonical) - 1):
            with self.assertRaises(RETAIN.InvalidEvidence):
                self.retain()
        with mock.patch.object(RETAIN, "MAX_COVERAGE", len(self.canonical)):
            with self.assertRaises(RETAIN.InvalidEvidence):
                self.retain(producer=False)
            self.assertFalse(self.output.exists())
            self.retain()
        self.assertEqual(self.canonical, (self.output / "coverage.out").read_bytes())

    def test_producer_rejects_wrong_or_noncanonical_provenance(self) -> None:
        changes = (
            {"raw_bytes": 0}, {"raw_bytes": True}, {"raw_bytes": len(self.raw) - 1},
            {"canonical_bytes": float(len(self.canonical))}, {"canonical_bytes": len(self.canonical) + 1},
            {"raw_sha256": "a" * 64}, {"raw_sha256": self.provenance["raw_sha256"].upper()},
            {"canonical_sha256": 1}, {"canonical_sha256": "a" * 64}, {"unexpected": 1},
        )
        for changed in changes:
            with self.subTest(changed=changed):
                self.report["coverage_provenance"] = dict(self.provenance, **changed)
                self.write_inputs()
                with self.assertRaises(RETAIN.InvalidEvidence):
                    self.retain()
                self.assertFalse(self.output.exists())

    def test_producer_requires_provenance_without_falling_back(self) -> None:
        del self.report["coverage_provenance"]
        self.write_inputs()
        self.assertEqual((1, "Bounded audit evidence was not retained.\n", ""), self.run_producer_cli())
        self.assertFalse(self.output.exists())
        self.retain(producer=False)
        self.assertEqual(self.raw, (self.output / "coverage.out").read_bytes())
        self.assertFalse((self.output / "raw").exists())

    def test_producer_rejects_unowned_raw_rows_after_digest_verification(self) -> None:
        self.raw += RETAIN.MODULE.encode() + b"untracked.go:1.1,1.9 1 0\n"
        self.report["coverage_provenance"].update(
            raw_bytes=len(self.raw), raw_sha256=hashlib.sha256(self.raw).hexdigest())
        self.write_inputs()
        with self.assertRaises(ValueError):
            self.retain()
        self.assertFalse(self.output.exists())

    def test_producer_requires_exact_typed_statement_counts(self) -> None:
        for summary in (None, dict(self.summary, covered_statements=1), dict(self.summary, total_statements=4),
                        dict(self.summary, total_statements=float(self.summary["total_statements"])),
                        dict(self.summary, covered_statements=True)):
            with self.subTest(summary=summary):
                self.report["coverage"] = summary
                self.write_inputs()
                with self.assertRaises(RETAIN.InvalidEvidence):
                    self.retain()
                self.assertFalse(self.output.exists())

    def test_producer_requires_unique_required_check_agreeing_with_incomplete_coverage(self) -> None:
        check = self.report["checks"][0]
        cases = (
            [],
            [check, check],
            [dict(check, required=False)],
            [{"name": "statement_coverage", "status": "passed", "required": True}],
            [dict(check, code="coverage_missing_or_invalid")],
        )
        for checks in cases:
            with self.subTest(checks=checks):
                self.report["checks"] = checks
                self.write_inputs()
                with self.assertRaises(RETAIN.InvalidEvidence):
                    self.retain()
                self.assertFalse(self.output.exists())

    def test_producer_requires_passed_check_for_complete_coverage(self) -> None:
        self.raw = self.raw.replace(b"2.1,2.9 1 0", b"2.1,2.9 1 4")
        self.canonical = self.canonical.replace(b"2.1,2.9 1 0", b"2.1,2.9 1 4")
        provenance = self.report["coverage_provenance"]
        for name, data in (("raw", self.raw), ("canonical", self.canonical)):
            provenance[name + "_sha256"] = hashlib.sha256(data).hexdigest()
            provenance[name + "_bytes"] = len(data)
        self.report["coverage"] = dict(self.summary, covered_statements=3, statement_percent=100)
        self.write_inputs()
        with self.assertRaises(RETAIN.InvalidEvidence):
            self.retain()
        self.assertFalse(self.output.exists())

        self.report["checks"] = [{"name": "statement_coverage", "status": "passed", "required": True}]
        self.write_inputs()
        result = self.retain()
        self.assertFalse(result["audit_passed"])
        self.assertEqual(self.canonical, (self.output / "coverage.out").read_bytes())

    def test_producer_requires_report_source_to_match_checkout(self) -> None:
        original = self.report["source"]
        for source in (None, dict(original, tree="4" * 40)):
            with self.subTest(source=source):
                self.report["source"] = source
                self.write_inputs()
                with self.assertRaises(RETAIN.InvalidEvidence):
                    self.retain()
                self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
