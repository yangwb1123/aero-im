#!/usr/bin/env python3
"""Run real ignored cursor/session/erasure PG regressions on fresh owned databases.

Rebuild current aero-cli first (embedded migrations). No shared database/env or
external credentials. Parallel/serial reruns are not counted as new test cases.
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
    args = parser.parse_args()
    checks = [
        # DDL is idempotence/maintenance evidence, NOT safe live-writer rollout.
        # Keep it in its own fresh DB, never alongside concurrent ACK writers.
        ('session_delivery_cursor::migration_tests::', True),
        ('session_delivery_cursor::db_tests::', False),
        ('session_delivery_cursor::db_tests::', True),
        ('delivery_cursor::db_tests::', True),
        ('auth_session::db_tests::', True),
        ('participant::db_tests::index_erasure::', True),
        ('participant::verified_tests::', True),
        ('participant::credential_tests::', True),
    ]
    distinct = set()
    runs = []
    for test_filter, serial in checks:
        with tempfile.TemporaryDirectory(prefix='aero-session-cursor-pg-') as tmp:
            directory = Path(tmp)
            with isolated_backend(directory, start_gateway=False, pg_image=args.pg_image):
                url = re.search(r'url = "(postgres://[^\"]+)"', (directory / 'config.toml').read_text())
                if not url:
                    raise RuntimeError('owned disposable DB config missing')
                system_keys = {'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}
                env = {key: value for key, value in os.environ.items() if key in system_keys}
                env.update(DATABASE_URL=url.group(1), RUSTUP_TOOLCHAIN=args.toolchain, CARGO_BUILD_JOBS=str(args.jobs))
                command = ['cargo', 'test', '-p', 'aero-storage', '--lib', '--locked', test_filter, '--', '--ignored']
                if serial:
                    command.append('--test-threads=1')
                result = subprocess.run(command, cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, timeout=240)
                output = result.stdout.replace(url.group(1), '[owned disposable DATABASE_URL]')
                print(output, end='', flush=True)
                summary = re.search(r'test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored', output)
                names = re.findall(r'^test ([\w:]+) \.\.\. ok$', output, re.MULTILINE)
                if result.returncode != 0 or not summary or summary.group(2, 3) != ('0', '0') or not names or len(names) != int(summary.group(1)):
                    raise RuntimeError(f'{test_filter} failed or did not actually execute all ignored cases')
                distinct.update(names)
                runs.append({'filter': test_filter, 'serial': serial, 'passed': len(names)})
    print(json.dumps({'groups': runs, 'distinct_tests': len(distinct), 'environment': 'localhost/disposable',
                      'production_acceptance': False, 'device_or_membership_epoch_acceptance': False}))


if __name__ == '__main__':
    main()
