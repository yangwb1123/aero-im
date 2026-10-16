#!/usr/bin/env python3
"""Real ignored eligibility/ACK/clock/erasure drills; fresh migrated PG per group.

DDL reapply is isolated from active writers. Parallel/serial repeats are deduped
by full test name. Never inherits shared DB credentials or paid providers.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from im_ui_backend import ROOT, isolated_backend


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--toolchain', default=os.environ.get('RUSTUP_TOOLCHAIN', 'stable'))
    parser.add_argument('--jobs', type=int, choices=range(1, 17), default=4)
    parser.add_argument('--evidence-dir', type=Path)
    parser.add_argument('--filter', help='Run one explicit ignored filter on a fresh owned database')
    args = parser.parse_args()
    groups = [
        ('delivery_eligibility::migration_tests::', True),
        ('delivery_eligibility::db_tests::', False),
        ('delivery_eligibility::db_tests::', True),
        ('session_delivery_cursor::db_tests::', False),
        ('session_delivery_cursor::db_tests::', True),
    ]
    if args.filter:
        groups = [(args.filter, True)]
    distinct, runs = set(), []
    for index, (test_filter, serial) in enumerate(groups):
        with tempfile.TemporaryDirectory(prefix='aero-eligibility-pg-') as name:
            directory = Path(name)
            with isolated_backend(directory, start_gateway=False, pg_image=args.pg_image):
                url = re.search(r'url = "(postgres://[^\"]+)"', (directory / 'config.toml').read_text())
                if not url:
                    raise RuntimeError('missing owned disposable database config')
                env = {key: value for key, value in os.environ.items() if key in {
                    'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}}
                env.update(DATABASE_URL=url.group(1), RUSTUP_TOOLCHAIN=args.toolchain, CARGO_BUILD_JOBS=str(args.jobs))
                command = ['cargo', 'test', '-p', 'aero-storage', '--lib', '--locked', test_filter, '--', '--ignored']
                if serial:
                    command.append('--test-threads=1')
                print(json.dumps({'command': command, 'group': index}), flush=True)
                result = subprocess.run(command, cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, timeout=300)
                output = result.stdout.replace(url.group(1), '[owned disposable DATABASE_URL]')
                print(output, end='', flush=True)
                names = re.findall(r'^test ([\w:]+) \.\.\. ok$', output, re.MULTILINE)
                summary = re.search(r'test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored', output)
                record = {'group': index, 'filter': test_filter, 'serial': serial, 'command': command,
                          'exit_code': result.returncode, 'passed_names': names}
                print(json.dumps(record), flush=True)
                if args.evidence_dir:
                    args.evidence_dir.mkdir(parents=True, exist_ok=True)
                    (args.evidence_dir / f'group-{index}.log').write_text(output)
                    (args.evidence_dir / f'group-{index}.json').write_text(json.dumps(record, indent=2))
                if result.returncode or not summary or summary.group(2, 3) != ('0', '0') or not names or len(names) != int(summary.group(1)):
                    raise RuntimeError(f'{test_filter}: failed/zero/unexecuted ignored tests')
                distinct.update(names)
                runs.append(record)
    print(json.dumps({'groups': runs, 'distinct_tests': len(distinct), 'distinct_test_names': sorted(distinct),
                      'environment': 'localhost/disposable/real-PG', 'production_acceptance': False}))


if __name__ == '__main__':
    main()
