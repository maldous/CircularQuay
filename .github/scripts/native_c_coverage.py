"""Compare quota-helper GCC counters and layouts without qualifying the input."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import sys
import xml.etree.ElementTree as ET
import zlib
from pathlib import Path
from typing import NamedTuple


HELPER = Path("tools/quota-helper")
SYSTEM_INCLUDE = Path("/usr/include")
UNITS = ("helper", "identity", "main", "quota")
SCHEMA = "cq-native-c-coverage-comparison/1"
PRODUCER_SCHEMA = "cq-native-c-coverage-producer/1"
GIT_ID = re.compile(r"[0-9a-f]{40}")
GCC_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")
PROTECTED_PATH = re.compile(r"[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*")
MAX_INPUT = 1 << 20
MAX_COUNT = (1 << 64) - 1
COUNTERS = ("lines_to_cover", "uncovered_lines", "conditions_to_cover", "uncovered_conditions")
INVALID = "native-c-coverage-evidence-invalid"
LAYOUT_MISMATCH = "native-c-coverage-layout-mismatch"
UNQUALIFIED = "native-c-coverage-comparison-only"
CAPTURE_ERROR = "native-c-coverage-capture-invalid"
TOOLS = ("gcc", "gcov", "make", "python3", "timeout")
COMPILE_FLAGS = ("-O0", "-g", "--coverage", "-fstack-protector-strong")
WARN_FLAGS = ("-std=c17", "-Wall", "-Wextra", "-Wpedantic", "-Werror")
GCOV_FLAGS = ("-b", "-j")


class InvalidEvidence(ValueError):
    """A fixed refusal code, without file names or raw evidence."""


def require(condition: bool, reason: str = INVALID) -> None:
    if not condition:
        raise InvalidEvidence(reason)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_regular(path: Path, maximum: int = MAX_INPUT) -> bytes:
    require(path.resolve(strict=True) == path and path.is_absolute())
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and 0 < before.st_size <= maximum)
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(maximum + 1)
        after = os.fstat(fd)
        named = path.lstat()
        require(len(data) == before.st_size and os.path.samestat(after, named))
        require((before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns))
    finally:
        os.close(fd)
    return data


def git_read(source: Path, *arguments: str) -> bytes:
    environment = {
        "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull, "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_REPLACE_OBJECTS": "1",
    }
    result = subprocess.run(["git", "-C", str(source), *arguments], env=environment, check=True,
                            capture_output=True, timeout=15)
    require(len(result.stdout) <= MAX_INPUT)
    return result.stdout


def source_kind(path: Path) -> str:
    if path.suffix == ".c":
        if path.parent == HELPER:
            require(path.stem in UNITS)
            return "production-tu"
        require(path.is_relative_to(HELPER / "tests"))
        return "test-tu"
    return "header" if path.suffix == ".h" else "support"


def inventory(source: Path, revision: str) -> tuple[str, list[dict]]:
    require(source.is_absolute() and source.resolve(strict=True) == source)
    require(GIT_ID.fullmatch(revision) is not None)
    head, tree = git_read(source, "rev-parse", "HEAD", "HEAD^{tree}").decode("ascii").splitlines()
    require(head == revision and GIT_ID.fullmatch(tree) is not None)
    data = git_read(source, "ls-tree", "-rz", "--full-tree", tree, "--", HELPER.as_posix())
    records = {}
    for entry in data.split(b"\0"):
        if not entry:
            continue
        header, name = entry.decode("utf-8").split("\t")
        mode, kind, blob = header.split()
        path = Path(name)
        require(mode in {"100644", "100755"} and kind == "blob" and GIT_ID.fullmatch(blob) is not None)
        require(PROTECTED_PATH.fullmatch(name) is not None and path.is_relative_to(HELPER) and name not in records)
        content = read_regular(source / path)
        require(content == git_read(source, "cat-file", "blob", blob))
        records[name] = {"path": name, "git_blob": blob, "sha256": digest(content), "bytes": len(content),
                         "source_lines": len(content.splitlines()), "role": source_kind(path)}
    disk = {path.relative_to(source).as_posix() for path in (source / HELPER).rglob("*")
            if path.is_symlink() or not path.is_dir()}
    require(disk == records.keys())
    require({name for name, row in records.items() if row["role"] == "production-tu"}
            == {(HELPER / f"{unit}.c").as_posix() for unit in UNITS})
    require(all(any(row["role"] == kind for row in records.values()) for kind in ("test-tu", "header")))
    return tree, [records[name] for name in sorted(records)]


def unique_object(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for name, value in pairs:
        require(name not in result)
        result[name] = value
    return result


def reject_constant(_value: str) -> None:
    raise InvalidEvidence(INVALID)


def report_paths(directory: Path) -> dict[str, Path]:
    paths = {unit: directory / f"{unit}-coverage.gcov.json.gz" for unit in UNITS}
    require(directory.is_absolute() and directory.resolve(strict=True) == directory)
    require(set(directory.iterdir()) == set(paths.values()))
    return paths


class Report(NamedTuple):
    version: str
    sha256: str
    object_name: str
    files: dict[str, dict]


def report_files(files: object, unit: str, root: Path) -> dict[str, dict]:
    require(isinstance(files, list) and bool(files))
    production = f"{unit}.c"
    result = {}
    for item in files:
        require(isinstance(item, dict) and isinstance(item.get("file"), str))
        filename = Path(item["file"])
        if root / filename == root / production:
            name = production
        else:
            # GCC may emit inline system-header counters. Keep their layout in
            # the evidence without counting them as repository coverage.
            require(filename.is_relative_to(SYSTEM_INCLUDE) and filename.suffix == ".h" and ".." not in filename.parts)
            name = filename.as_posix()
        require(name not in result)
        result[name] = item
    require(production in result)
    return result


def read_report(path: Path, unit: str, root: Path) -> Report:
    compressed = read_regular(path)
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as stream:
        data = stream.read(MAX_INPUT + 1)
    require(0 < len(data) <= MAX_INPUT)
    document = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=reject_constant)
    require(isinstance(document, dict) and document.get("format_version") == "1")
    version = document.get("gcc_version")
    require(isinstance(version, str) and GCC_VERSION.fullmatch(version) is not None)
    require(document.get("current_working_directory") == str(root))
    object_name = document.get("data_file")
    require(isinstance(object_name, str) and Path(object_name).name == f"{unit}-coverage.gcno")
    return Report(version, digest(compressed), object_name, report_files(document.get("files"), unit, root))


def exact_integer(value: object, minimum: int = 0, maximum: int = MAX_COUNT) -> int:
    require(type(value) is int and minimum <= value <= maximum)
    return value


class Function(NamedTuple):
    start_line: int
    start_column: int
    end_line: int
    end_column: int
    blocks: int
    executions: int


class Outcome(NamedTuple):
    fallthrough: bool
    throw: bool
    count: int


class Line(NamedTuple):
    function: str
    count: int
    outcomes: tuple[Outcome, ...]


def function_rows(document: dict, source_lines: int, layout: bool) -> dict[str, Function]:
    functions = document.get("functions")
    require(isinstance(functions, list) and bool(functions))
    result = {}
    for item in functions:
        require(isinstance(item, dict))
        name = item.get("name")
        require(isinstance(name, str) and bool(name) and name not in result)
        start = exact_integer(item.get("start_line"), 1, source_lines)
        end = exact_integer(item.get("end_line"), start, source_lines)
        blocks = exact_integer(item.get("blocks"), 1)
        executed_blocks = exact_integer(item.get("blocks_executed"), 0, blocks)
        executions = exact_integer(item.get("execution_count"))
        require((executed_blocks == 0) == (executions == 0))
        require(not layout or executions == 0)
        result[name] = Function(start, exact_integer(item.get("start_column")), end,
                                exact_integer(item.get("end_column")), blocks, executions)
    return result


def branch_outcomes(value: object) -> tuple[Outcome, ...]:
    require(isinstance(value, list))
    result = []
    for row in value:
        require(isinstance(row, dict) and set(row) == {"fallthrough", "throw", "count"})
        require(type(row["fallthrough"]) is bool and type(row["throw"]) is bool)
        result.append(Outcome(row["fallthrough"], row["throw"], exact_integer(row["count"])))
    return tuple(result)


def line_rows(document: dict, source_lines: int, functions: dict[str, Function], layout: bool) -> dict[int, Line]:
    lines = document.get("lines")
    require(isinstance(lines, list) and bool(lines))
    result = {}
    for item in lines:
        require(isinstance(item, dict))
        number = exact_integer(item.get("line_number"), 1, source_lines)
        name = item.get("function_name")
        require(number not in result and isinstance(name, str) and name in functions)
        function = functions[name]
        require(function.start_line <= number <= function.end_line and type(item.get("unexecuted_block")) is bool)
        count = exact_integer(item.get("count"))
        outcomes = branch_outcomes(item.get("branches"))
        require(not layout or count == 0)
        require(count == 0 or function.executions > 0)
        require(count > 0 or all(outcome.count == 0 for outcome in outcomes))
        result[number] = Line(name, count, outcomes)
    return result


def matching_lines(reference: dict, measured: dict, source_lines: int) -> dict[int, Line]:
    notes_functions = function_rows(reference, source_lines, True)
    measured_functions = function_rows(measured, source_lines, False)
    require({key: value[:-1] for key, value in measured_functions.items()}
            == {key: value[:-1] for key, value in notes_functions.items()}, LAYOUT_MISMATCH)
    notes = line_rows(reference, source_lines, notes_functions, True)
    actual = line_rows(measured, source_lines, measured_functions, False)
    require(actual.keys() == notes.keys(), LAYOUT_MISMATCH)
    for number, row in actual.items():
        expected = notes[number]
        require(row.function == expected.function and tuple(outcome[:2] for outcome in row.outcomes)
                == tuple(outcome[:2] for outcome in expected.outcomes), LAYOUT_MISMATCH)
    return actual


def coverage_xml_and_counts(xml: ET.Element, path: str, lines: dict[int, Line]) -> dict:
    output = ET.SubElement(xml, "file", path=path)
    totals = dict.fromkeys(COUNTERS, 0)
    missed_lines, missed_outcomes = [], []
    for number, row in sorted(lines.items()):
        missed = [index for index, outcome in enumerate(row.outcomes, 1) if outcome.count == 0]
        attributes = {"lineNumber": str(number), "covered": "true" if row.count else "false"}
        totals["lines_to_cover"] += 1
        totals["uncovered_lines"] += not row.count
        if not row.count:
            missed_lines.append(number)
        if row.outcomes:
            attributes.update(branchesToCover=str(len(row.outcomes)), coveredBranches=str(len(row.outcomes) - len(missed)))
            totals["conditions_to_cover"] += len(row.outcomes)
            totals["uncovered_conditions"] += len(missed)
        if missed:
            missed_outcomes.append({"line": number, "outcomes": missed})
        ET.SubElement(output, "lineToCover", attributes)
    require(totals["lines_to_cover"] > 0 and totals["conditions_to_cover"] > 0)
    return {**totals, "missed_lines": missed_lines, "missed_branch_outcomes": missed_outcomes}


def comparison_receipt(status: str, measured_complete: bool | None) -> dict:
    return {"schema": SCHEMA, "status": status, "method": "counter-layout-comparison",
            "measured_scope": "supplied-counters", "measured_complete": measured_complete,
            "passed": False, "qualified": False,
            "source_binding_authenticated": False, "denominator_binding_authenticated": False}


def evaluate(source: Path, revision: str, layout: Path, measured: Path, build: Path | None = None) -> tuple[bytes, dict]:
    tree, files = inventory(source, revision)
    identities = {row["path"]: row for row in files}
    notes_paths, measured_paths = report_paths(layout), report_paths(measured)
    root = ET.Element("coverage", version="1")
    label = ("Counter and layout comparison only. No qualification is established." if build is None
             else "Same-job GCC synthetic coverage for quota-helper production translation units. No independent approval.")
    root.append(ET.Comment(label))
    versions = set()
    results = []
    for unit in UNITS:
        notes = read_report(notes_paths[unit], unit, source / HELPER)
        actual = read_report(measured_paths[unit], unit, source / HELPER)
        versions.update((notes.version, actual.version))
        require(notes.object_name == actual.object_name and notes.files.keys() == actual.files.keys(), LAYOUT_MISMATCH)
        if build is not None:
            require(notes.object_name == str(build / f"{unit}-coverage.gcno"), CAPTURE_ERROR)
        production = f"{unit}.c"
        path = (HELPER / production).as_posix()
        identity = identities[path]
        lines = matching_lines(notes.files[production], actual.files[production], identity["source_lines"])
        system_headers = sorted(notes.files.keys() - {production})
        for header in system_headers:
            matching_lines(notes.files[header], actual.files[header], MAX_COUNT)
        counts = coverage_xml_and_counts(root, path, lines)
        results.append({"path": path, "checkout_source_sha256": identity["sha256"], "notes_report_sha256": notes.sha256,
                        "measured_report_sha256": actual.sha256, "compiler_system_headers": system_headers, **counts})
    require(len(versions) == 1)
    require(inventory(source, revision) == (tree, files))
    xml = ET.tostring(root, encoding="utf-8", xml_declaration=True) + b"\n"
    totals = {name: sum(row[name] for row in results) for name in COUNTERS}
    complete = totals["uncovered_lines"] == totals["uncovered_conditions"] == 0
    receipt = comparison_receipt("compared", complete)
    receipt.update(checkout_revision=revision, checkout_tree=tree, gcc_version=versions.pop(), gcov_format_version="1",
                   checkout_source_inventory=files, compared_sources=results, totals=totals,
                   coverage_xml_sha256=digest(xml), coverage_xml_role="diagnostic-only")
    return xml, receipt


def clean_checkout(source: Path, revision: str) -> tuple[str, list[dict]]:
    require(Path(os.fsdecode(git_read(source, "rev-parse", "--show-toplevel")).strip()) == source, CAPTURE_ERROR)
    require(not git_read(source, "-c", "core.fsmonitor=false", "status", "--porcelain=v1",
                         "--untracked-files=all", "--ignore-submodules=none"), CAPTURE_ERROR)
    return inventory(source, revision)


def capture_tools() -> dict[str, dict[str, str]]:
    identities = {}
    for name in TOOLS:
        path = (Path("/usr/bin") / name).resolve(strict=True)
        require(os.access(path, os.X_OK), CAPTURE_ERROR)
        identities[name] = {"path": str(path), "sha256": digest(read_regular(path, 32 << 20))}
    return identities


def capture_step(name: str, command: list[str], cwd: Path, home: Path, tools: dict) -> dict:
    log = home.parent / (name + ".log")
    environment = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": str(home), "TMPDIR": str(home)}
    with log.open("xb") as stream:
        result = subprocess.run([tools["timeout"]["path"], "--kill-after=5s", "120s", *command], cwd=cwd,
                                env=environment, stdin=subprocess.DEVNULL, stdout=stream,
                                stderr=subprocess.STDOUT, check=False)
    require(result.returncode == 0, "native-c-coverage-" + name + "-failed")
    data = read_regular(log) if log.stat().st_size else b""
    return {"step": name, "exit": result.returncode, "log_bytes": len(data), "log_sha256": digest(data)}


def artifact_hashes(paths: dict[str, Path]) -> dict[str, str]:
    return {name: digest(read_regular(path)) for name, path in paths.items()}


def build_artifacts(build: Path, measured: bool) -> dict[str, str]:
    suffixes = ("o", "gcno", "gcda") if measured else ("o", "gcno")
    paths = {f"{unit}-coverage.{suffix}": build / f"{unit}-coverage.{suffix}"
             for unit in UNITS for suffix in suffixes}
    observed = {path for suffix in ("o", "gcno", "gcda") for path in build.rglob("*." + suffix)}
    require(observed == set(paths.values()), CAPTURE_ERROR)
    return artifact_hashes(paths)


def capture_paths(source: Path, capture: Path, xml: Path, receipt: Path) -> None:
    require(os.geteuid() != 0, CAPTURE_ERROR)
    require(len({capture, xml, receipt}) == 3, CAPTURE_ERROR)
    for path in (capture, xml, receipt):
        require(path.is_absolute() and path == path.parent.resolve(strict=True) / path.name, CAPTURE_ERROR)
        require(not path.is_relative_to(source) and not os.path.lexists(path), CAPTURE_ERROR)


def produce(source: Path, revision: str, capture: Path, xml_path: Path, receipt_path: Path) -> tuple[bytes, dict]:
    capture_paths(source, capture, xml_path, receipt_path)
    checkout = clean_checkout(source, revision)
    tools = capture_tools()
    capture.mkdir(mode=0o700)
    build, home, layout, reports = (capture / name for name in ("build", "home", "layout", "reports"))
    for directory in (home, layout, reports):
        directory.mkdir(mode=0o700)
    make = [tools["make"]["path"], "-j1", "-C", str(source / HELPER), f"OUT={build}",
            "CC=" + tools["gcc"]["path"], "COVERAGE_FLAGS=" + " ".join(COMPILE_FLAGS),
            "WARN=" + " ".join(WARN_FLAGS)]
    gcov = [tools["gcov"]["path"], *GCOV_FLAGS, *(str(build / f"{unit}-coverage.gcno") for unit in UNITS)]

    steps = [capture_step("notes", make + ["coverage-notes"], source, home, tools)]
    notes_objects = build_artifacts(build, False)
    steps.append(capture_step("layout", gcov, layout, home, tools))
    notes_reports = artifact_hashes(report_paths(layout))
    require(build_artifacts(build, False) == notes_objects, CAPTURE_ERROR)

    steps.append(capture_step("fixtures", make + ["test-coverage"], source, home, tools))
    measured_objects = build_artifacts(build, True)
    require(all(measured_objects[name] == value for name, value in notes_objects.items()), CAPTURE_ERROR)
    steps.append(capture_step("counters", gcov, reports, home, tools))
    measured_reports = artifact_hashes(report_paths(reports))
    xml, receipt = evaluate(source, revision, layout, reports, build)

    require(build_artifacts(build, True) == measured_objects, CAPTURE_ERROR)
    require(artifact_hashes(report_paths(layout)) == notes_reports
            and artifact_hashes(report_paths(reports)) == measured_reports, CAPTURE_ERROR)
    require(clean_checkout(source, revision) == checkout and capture_tools() == tools, CAPTURE_ERROR)
    receipt.update(schema=PRODUCER_SCHEMA, method="local-gcc-synthetic-capture", status="measured",
                   measured_scope="quota-helper-production-translation-units", passed=receipt["measured_complete"],
                   coverage_xml_role="same-job-synthetic-coverage")
    receipt["capture"] = {
        "tools": tools, "compile_flags": [*COMPILE_FLAGS, *WARN_FLAGS, "-fPIE"], "main_defines": ["-Dmain=start_helper"],
        "gcov_flags": list(GCOV_FLAGS), "steps": steps, "notes_objects": notes_objects, "measured_objects": measured_objects,
        "layout_reports": notes_reports, "measured_reports": measured_reports,
    }
    return xml, receipt


def create_output(path: Path, content: bytes) -> None:
    require(path.is_absolute() and path.parent.resolve(strict=True) == path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(content)


def encoded_receipt(value: dict) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    for name in ("source", "xml", "receipt"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("layout", "reports", "produce"):
        parser.add_argument("--" + name, type=Path)
    parser.add_argument("--revision", required=True)
    args = parser.parse_args()
    try:
        if args.produce is not None:
            require(args.layout is None and args.reports is None)
            xml, receipt = produce(args.source, args.revision, args.produce, args.xml, args.receipt)
        else:
            require(args.layout is not None and args.reports is not None)
            xml, receipt = evaluate(args.source, args.revision, args.layout, args.reports)
        create_output(args.xml, xml)
        create_output(args.receipt, encoded_receipt(receipt))
        if args.produce is None:
            print(UNQUALIFIED, file=sys.stderr)
        return 0 if receipt["passed"] else 1
    except (OSError, ValueError, EOFError, RecursionError, subprocess.SubprocessError, zlib.error) as error:
        code = str(error) if isinstance(error, InvalidEvidence) else INVALID
        print(code, file=sys.stderr)
        try:
            refused = {**comparison_receipt("invalid", None), "failure_code": code}
            if args.produce is not None:
                require(not args.receipt.resolve().is_relative_to(args.source.resolve()), CAPTURE_ERROR)
                refused.update(schema=PRODUCER_SCHEMA, method="local-gcc-synthetic-capture")
            create_output(args.receipt, encoded_receipt(refused))
        except (OSError, InvalidEvidence):
            pass
        return 2


if __name__ == "__main__":
    sys.exit(main())
