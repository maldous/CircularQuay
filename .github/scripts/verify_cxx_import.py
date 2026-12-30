"""Verify CXX file and coverage correspondence inside a fenced Sonar readback."""

import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath


GIT_ID = re.compile(r"[a-f0-9]{40}")
SHA256 = re.compile(r"[a-f0-9]{64}")
DECIMAL = re.compile(r"0|[1-9][0-9]{0,8}")
ANALYSIS = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
LANGUAGE = re.compile(r"[a-zA-Z0-9_+.-]{1,32}")
C_FAMILY = frozenset(".c .cc .cpp .cxx .c++ .cp .h .hh .hpp .hxx .h++ .ipp .inl .tpp .m .mm .cu .cuh .ixx .cppm".split())
CXX = frozenset({".c", ".h"})
HELPER = PurePosixPath("tools/quota-helper")
PRODUCTION = {str(HELPER / f"{unit}.c") for unit in ("helper", "identity", "main", "quota")}
TESTS = HELPER / "tests"
COUNTERS = ("lines_to_cover", "uncovered_lines", "conditions_to_cover", "uncovered_conditions")
LIMIT = 8 << 20
PAGE_SIZE = 500
MAX_PAGES = 8


class Refused(ValueError):
    """A fixed refusal reason safe for workflow logs."""


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def read_file(path):
    require(path.is_absolute() and path.resolve(strict=True) == path, "file-path")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= LIMIT, "file-bound")
        data = stream.read(info.st_size + 1)
        after = os.fstat(stream.fileno())
    require(len(data) == info.st_size and (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            == (info.st_size, info.st_mtime_ns, info.st_ctime_ns) and os.path.samestat(info, path.lstat()), "file-changed")
    return data


def unique_object(pairs):
    document = {}
    for key, value in pairs:
        require(key not in document, "json-duplicate-key")
        document[key] = value
    return document


def read_json(path):
    return json.loads(read_file(path).decode("utf-8"), object_pairs_hook=unique_object)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git_read(root, *args):
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0",
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_NO_REPLACE_OBJECTS": "1"}
    result = subprocess.run(
        ["git", "-C", str(root), *args], env=env, check=True, timeout=10,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    require(len(result.stdout) <= LIMIT, "git-output-bound")
    return result.stdout


def git_identity(root, revision):
    head, tree = git_read(root, "rev-parse", "HEAD", "HEAD^{tree}").decode("ascii").splitlines()
    require(GIT_ID.fullmatch(head) and GIT_ID.fullmatch(tree), "git-identity")
    require(revision in {"HEAD", head}, "git-revision")
    return head, tree


def tracked_files(root, tree):
    items = {}
    raw = git_read(root, "ls-tree", "-rz", "--full-tree", tree).decode("utf-8")
    require(raw.endswith("\0"), "git-tree-framing")
    require(raw != "\0", "git-tree-empty")
    for record in raw.split("\0")[:-1]:
        header, name = record.split("\t", 1)
        mode, kind, blob = header.split()
        require(name not in items and GIT_ID.fullmatch(blob), "git-tree-entry")
        items[name] = (mode, kind, blob)
    return items


def c_paths(tracked):
    result = {}
    for name in tracked:
        path = PurePosixPath(name)
        if path.suffix.lower() not in C_FAMILY:
            continue
        require(path.suffix in CXX and path.is_relative_to(HELPER), "unsupported-c-family-source")
        if path.suffix == ".h":
            result[name] = "header"
        elif name in PRODUCTION:
            result[name] = "production-tu"
        else:
            require(path.is_relative_to(TESTS), "unsupported-c-translation-unit")
            result[name] = "test-tu"
    require(PRODUCTION <= result.keys() and {"test-tu", "header"} <= set(result.values()), "c-source-incomplete")
    return result


def rows(items, key):
    require(isinstance(items, list), "rows-shape")
    indexed = {}
    for row in items:
        identifier = row[key]
        require(isinstance(identifier, str) and identifier not in indexed, "row-key")
        indexed[identifier] = row
    return indexed


def source_record(root, entry, blob, role):
    mode, kind, name = blob
    require(mode in {"100644", "100755"} and kind == "blob", "c-git-mode")
    content = git_read(root, "cat-file", "blob", name)
    require(entry["role"] == role and entry["git_blob"] == name and entry["sha256"] == digest(content),
            "c-source-identity")
    require(integer(entry["bytes"]) == len(content) and integer(entry["source_lines"]) == len(content.splitlines()),
            "c-source-size")


def source_inventory(root, tree, native):
    tracked = tracked_files(root, tree)
    roles = c_paths(tracked)
    inventory = rows(native["checkout_source_inventory"], "path")
    require(roles.keys() == {path for path, row in inventory.items() if row["role"] != "support"}, "c-inventory")
    for name, role in roles.items():
        source_record(root, inventory[name], tracked[name], role)
    return tracked, roles, inventory


def integer(value):
    require(type(value) is int and 0 <= value <= 999_999_999, "count")
    return value


def decimal(value):
    require(isinstance(value, str) and DECIMAL.fullmatch(value), "decimal-count")
    return int(value)


def expected_static(roles):
    expected = {(name, "default"): [] for name, role in roles.items() if role != "header"}
    expected[(str(HELPER / "main.c"), "fixture-main")] = ["-Dmain=start_helper"]
    expected[(str(TESTS / "identity_runtime.c"), "coverage-format")] = ["-DQUOTA_TEST_WRAP_FORMAT"]
    return {(kind, *identity): flags for identity, flags in expected.items() for kind in ("gcc-compile", "clang-analyze")}


def check_static(receipt, revision, tree, roles, inventory):
    require(receipt["schema"] == "cq-native-c-static/1" and receipt["passed"] is True, "static-pass")
    source = receipt["source"]
    require((source["commit"], source["expected_commit"], source["tree"]) == (revision, revision, tree)
            and source["inputs_match_checkout"] is True, "static-source")
    require(all(source["files_sha256"][name] == inventory[name]["sha256"] for name in roles), "static-source-hash")
    expected = expected_static(roles)
    for step in receipt["checks"]:
        identity = (step["kind"], step["unit"], step["variant"])
        require(identity in expected and step["extra_flags"] == expected.pop(identity), "static-step-identity")
        require(integer(step["exit"]) == integer(step["diagnostic_bytes"]) == 0
                and step["diagnostic_sha256"] == digest(b""), "static-step-failure")
        require(integer(step["output_bytes"]) > 0 and SHA256.fullmatch(step["output_sha256"]), "static-output")
        if step["kind"] == "clang-analyze":
            require(integer(step["findings"]) == 0, "static-findings")
    require(not expected, "static-steps-incomplete")


def check_producer(native, revision, tree, xml):
    require(native["schema"] == "cq-native-c-coverage-producer/1" and native["status"] == "measured"
            and native["method"] == "local-gcc-synthetic-capture"
            and native["measured_scope"] == "quota-helper-production-translation-units", "producer-identity")
    require(native["checkout_revision"] == revision and native["checkout_tree"] == tree, "producer-revision")
    require(native["passed"] is True and native["measured_complete"] is True, "producer-measurement")
    require(native["coverage_xml_role"] == "same-job-synthetic-coverage"
            and native["coverage_xml_sha256"] == digest(xml), "producer-xml")
    steps = rows(native["capture"]["steps"], "step")
    require(steps.keys() == {"notes", "layout", "fixtures", "counters"}
            and all(integer(step["exit"]) == 0 for step in steps.values()), "producer-capture")


def xml_lines(file, source_lines):
    seen, conditions = set(), 0
    for line in file:
        attrs = line.attrib
        require(line.tag == "lineToCover" and len(line) == 0 and attrs.get("covered") == "true", "xml-uncovered")
        number = decimal(attrs["lineNumber"])
        require(1 <= number <= source_lines and number not in seen, "xml-line")
        seen.add(number)
        if "branchesToCover" in attrs:
            require(set(attrs) == {"lineNumber", "covered", "branchesToCover", "coveredBranches"}, "xml-attributes")
            branches = decimal(attrs["branchesToCover"])
            require(branches > 0 and decimal(attrs["coveredBranches"]) == branches, "xml-uncovered-branch")
            conditions += branches
        else:
            require(set(attrs) == {"lineNumber", "covered"}, "xml-attributes")
    require(bool(seen), "xml-empty-file")
    return dict(zip(COUNTERS, (len(seen), 0, conditions, 0)))


def xml_coverage(xml, inventory):
    text = xml.decode("utf-8")
    require("<!DOCTYPE" not in text and "<!ENTITY" not in text, "xml-declaration")
    root = ET.fromstring(text)
    require(root.tag == "coverage" and root.attrib == {"version": "1"}, "xml-root")
    result = {}
    for file in root:
        name = file.attrib["path"]
        require(file.tag == "file" and len(file.attrib) == 1 and name in PRODUCTION and name not in result, "xml-file")
        result[name] = xml_lines(file, inventory[name]["source_lines"])
    require(result.keys() == PRODUCTION, "xml-incomplete")
    return result


def counts(row):
    return {field: integer(row[field]) for field in COUNTERS}


def check_native_counts(native, measured, inventory):
    sources = rows(native["compared_sources"], "path")
    require(sources.keys() == PRODUCTION, "producer-files")
    for name, expected in measured.items():
        row = sources[name]
        require(row["checkout_source_sha256"] == inventory[name]["sha256"] and counts(row) == expected, "producer-counts")
        require(row["missed_lines"] == [] and row["missed_branch_outcomes"] == [], "producer-uncovered")
    totals = {field: sum(result[field] for result in measured.values()) for field in COUNTERS}
    require(totals == counts(native["totals"]), "producer-totals")


def read_index_page(pages, index):
    page = read_json(pages / f"cxx-files-{index}.json")
    require(page["baseComponent"]["key"] == "cq" and page["baseComponent"]["qualifier"] == "TRK", "page-project")
    paging = page["paging"]
    require(integer(paging["pageIndex"]) == index and integer(paging["pageSize"]) == PAGE_SIZE, "page-position")
    total = integer(paging["total"])
    require(1 <= total <= PAGE_SIZE * MAX_PAGES, "page-total")
    components = page["components"]
    remaining = total - (index - 1) * PAGE_SIZE
    require(remaining > 0 and isinstance(components, list) and len(components) == min(PAGE_SIZE, remaining), "page-length")
    return total, components


def check_component(component, tracked, roles, components):
    path = component["path"]
    require(isinstance(path, str) and path in tracked and path not in components, "component-path")
    qualifier = component["qualifier"]
    language = component.get("language", "unknown")
    require(component["key"] == "cq:" + path and qualifier in {"FIL", "UTS"}, "component-identity")
    require(isinstance(language, str) and LANGUAGE.fullmatch(language), "component-language")
    require((language == "cxx") == (path in roles), "component-cxx-scope")
    if path in roles:
        expected = "UTS" if PurePosixPath(path).is_relative_to(TESTS) else "FIL"
        require(qualifier == expected, "component-cxx-role")
        measures = rows(component.get("measures", []), "metric")
        require(measures.keys() <= {"ncloc"}, "component-cxx-metric")
        if measures:
            ncloc = decimal(measures["ncloc"]["value"])
        else:
            ncloc = 0
        require(qualifier == "UTS" or ncloc > 0, "component-cxx-analysis")
    components[path] = (qualifier, language)


def read_index(pages, tracked, roles):
    info = pages.stat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077, "page-directory")
    total, first = read_index_page(pages, 1)
    page_count = (total + PAGE_SIZE - 1) // PAGE_SIZE
    expected = {f"cxx-files-{number}.json" for number in range(1, page_count + 1)}
    require({path.name for path in pages.glob("cxx-files-*.json")} == expected, "page-inventory")
    components = {}
    for row in first:
        check_component(row, tracked, roles, components)
    for number in range(2, page_count + 1):
        page_total, batch = read_index_page(pages, number)
        require(page_total == total, "page-drift")
        for row in batch:
            check_component(row, tracked, roles, components)
    require(roles.keys() <= components.keys(), "component-cxx-missing")
    return components


def sonar_count(measures, field, expected):
    value = measures[field]
    if value is None:
        # A numerator is inapplicable when its measured denominator is zero.
        no_denominator = expected["conditions_to_cover"] == 0 if "conditions" in field else expected["lines_to_cover"] == 0
        require(expected[field] == 0 and no_denominator, "sonar-count-missing")
        return 0
    return decimal(value)


def check_breakdown(breakdown, revision, tree, xml, tracked, components, roles, measured):
    require(breakdown["schema"] == "cq-sonar-coverage-breakdown/1" and breakdown["status"] == "complete", "breakdown-status")
    require((breakdown["revision"], breakdown["tree"]) == (revision, tree), "breakdown-revision")
    require(ANALYSIS.fullmatch(breakdown["analysis_id"]) is not None, "breakdown-analysis")
    require(breakdown["report_sha256"]["native-c-coverage.xml"] == digest(xml), "breakdown-report")
    files = rows(breakdown["files"], "path")
    require(files.keys() == {path for path, row in components.items() if row[0] == "FIL"}, "breakdown-files")
    require(integer(breakdown["indexed_files"]) == integer(breakdown["public_tracked_files"]) == len(files)
            and integer(breakdown["untracked_indexed_files"]) == 0, "breakdown-file-count")
    for name, row in files.items():
        require(row["blob"] == tracked[name][2] and row["language"] == components[name][1], "breakdown-file-identity")
        if name in roles:
            # Declaration-only C headers have no GCC counters.
            expected = measured.get(name, dict.fromkeys(COUNTERS, 0))
            actual = {field: sonar_count(row["measures"], field, expected) for field in COUNTERS}
            require(actual == expected, "sonar-counter-mismatch")


def verify(root, revision, evidence, pages):
    revision, tree = git_identity(root, revision)
    native = read_json(evidence / "native-c-coverage.json")
    xml = read_file(evidence / "native-c-coverage.xml")
    breakdown = read_json(evidence / "coverage-breakdown.json")
    static = read_json(evidence / "native-c-static" / "receipt.json")
    check_producer(native, revision, tree, xml)
    tracked, roles, inventory = source_inventory(root, tree, native)
    measured = xml_coverage(xml, inventory)
    check_native_counts(native, measured, inventory)
    check_static(static, revision, tree, roles, inventory)
    components = read_index(pages, tracked, roles)
    check_breakdown(breakdown, revision, tree, xml, tracked, components, roles, measured)
    require(git_identity(root, revision) == (revision, tree), "git-drift")
    return {"schema": "cq-cxx-import-readback/1", "revision": revision, "tree": tree,
            "analysis_id": breakdown["analysis_id"], "correspondence_verified": True,
            "checked_cxx_files": len(roles), "coverage_xml_sha256": digest(xml)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--pages", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = verify(Path(__file__).resolve().parents[2], args.revision, args.evidence, args.pages)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, ET.ParseError, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, Refused) else "malformed-or-unavailable"
        print(f"cxx-import-readback-refused:{reason}", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
