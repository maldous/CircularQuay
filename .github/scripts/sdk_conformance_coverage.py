"""Retain one SDK-owned V8 observation from the original TypeScript MCP check.

Only the checked-in conformance module is in scope. No source map, dependency,
URL, function name or process environment is exported. This independent receipt
has no Browser role, LCOV, implicit hits or coverage decision. Admission also
requires externally authenticated run, job, artifact and Git identities.
"""
import os
import re
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace

BC = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name('browser_coverage.py'))))
TARGET = 'sdk/conformance/typescript-mcp.mjs'
PINS = ('.github/scripts/sdk_conformance_coverage.py', '.github/workflows/sdk.yml',
        'sdk/typescript/package.json', 'sdk/typescript/package-lock.json')
SCHEMA = 'cq.sdk-conformance.v8/1'


def binding(root, node, env):
    """Check source and tool identities before and after the single SDK call."""
    BC.require('NODE_OPTIONS' not in env and 'NODE_V8_COVERAGE' not in env)
    BC.require(env['GITHUB_REPOSITORY'] == BC.REPOSITORY)
    BC.require(env['GITHUB_REPOSITORY_ID'] == '1444116753')
    BC.require(env['GITHUB_JOB'] == 'typescript')
    BC.require(env['GITHUB_EVENT_NAME'] in {'pull_request', 'push', 'workflow_dispatch'})
    for field in ('GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'):
        BC.require(re.fullmatch('[1-9][0-9]{0,19}', env[field]))
    head = BC.hexadecimal(env['CQ_PR_HEAD'], 40)
    source, files = BC.source_identity(root, env['GITHUB_SHA'])
    target = BC.public_inventory(files)[TARGET]
    target_bytes = BC.private_read(root / TARGET, BC.MAX_SOURCE)
    BC.require(BC.digest(target_bytes) == target['sha256'])
    target['blob'] = BC.git_blob(root, target_bytes)
    pins = {}
    for name in PINS:
        data = BC.private_read(root / name, BC.MAX_SOURCE)
        BC.require(BC.git_blob(root, data) == BC.git(root, 'rev-parse', 'HEAD:' + name).decode().strip())
        pins[name] = BC.digest(data)
    return {'source': source, 'target': target, 'pins': pins,
            'node': BC.node_identity(root, node, 'linux'),
            'repository': BC.REPOSITORY, 'repository_id': env['GITHUB_REPOSITORY_ID'],
            'head': head, 'event': env['GITHUB_EVENT_NAME'], 'job': env['GITHUB_JOB'],
            'run': env['GITHUB_RUN_ID'], 'attempt': env['GITHUB_RUN_ATTEMPT'],
            'matrix': 'ubuntu-24.04/node24.22.2', 'step': 'official_mcp_conformance',
            'command': ['node', TARGET]}


def validate(functions, source):
    """Preserve the original UTF-16 ranges and coarse functions, including zeros."""
    script = {'path': TARGET, 'instance': BC.digest(TARGET.encode()), 'functions': functions}
    BC.validate_native_script(script, {TARGET: source})
    for function in functions:
        BC.original_function_ranges(function, source['units'])
    top = functions[0]
    BC.require(top['anonymous'] and top['block'])
    BC.require(top['ranges'][0] == [0, source['units'], 1])
    return functions


def measurement(directory, root, source):
    """Reject additional reports, missing target, URL aliases or repeated instances."""
    BC.require(directory.is_dir() and not directory.is_symlink())
    report, = directory.iterdir()
    BC.require(re.fullmatch(r'coverage-[0-9]+-[0-9]{13}-[0-9]+\.json', report.name))
    data = BC.private_read(report, BC.MAX_RAW)
    script, = BC.read_native_report(data, root, {TARGET: source})
    BC.require(script['instance'] == BC.digest((root / TARGET).as_uri().encode()))
    return validate(script['functions'], source)


def receipt(bound, functions):
    return BC.encoded({'schema': SCHEMA, 'binding': bound, 'exit': 0, 'path': TARGET,
                       'functions': functions, 'coverage_credit': False})


def verify(data, expected):
    """Require canonical bytes and caller-supplied bindings before replay."""
    BC.require(len(data) <= BC.MAX_PROFILE)
    functions = BC.strict_json(data)['functions']
    BC.require(data == receipt(expected, functions))
    return validate(functions, expected['target'])


def collect(argv, env):
    phase, node, *status = argv
    root = Path(env['GITHUB_WORKSPACE'])
    output = Path(env['RUNNER_TEMP']) / 'cq-sdk-js'
    BC.require(output.parent.is_absolute() and output.parent.resolve(strict=True) == output.parent)
    BC.require(root.resolve(strict=True) == root and not output.is_relative_to(root))
    bound = binding(root, node, env)
    before = output / 'begin.json'
    if phase == 'begin':
        BC.require(not status)
        output.mkdir(mode=0o700)
        (output / 'raw').mkdir(mode=0o700)
        BC.exclusive_write(before, BC.encoded(bound))
        return
    BC.require(phase == 'retain' and status == ['0'])
    BC.require(not output.is_symlink())
    BC.require(BC.private_read(before, BC.MAX_METADATA) == BC.encoded(bound))
    functions = measurement(output / 'raw', root, bound['target'])
    data = receipt(bound, functions)
    verify(data, bound)
    retained = output / 'retained'
    retained.mkdir(mode=0o700)
    BC.exclusive_write(retained / 'receipt.json', data)


def main(argv):
    try:
        collect(argv, os.environ)
        return 0
    except (BC.InvalidEvidence, OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        print('sdk-conformance-measurement-refused', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
