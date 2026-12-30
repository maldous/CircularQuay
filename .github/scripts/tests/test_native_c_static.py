"""Exercise static-analysis accounting using owned bytes and inert tool replies."""

from contextlib import redirect_stderr
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import runpy
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

MODULE_PATH = Path(__file__).resolve().parents[1] / "native_c_static.py"
SPEC = importlib.util.spec_from_file_location("cq_native_c_static", MODULE_PATH)
native = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(native)
COMMIT = "a" * 40
TREE = "b" * 40
VERSION = "clang version owned-fixture"
CLEAN = {"clang_version": VERSION, "diagnostics": [], "files": []}


class NativeCStaticTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.workspace = Path(workspace.name).resolve()
        self.root = self.workspace / "checkout"
        self.output = self.workspace / "evidence"
        self.output.mkdir()
        self.scratch = self.workspace / "scratch"
        self.scratch.mkdir()
        self.inputs = {
            native.MODULE: b"owned Python module\n",
            native.ORCHESTRATION: b"owned shell orchestration\n",
            native.HELPER / "Makefile": b"owned build contract\n",
            native.MAIN: b"owned C source\n",
            native.IDENTITY_RUNTIME: b"owned C fixture\n",
            native.HELPER / "quota.h": b"owned C header\n",
        }
        for path, value in self.inputs.items():
            target = self.root / path
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_bytes(value)

    def object_ids(self):
        return {path: f"{index:040x}" for index, path in enumerate(self.inputs, start=1)}

    def tree_entries(self):
        output = []
        for path, blob in self.object_ids().items():
            output.append(f"100644 blob {blob}\t{path}\0".encode())
        output.append(b"100644 blob " + b"c" * 40 + b"\ttools/quota-helper/README.md\0")
        return b"".join(output)

    def identity_inputs(self, *, root=None, commit=COMMIT, tree=TREE, entries=None, blob_reads=None):
        if root is None:
            root = self.root
        if entries is None:
            entries = self.tree_entries()
        outputs = {
            ("rev-parse", "--show-toplevel"): os.fsencode(root) + b"\n",
            ("rev-parse", "HEAD", "HEAD^{tree}"): f"{commit}\n{tree}\n".encode(),
            ("ls-tree", "-rz", commit, "--", str(native.HELPER), str(native.MODULE), str(native.ORCHESTRATION)): entries,
        }
        for path, blob in self.object_ids().items():
            content = self.inputs[path]
            outputs[("cat-file", "-t", blob)] = b"blob\n"
            outputs[("cat-file", "-s", blob)] = f"{len(content)}\n".encode("ascii")
            outputs[("cat-file", "blob", blob)] = content
        if blob_reads is not None:
            outputs.update(blob_reads)

        def fixture(checkout, *arguments):
            self.assertEqual(checkout, self.root)
            return outputs[arguments]

        return fixture

    def test_read_regular_owns_descriptor_and_name(self):
        file = self.root / native.MAIN
        self.assertEqual(native.read_regular(file), self.inputs[native.MAIN])
        alias = self.workspace / "alias.c"
        alias.symlink_to(file)
        with self.assertRaisesRegex(native.Refused, "file-boundary"):
            native.read_regular(alias)
        hard = self.workspace / "hard.c"
        os.link(file, hard)
        with self.assertRaisesRegex(native.Refused, "file-boundary"):
            native.read_regular(file)
        hard.unlink()
        with self.assertRaisesRegex(native.Refused, "file-boundary"):
            native.read_regular(file, maximum=1)
        for identities in ([1, 2], [1, 1, 2, 1], [1, 1, 1, 1, 2, 1]):
            with patch.object(native, "file_identity", side_effect=identities):
                with self.assertRaisesRegex(native.Refused, "file-changed"):
                    native.read_regular(file)
        reference = os.fdopen
        with patch.object(native, "file_identity", return_value=1), patch.object(native.os, "fdopen") as fdopen:
            # Supply a bounded read result on the actual owned descriptor while
            # preserving its context-manager lifetime.
            fdopen.side_effect = lambda *args: ShortStream(reference(*args))
            with self.assertRaisesRegex(native.Refused, "file-size"):
                native.read_regular(file)

    def test_input_registry_validates_names_and_required_variants(self):
        self.assertEqual(native.source_inputs(self.root), self.inputs)
        main = self.root / native.MAIN
        main.unlink()
        with self.assertRaisesRegex(native.Refused, "source-inventory"):
            native.source_inputs(self.root)
        main.write_bytes(b"")
        with self.assertRaisesRegex(native.Refused, "empty-source"):
            native.source_inputs(self.root)
        main.write_bytes(self.inputs[native.MAIN])
        invalid = self.root / native.HELPER / "space file.c"
        invalid.write_bytes(b"owned file\n")
        with self.assertRaisesRegex(native.Refused, "source-path"):
            native.source_inputs(self.root)
        invalid.unlink()
        alias = self.root / native.HELPER / "alias.h"
        alias.symlink_to(main)
        with self.assertRaisesRegex(native.Refused, "source-alias"):
            native.source_inputs(self.root)
        alias.unlink()
        root_alias = self.workspace / "alias-checkout"
        root_alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(native.Refused, "source-directory"):
            native.source_inputs(root_alias)
        for index in range(65):
            (self.root / native.HELPER / f"owned{index}.c").touch()
        with self.assertRaisesRegex(native.Refused, "source-count"):
            native.source_inputs(self.root)

    def test_checkout_uses_exact_commit_and_every_registered_blob(self):
        entries = self.tree_entries()
        with patch.object(native, "git", side_effect=self.identity_inputs()) as git:
            identity = native.checkout_identity(self.root, COMMIT, self.inputs)
        self.assertTrue(identity["inputs_match_checkout"])
        self.assertEqual(identity["files_sha256"], {str(p): native.sha(v) for p, v in self.inputs.items()})
        self.assertEqual([call.args[1:] for call in git.call_args_list if call.args[1] == "cat-file"], [
            ("cat-file", mode, blob) for blob in self.object_ids().values() for mode in ("-t", "-s", "blob")
        ])
        blob = self.object_ids()[native.MAIN]
        for kwargs, expected, error in (
            ({"root": self.workspace}, COMMIT, "checkout-root"),
            ({"tree": "wrong"}, COMMIT, "checkout-identity"),
            ({"entries": b"x" * (native.MAX_FILE + 1)}, COMMIT, "checkout-inventory"),
            ({"entries": entries.replace(b"100644 blob", b"120000 blob", 1)}, COMMIT, "tracked-source-type"),
            ({"entries": entries.replace(blob.encode("ascii"), b"z" * 40)}, COMMIT, "tracked-source-blob"),
            ({"entries": entries + entries}, COMMIT, "duplicate-tracked-source"),
            ({"entries": b""}, COMMIT, "expected-source"),
            ({}, "f" * 40, "expected-source"),
            ({"blob_reads": {("cat-file", "-t", blob): b"tag\n"}}, COMMIT, "tracked-source-type"),
            ({"blob_reads": {("cat-file", "blob", blob): b"other C source\n"}}, COMMIT, "expected-source"),
        ):
            with self.subTest(error=error), patch.object(native, "git", side_effect=self.identity_inputs(**kwargs)):
                with self.assertRaisesRegex(native.Refused, error):
                    native.checkout_identity(self.root, expected, self.inputs)

    def test_checkout_refuses_oversized_tracked_blob_before_read(self):
        blob = self.object_ids()[native.MAIN]
        fixture = self.identity_inputs(blob_reads={
            ("cat-file", "-s", blob): f"{native.MAX_FILE + 1}\n".encode("ascii"),
        })
        with patch.object(native, "git", side_effect=fixture) as git:
            with self.assertRaisesRegex(native.Refused, "expected-source"):
                native.checkout_identity(self.root, COMMIT, self.inputs)
        self.assertEqual(git.call_args.args, (self.root, "cat-file", "-s", blob))

    def test_subprocess_adapter_arguments_are_fixed(self):
        with patch.object(native.subprocess, "check_output", return_value=b"owned\n") as process:
            self.assertEqual(native.git(self.root, "rev-parse", "HEAD"), b"owned\n")
        args, kwargs = process.call_args
        self.assertEqual(args[0], ["/usr/bin/git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "rev-parse", "HEAD"])
        self.assertEqual(kwargs["cwd"], self.root)
        self.assertEqual(kwargs["env"]["GIT_NO_REPLACE_OBJECTS"], "1")
        self.assertEqual(kwargs["env"]["GIT_NO_LAZY_FETCH"], "1")
        self.assertEqual(kwargs["timeout"], 10)

        def compiler_fixture(command, **options):
            self.assertEqual(command, ["/usr/bin/timeout", "--kill-after=5s", "30s", Path("/not-executed"), "-c", str(native.MAIN)])
            self.assertEqual(options["stdin"], subprocess.DEVNULL)
            self.assertEqual(options["env"], {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": str(self.scratch), "TMPDIR": str(self.scratch)})
            self.assertIs(options["stdout"], options["stderr"])
            options["stdout"].write(b"owned diagnostic")
            return SimpleNamespace(returncode=7)

        log = self.output / "one.log"
        with patch.object(native.subprocess, "run", side_effect=compiler_fixture):
            self.assertEqual(native.execute(Path("/not-executed"), ("-c",), native.MAIN, self.root, log, self.scratch), 7)
        self.assertEqual(log.read_bytes(), b"owned diagnostic")

    def test_tool_binding_uses_owned_file_and_bounded_version(self):
        tool = self.workspace / "clang"
        tool.write_bytes(b"owned inert file")
        with patch.object(native, "SYSTEM_TOOLS", self.workspace), patch.object(native.subprocess, "check_output") as process:
            with self.assertRaisesRegex(native.Refused, "compiler-unavailable"):
                native.tool("clang")
            process.assert_not_called()
            tool.chmod(0o700)
            process.return_value = (VERSION + "\n").encode()
            path, identity = native.tool("clang")
            self.assertEqual(path, tool)
            self.assertEqual(identity, {"version": VERSION, "sha256": native.sha(tool.read_bytes())})
            process.return_value = b"owned\x00\n"
            with self.assertRaisesRegex(native.Refused, "compiler-version"):
                native.tool("clang")

    def test_analyzer_refuses_missing_diagnostics_findings_and_malformed_reports(self):
        (self.output / "reports").mkdir()
        cases = (
            (None, b"", 0, "clang-analyze-incomplete-or-diagnostic"),
            (CLEAN, b"owned diagnostic", 0, "clang-analyze-incomplete-or-diagnostic"),
            (CLEAN, b"", 1, "clang-analyze-incomplete-or-diagnostic"),
            ({"diagnostics": "owned wrong type"}, b"", 0, "clang-report-shape"),
            (dict(CLEAN, diagnostics=[{}]), b"", 0, "clang-findings"),
            (dict(CLEAN, files=["owned"]), b"", 0, "clang-report-not-clean"),
        )
        for index, (report, diagnostic, status, error) in enumerate(cases):
            results = []
            with self.subTest(error=error), patch.object(native, "execute", self.compiler_fixture(report, diagnostic, status)):
                with self.assertRaisesRegex(native.Refused, error):
                    native.measure(results, "clang-analyze", Path("/not-executed"), native.MAIN, f"case-{index}",
                                   (), self.root, self.scratch, self.output, VERSION)
            self.assertNotIn("report", results[0])
        self.assertEqual(list((self.output / "reports").iterdir()), [])

    def compiler_fixture(self, report=CLEAN, diagnostic=b"", status=0):
        def execute(_executable, flags, unit, directory, log, _home):
            self.assertEqual((directory / unit).read_bytes(), self.inputs[unit])
            self.assertEqual(flags[:len(native.FLAGS)], native.FLAGS)
            log.write_bytes(diagnostic)
            if "--analyze" in flags:
                if report is not None:
                    Path(flags[-1]).write_bytes(plistlib.dumps(report))
            else:
                self.assertIn("-c", flags)
                Path(flags[-1]).write_bytes(b"owned synthetic object")
            return status
        return execute

    def test_analysis_keeps_exact_variant_and_report_registry(self):
        receipt = {"checks": []}

        def tools(name):
            return Path(f"/not-executed/{name}"), {"version": VERSION, "sha256": "c" * 64}

        with patch.object(native, "git", side_effect=self.identity_inputs()), patch.object(native, "tool", side_effect=tools), patch.object(native, "execute", self.compiler_fixture()):
            native.analyze(self.root, self.output, COMMIT, receipt)
        checks = receipt["checks"]
        self.assertEqual(len(checks), 8)
        self.assertEqual({(row["unit"], row["variant"], tuple(row["extra_flags"])) for row in checks}, {
            (str(native.MAIN), "default", ()), (str(native.IDENTITY_RUNTIME), "default", ()),
            (str(native.MAIN), "fixture-main", ("-Dmain=start_helper",)),
            (str(native.IDENTITY_RUNTIME), "coverage-format", ("-DQUOTA_TEST_WRAP_FORMAT",)),
        })
        for row in checks:
            self.assertEqual(row["diagnostic_bytes"], 0)
            self.assertEqual(row["exit"], 0)
            if row["kind"] == "clang-analyze":
                self.assertEqual(row["findings"], 0)
                data = (self.output / row["report"]).read_bytes()
                self.assertEqual(plistlib.loads(data), CLEAN)
                self.assertEqual(row["output_sha256"], native.sha(data))
        self.assertEqual(len(list((self.output / "reports").iterdir())), 4)

    def test_analysis_detects_changed_source_and_compiler(self):
        gcc = (Path("/owned-gcc"), {"version": VERSION})
        clang = (Path("/owned-clang"), {"version": VERSION})
        for error, inventories, tools in (
            ("source-drift", [self.inputs, {}], [gcc, clang]),
            ("compiler-drift", [self.inputs, self.inputs], [gcc, clang, gcc, gcc]),
        ):
            destination = self.workspace / error
            destination.mkdir()
            with patch.object(native, "source_inputs", side_effect=inventories), patch.object(native, "checkout_identity", return_value={"commit": COMMIT}), patch.object(native, "tool", side_effect=tools), patch.object(native, "measure"):
                with self.assertRaisesRegex(native.Refused, error):
                    native.analyze(self.root, destination, COMMIT, {"checks": []})

    def test_entrypoint_refuses_invalid_admission_without_compiling(self):
        alias = self.root / native.MODULE.with_name("other.py")
        alias.write_bytes(b"owned")
        target = self.workspace / "new-evidence"
        for args, script, uid, error in (
            ([str(target), COMMIT], self.root / native.MODULE, 0, "nonprivileged-linux-required"),
            ([], self.root / native.MODULE, 1000, "arguments"),
            ([str(target), COMMIT], alias, 1000, "script-location"),
            ([str(target), "wrong"], self.root / native.MODULE, 1000, "expected-commit"),
            ([str(self.root / "inside"), COMMIT], self.root / native.MODULE, 1000, "output-location"),
            (["relative-path", COMMIT], self.root / native.MODULE, 1000, "output-location"),
            ([str(self.output), COMMIT], self.root / native.MODULE, 1000, "input-tool-or-report-unavailable"),
        ):
            message = io.StringIO()
            with patch.object(native, "__file__", str(script)), patch.object(native.os, "geteuid", return_value=uid), patch.object(native, "analyze") as analysis, redirect_stderr(message):
                self.assertEqual(native.main(args), 1)
            analysis.assert_not_called()
            self.assertEqual(message.getvalue(), f"native-c-static-refused:{error}\n")
        self.assertEqual(list(self.output.iterdir()), [])
        self.assertFalse(target.exists())

    def test_entrypoint_retains_success_and_failure_receipts(self):
        for stage, error in (("complete", None), ("refused", native.Refused("owned-refusal")), ("unavailable", OSError("private detail"))):
            target = self.workspace / stage
            message = io.StringIO()
            with patch.object(native, "__file__", str(self.root / native.MODULE)), patch.object(native.os, "geteuid", return_value=1000), patch.object(native, "analyze", side_effect=error) as analysis, redirect_stderr(message):
                self.assertEqual(native.main([str(target), COMMIT]), int(error is not None))
            self.assertEqual(analysis.call_args.args[:3], (self.root, target, COMMIT))
            receipt = json.loads((target / "receipt.json").read_bytes())
            self.assertEqual(receipt["schema"], "cq-native-c-static/1")
            self.assertEqual(receipt["passed"], error is None)
            self.assertNotIn("private detail", message.getvalue())
        self.assertEqual(json.loads((self.workspace / "refused/receipt.json").read_bytes())["failure"], "owned-refusal")
        self.assertEqual(json.loads((self.workspace / "unavailable/receipt.json").read_bytes())["failure"], "input-tool-or-report-unavailable")

    def test_direct_module_entrypoint_denies_missing_arguments(self):
        with patch.object(sys, "argv", [str(MODULE_PATH)]), patch.object(os, "geteuid", return_value=1000), redirect_stderr(io.StringIO()) as message:
            with self.assertRaises(SystemExit) as stopped:
                runpy.run_path(str(MODULE_PATH), run_name="__main__")
        self.assertEqual(stopped.exception.code, 1)
        self.assertEqual(message.getvalue(), "native-c-static-refused:arguments\n")


class ShortStream:
    def __init__(self, stream):
        self.stream = stream

    def __enter__(self):
        self.stream.__enter__()
        return self

    def __exit__(self, *args):
        return self.stream.__exit__(*args)

    def fileno(self):
        return self.stream.fileno()

    def read(self, maximum):
        return self.stream.read(maximum)[:-1]


if __name__ == "__main__":
    unittest.main()
