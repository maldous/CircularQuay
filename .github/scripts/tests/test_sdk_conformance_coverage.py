"""Owned V8 receipts for the official SDK conformance coverage contract."""

import copy
import hashlib
import importlib.util
import io
import json
import os
import runpy
import sys
import tempfile
import unittest
from contextlib import contextmanager, redirect_stderr
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'sdk_conformance_coverage.py'
SPEC = importlib.util.spec_from_file_location('cq_sdk_conformance_coverage', SCRIPT)
assert SPEC is not None and SPEC.loader is not None
C = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(C)

SOURCE_BYTES = "export const glyph = '𝄞';\n".encode()
SOURCE = {'bytes': len(SOURCE_BYTES), 'sha256': hashlib.sha256(SOURCE_BYTES).hexdigest(),
          'units': len(SOURCE_BYTES.decode().encode('utf-16-le')) // 2}
COMMIT, TREE, HEAD, BLOB = 'a' * 40, 'b' * 40, 'c' * 40, 'd' * 40
NODE = {'version': 'v24.22.2', 'platform': 'linux', 'arch': 'x64',
        'sha256': 'e' * 64, 'bytes': 10}


def segment(start, end, count):
    return {'startOffset': start, 'endOffset': end, 'count': count}


def function(name, precise, *ranges):
    return {'functionName': name, 'isBlockCoverage': precise, 'ranges': list(ranges)}


def name_digest(name):
    return hashlib.sha256(name.encode()).hexdigest()


class ConformanceCoverageTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / 'owned checkout%'
        self.target = self.root / C.TARGET
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(SOURCE_BYTES)
        self.raw = self.root.parent / 'raw'
        self.raw.mkdir(mode=0o700)
        self.report_path = self.raw / 'coverage-100-1700000000000-0.json'
        self.runner_temp = self.root.parent / 'runner-temp'
        self.runner_temp.mkdir()
        self.output = self.runner_temp / 'cq-sdk-js'
        self.node_path = str(self.root.parent / 'owned-node')
        self.env = {'GITHUB_WORKSPACE': str(self.root), 'RUNNER_TEMP': str(self.runner_temp),
                    'GITHUB_REPOSITORY': 'maldous/CircularQuay', 'GITHUB_REPOSITORY_ID': '1444116753',
                    'GITHUB_JOB': 'typescript', 'GITHUB_EVENT_NAME': 'pull_request',
                    'GITHUB_RUN_ID': '1234', 'GITHUB_RUN_ATTEMPT': '2', 'GITHUB_SHA': COMMIT,
                    'CQ_PR_HEAD': HEAD}
        self.files = {C.TARGET: SOURCE.copy()}
        self.source = {'commit': COMMIT, 'tree': TREE}
        self.pins = {}
        for name in C.PINS:
            content = f'owned source fixture for {name}\n'.encode()
            path = self.root / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(content)
            self.pins[name] = hashlib.sha256(content).hexdigest()
        self.script = {'scriptId': '42', 'url': self.target.as_uri(), 'functions': [
            function('', True, segment(0, SOURCE['units'], 1)),
            function('owned-runtime-label', True, segment(3, 16, 2), segment(8, 11, 0)),
            function('owned-uninvoked-label', False, segment(17, 23, 0)),
        ]}
        self.document = {'result': [
            {'scriptId': '2', 'url': 'node:private-runtime', 'functions': []},
            self.script,
            {'scriptId': '3', 'url': 'https://remote.example.invalid/private-path', 'functions': []},
        ], 'timestamp': 1700000000.1, 'source-map-cache': {'owned-private-map': 'not retained'}}
        self.functions = [
            {'kind': 'script', 'name_sha256': name_digest(''), 'anonymous': True,
             'block': True, 'ranges': [[0, SOURCE['units'], 1]]},
            {'kind': 'function', 'name_sha256': name_digest('owned-runtime-label'), 'anonymous': False,
             'block': True, 'ranges': [[3, 16, 2], [8, 11, 0]]},
            {'kind': 'function', 'name_sha256': name_digest('owned-uninvoked-label'), 'anonymous': False,
             'block': False, 'ranges': [[17, 23, 0]]},
        ]

    def write_report(self, value):
        self.report_path.write_bytes(json.dumps(value).encode())

    def measure(self):
        return C.measurement(self.raw, self.root, SOURCE)

    @contextmanager
    def identity_probes(self, *, checkout_blob=BLOB):
        # The three inert replies replace executable probes. All source and
        # report bytes that this collector reads come from the fixture tree.
        with (mock.patch.object(C.BC, 'source_identity', return_value=(self.source, self.files)) as source,
              mock.patch.object(C.BC, 'git_blob', return_value=BLOB),
              mock.patch.object(C.BC, 'git', return_value=(checkout_blob + '\n').encode()),
              mock.patch.object(C.BC, 'node_identity', return_value=NODE) as node):
            yield source, node

    def main(self, *argv, env=None):
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, self.env if env is None else env, clear=True), redirect_stderr(stderr):
            status = C.main(list(argv))
        return status, stderr.getvalue()

    def install_raw_report(self):
        path = self.output / 'raw' / self.report_path.name
        path.write_bytes(json.dumps(self.document).encode())

    def test_retains_only_exact_source_ranges_and_redacts_raw_urls_and_names(self):
        self.write_report(self.document)
        functions = self.measure()
        self.assertEqual(functions, self.functions)
        serialized = json.dumps(functions)
        for text in ('owned-runtime-label', 'private-runtime', 'private-path', 'owned-private-map', 'file:'):
            self.assertNotIn(text, serialized)

    def test_requires_one_raw_report_with_node_file_naming(self):
        missing = self.raw / 'missing-directory'
        with self.assertRaises(ValueError):
            C.measurement(missing, self.root, SOURCE)
        with self.assertRaises(ValueError):
            self.measure()
        self.write_report(self.document)
        other = self.raw / 'coverage-100-1700000000001-0.json'
        other.write_bytes(self.report_path.read_bytes())
        with self.assertRaises(ValueError):
            self.measure()
        self.report_path.unlink()
        other.rename(self.raw / 'untrusted-report.json')
        with self.assertRaises(ValueError):
            self.measure()

    def test_requires_one_direct_target_with_valid_script_geometry(self):
        mutations = {
            'no exact target': lambda doc, script: script.update(url=self.target.as_uri() + '?alias'),
            'duplicate target': lambda doc, script: doc['result'].append(copy.deepcopy(script)),
            'missing script': lambda doc, script: script.update(functions=[]),
            'unexecuted script': lambda doc, script: script['functions'][0]['ranges'][0].update(count=0),
            'named script': lambda doc, script: script['functions'][0].update(functionName='unexpected'),
            'nonprecise script': lambda doc, script: script['functions'][0].update(isBlockCoverage=False),
            'multiple script evaluations': lambda doc, script: script['functions'][0]['ranges'][0].update(count=2),
            'partial script': lambda doc, script: script['functions'][0]['ranges'][0].update(endOffset=19),
            'out of bounds': lambda doc, script: script['functions'][1]['ranges'][0].update(endOffset=100),
        }
        for name, change in mutations.items():
            with self.subTest(name=name), self.assertRaises(ValueError):
                document = copy.deepcopy(self.document)
                change(document, document['result'][1])
                self.write_report(document)
                self.measure()

    def test_receipt_requires_independent_binding_canonical_bytes_and_original_geometry(self):
        expected = {'head': HEAD, 'target': dict(SOURCE, blob=BLOB)}
        envelope = {'schema': 'cq.sdk-conformance.v8/1', 'binding': expected, 'exit': 0,
                    'path': 'sdk/conformance/typescript-mcp.mjs', 'functions': self.functions,
                    'coverage_credit': False}
        data = (json.dumps(envelope, sort_keys=True, separators=(',', ':')) + '\n').encode()
        self.assertEqual(C.verify(data, expected), self.functions)
        self.assertEqual(C.receipt(expected, self.functions), data)
        for invalid in (data + b' ', data.replace(b'false', b'true'), b'{"functions":[],"functions":[]}'):
            with self.subTest(invalid=invalid[:60]), self.assertRaises(ValueError):
                C.verify(invalid, expected)
        with self.assertRaises(ValueError):
            C.verify(data, dict(expected, head='f' * 40))
        stale = copy.deepcopy(envelope)
        stale['functions'][0]['ranges'][0] = [0, SOURCE['units'] - 1, 1]
        with self.assertRaises(ValueError):
            C.verify(C.BC.encoded(stale), expected)

    def test_begin_and_retain_bind_the_same_files_node_and_workflow_run(self):
        with self.identity_probes() as (source, node):
            self.assertEqual(self.main('begin', self.node_path), (0, ''))
            preflight = self.output / 'begin.json'
            checked_out = preflight.read_bytes()
            expected = {'source': self.source, 'target': dict(SOURCE, blob=BLOB), 'pins': self.pins,
                        'node': NODE, 'repository': 'maldous/CircularQuay', 'repository_id': '1444116753',
                        'head': HEAD, 'event': 'pull_request', 'job': 'typescript', 'run': '1234', 'attempt': '2',
                        'matrix': 'ubuntu-24.04/node24.22.2', 'step': 'official_mcp_conformance',
                        'command': ['node', 'sdk/conformance/typescript-mcp.mjs']}
            self.assertEqual(json.loads(checked_out), expected)
            self.install_raw_report()
            self.assertEqual(self.main('retain', self.node_path, '0'), (0, ''))
            self.assertEqual(source.call_args_list, [mock.call(self.root, COMMIT)] * 2)
            self.assertEqual(node.call_args_list, [mock.call(self.root, self.node_path, 'linux')] * 2)

        retained = self.output / 'retained'
        self.assertEqual(sorted(path.name for path in retained.iterdir()), ['receipt.json'])
        data = (retained / 'receipt.json').read_bytes()
        self.assertEqual(C.verify(data, expected), self.functions)
        self.assertEqual(preflight.read_bytes(), checked_out)
        self.assertEqual(json.loads(data)['coverage_credit'], False)
        self.assertNotIn(b'owned-private-map', data)
        self.assertNotIn(os.fsencode(self.root), data)

    def test_command_refuses_untrusted_context_drift_and_failed_conformance(self):
        refusal = (1, 'sdk-conformance-measurement-refused\n')
        with self.identity_probes():
            for key, value in (('GITHUB_REPOSITORY', 'other/project'), ('GITHUB_REPOSITORY_ID', '1'),
                               ('GITHUB_JOB', 'browser'), ('GITHUB_EVENT_NAME', 'schedule'),
                               ('GITHUB_RUN_ID', '0'), ('GITHUB_RUN_ATTEMPT', '02'), ('CQ_PR_HEAD', 'unknown'),
                               ('NODE_OPTIONS', 'synthetic'), ('NODE_V8_COVERAGE', 'prior'),
                               ('RUNNER_TEMP', 'relative'), ('RUNNER_TEMP', str(self.root))):
                with self.subTest(key=key, value=value):
                    self.assertEqual(self.main('begin', self.node_path, env=dict(self.env, **{key: value})), refusal)
                    self.assertFalse(self.output.exists())
            self.assertEqual(self.main('begin', self.node_path, '0'), refusal)
            self.assertEqual(self.main('export', self.node_path), refusal)
            self.assertEqual(self.main('begin', self.node_path), (0, ''))
            self.install_raw_report()
            self.assertEqual(self.main('retain', self.node_path, '1'), refusal)
            drift = dict(self.env, GITHUB_RUN_ATTEMPT='3')
            self.assertEqual(self.main('retain', self.node_path, '0', env=drift), refusal)
            self.assertFalse((self.output / 'retained').exists())

    def test_protected_source_read_refuses_tree_or_pinned_input_drift(self):
        refusal = (1, 'sdk-conformance-measurement-refused\n')
        with self.identity_probes(checkout_blob='f' * 40):
            self.assertEqual(self.main('begin', self.node_path), refusal)
        self.target.write_bytes(SOURCE_BYTES + b'\n')
        with self.identity_probes():
            self.assertEqual(self.main('begin', self.node_path), refusal)
        self.assertFalse(self.output.exists())

    def test_script_entrypoint_refuses_missing_arguments(self):
        stderr = io.StringIO()
        with (mock.patch.object(sys, 'argv', [str(SCRIPT)]), redirect_stderr(stderr),
              self.assertRaises(SystemExit) as exit_):
            runpy.run_path(str(SCRIPT), run_name='__main__')
        self.assertEqual(exit_.exception.code, 1)
        self.assertEqual(stderr.getvalue(), 'sdk-conformance-measurement-refused\n')
