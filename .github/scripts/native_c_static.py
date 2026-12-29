"""Bind the quota helper static analysis to one reviewed Linux checkout."""

import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import tempfile


HELPER = Path("tools/quota-helper")
MAIN = HELPER / "main.c"
IDENTITY_RUNTIME = HELPER / "tests/identity_runtime.c"
MODULE = Path(".github/scripts/native_c_static.py")
ORCHESTRATION = Path(".github/scripts/run-sonar-evidence.sh")
SYSTEM_TOOLS = Path("/usr/bin")
FLAGS = ("-std=c17", "-O2", "-D_FORTIFY_SOURCE=2", "-fstack-protector-strong",
         "-fPIE", "-Wall", "-Wextra", "-Wpedantic", "-Werror")
MAX_FILE = 1 << 20
SAFE_PATH = re.compile(r"[A-Za-z0-9_./-]{1,240}")
SHA = re.compile(r"[0-9a-f]{40}")


class Refused(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


def read_regular(path, maximum=MAX_FILE):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= maximum, "file-boundary")
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(descriptor, "rb") as stream:
        require(file_identity(os.fstat(stream.fileno())) == file_identity(info), "file-changed")
        data = stream.read(maximum + 1)
        require(file_identity(os.fstat(stream.fileno())) == file_identity(info), "file-changed")
    require(file_identity(path.lstat()) == file_identity(info), "file-changed")
    require(len(data) == info.st_size, "file-size")
    return data


def source_inputs(root):
    helper = root / HELPER
    require(helper.resolve(strict=True) == helper and helper.is_dir(), "source-directory")
    files = {HELPER / "Makefile", MODULE, ORCHESTRATION}
    for candidate in helper.rglob("*"):
        require(not candidate.is_symlink(), "source-alias")
        if candidate.suffix in {".c", ".h"}:
            files.add(candidate.relative_to(root))
            require(len(files) <= 64, "source-count")
    require(MAIN in files and IDENTITY_RUNTIME in files, "source-inventory")
    result = {}
    for path in sorted(files):
        require(SAFE_PATH.fullmatch(str(path)) is not None, "source-path")
        content = read_regular(root / path)
        require(bool(content), "empty-source")
        result[path] = content
    return result


def git(root, *args):
    environment = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0",
                   "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                   "GIT_NO_REPLACE_OBJECTS": "1", "GIT_NO_LAZY_FETCH": "1"}
    return subprocess.check_output(
        ["/usr/bin/git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", *args],
        cwd=root, env=environment, stderr=subprocess.DEVNULL, timeout=10,
    )


def checkout_identity(root, expected, inputs):
    require(Path(os.fsdecode(git(root, "rev-parse", "--show-toplevel")).strip()) == root, "checkout-root")
    commit, tree = git(root, "rev-parse", "HEAD", "HEAD^{tree}").decode("ascii").splitlines()
    require(SHA.fullmatch(commit) is not None and SHA.fullmatch(tree) is not None, "checkout-identity")
    raw_tree = git(root, "ls-tree", "-rz", commit, "--", str(HELPER), str(MODULE), str(ORCHESTRATION))
    require(len(raw_tree) <= MAX_FILE, "checkout-inventory")
    tracked = {}
    for entry in raw_tree.split(b"\0"):
        if not entry:
            continue
        header, raw_path = entry.split(b"\t", 1)
        mode, kind, blob = header.split()
        path = Path(os.fsdecode(raw_path))
        if path in inputs or path.suffix in {".c", ".h"}:
            require(mode in {b"100644", b"100755"} and kind == b"blob", "tracked-source-type")
            require(path not in tracked, "duplicate-tracked-source")
            object_id = blob.decode("ascii")
            require(SHA.fullmatch(object_id) is not None, "tracked-source-blob")
            tracked[path] = object_id
    require(commit == expected and tracked.keys() == inputs.keys(), "expected-source")
    for path, data in inputs.items():
        object_id = tracked[path]
        require(git(root, "cat-file", "-t", object_id) == b"blob\n", "tracked-source-type")
        # The bounded checkout read is the size limit for the tracked blob.
        require(git(root, "cat-file", "-s", object_id) == f"{len(data)}\n".encode("ascii"), "expected-source")
        require(git(root, "cat-file", "blob", object_id) == data, "expected-source")
    return {"commit": commit, "tree": tree, "expected_commit": expected, "inputs_match_checkout": True,
            "files_sha256": {str(path): sha(data) for path, data in inputs.items()}}


def tool(name):
    path = (SYSTEM_TOOLS / name).resolve(strict=True)
    require(path.is_file() and os.access(path, os.X_OK), "compiler-unavailable")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    version_output = subprocess.check_output(
        [path, "--version"], env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        stderr=subprocess.DEVNULL, timeout=10,
    )
    version = version_output.decode("ascii").splitlines()[0]
    require(re.fullmatch(r"[ -~]{1,256}", version) is not None, "compiler-version")
    return path, {"sha256": digest, "version": version}


def execute(executable, flags, unit, directory, log, home):
    environment = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": str(home), "TMPDIR": str(home)}
    with log.open("xb") as stream:
        return subprocess.run(
            ["/usr/bin/timeout", "--kill-after=5s", "30s", executable, *flags, str(unit)],
            cwd=directory, env=environment, stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, check=False,
        ).returncode


def measure(results, kind, executable, unit, variant, options, directory, scratch, output, clang_version):
    identifier = f"{unit.with_suffix('').as_posix().replace('/', '--')}-{variant}"
    log = scratch / (identifier + "-" + kind + ".log")
    product = scratch / (identifier + (".o" if kind == "gcc-compile" else ".plist"))
    flags = (*FLAGS, *options)
    action = ("-c",) if kind == "gcc-compile" else ("--analyze", "-Xanalyzer", "-analyzer-output=plist")
    status = execute(executable, (*flags, *action, "-o", str(product)), unit, directory, log, scratch)
    diagnostics = read_regular(log)
    receipt = {"kind": kind, "unit": str(unit), "variant": variant, "extra_flags": list(options),
               "exit": status, "diagnostic_bytes": len(diagnostics), "diagnostic_sha256": sha(diagnostics)}
    results.append(receipt)
    if product.exists():
        data = read_regular(product)
        receipt.update(output_bytes=len(data), output_sha256=sha(data))
    else:
        data = b""
    if kind == "clang-analyze" and data:
        parsed = plistlib.loads(data)
        require(isinstance(parsed, dict) and isinstance(parsed.get("diagnostics"), list), "clang-report-shape")
        receipt["findings"] = len(parsed["diagnostics"])
        require(parsed["diagnostics"] == [], "clang-findings")
    require(status == 0 and not diagnostics and bool(data), kind + "-incomplete-or-diagnostic")
    if kind == "clang-analyze":
        require(parsed == {"clang_version": clang_version, "diagnostics": [], "files": []}, "clang-report-not-clean")
        relative = Path("reports") / product.name
        (output / relative).write_bytes(data)
        receipt["report"] = str(relative)


def analyze(root, output, expected, receipt):
    inputs = source_inputs(root)
    receipt["source"] = checkout_identity(root, expected, inputs)
    gcc, gcc_identity = tool("gcc")
    clang, clang_identity = tool("clang")
    receipt["tools"] = {"gcc": gcc_identity, "clang": clang_identity}
    output.joinpath("reports").mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix=".cq-native-c-", dir=output.parent) as temporary:
        scratch = Path(temporary)
        directory = scratch / "source"
        for path, data in inputs.items():
            (directory / path).parent.mkdir(parents=True, exist_ok=True)
            (directory / path).write_bytes(data)
        units = [(path, "default", ()) for path in inputs if path.suffix == ".c"]
        units.append((MAIN, "fixture-main", ("-Dmain=start_helper",)))
        units.append((IDENTITY_RUNTIME, "coverage-format", ("-DQUOTA_TEST_WRAP_FORMAT",)))
        for unit, variant, options in units:
            measure(receipt["checks"], "gcc-compile", gcc, unit, variant, options, directory, scratch,
                    output, clang_identity["version"])
            measure(receipt["checks"], "clang-analyze", clang, unit, variant, options, directory, scratch,
                    output, clang_identity["version"])
    require(source_inputs(root) == inputs and checkout_identity(root, expected, inputs) == receipt["source"], "source-drift")
    require(tool("gcc") == (gcc, gcc_identity) and tool("clang") == (clang, clang_identity), "compiler-drift")


def main(arguments=None):
    output = None
    receipt = {"schema": "cq-native-c-static/1", "compiler_flags": list(FLAGS), "checks": [], "passed": False}
    try:
        require(sys.platform == "linux" and os.geteuid() != 0, "nonprivileged-linux-required")
        args = sys.argv[1:] if arguments is None else arguments
        require(len(args) == 2, "arguments")
        script = Path(__file__).resolve(strict=True)
        root = script.parents[2]
        require(script == root / MODULE, "script-location")
        output_path, expected = args
        require(SHA.fullmatch(expected) is not None, "expected-commit")
        target = Path(output_path)
        require(target.is_absolute() and target == target.parent.resolve(strict=True) / target.name
                and not target.is_relative_to(root), "output-location")
        target.mkdir(mode=0o700)
        output = target
        analyze(root, output, expected, receipt)
        receipt["passed"] = True
    except Refused as error:
        receipt["failure"] = str(error)
    except (OSError, ValueError, IndexError, subprocess.SubprocessError, plistlib.InvalidFileException):
        receipt["failure"] = "input-tool-or-report-unavailable"
    if output is not None:
        with (output / "receipt.json").open("x", encoding="utf-8") as stream:
            json.dump(receipt, stream, sort_keys=True, indent=2)
            stream.write("\n")
    if not receipt["passed"]:
        print("native-c-static-refused:" + receipt["failure"], file=sys.stderr)
    return 0 if receipt["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
