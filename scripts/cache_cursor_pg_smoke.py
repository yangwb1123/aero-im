#!/usr/bin/env python3
"""Fresh full migrations + real ignored cache tests, refusing zero or partial runs."""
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
    parser.add_argument('--jobs', type=int, choices=range(1, 17), default=8)
    args = parser.parse_args()
    distinct = set(); runs = []
    for test_filter, serial in [('delivery_cache::migration_tests::', True), ('delivery_cache::db_tests::', False), ('delivery_cache::db_tests::', True)]:
        with tempfile.TemporaryDirectory(prefix='aero-cache-pg-') as tmp:
            directory = Path(tmp)
            with isolated_backend(directory, start_gateway=False, pg_image=args.pg_image):
                url = re.search(r'url = "(postgres://[^\"]+)"', (directory / 'config.toml').read_text()).group(1)
                keys = {'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}
                env = {k: v for k, v in os.environ.items() if k in keys}
                env.update(DATABASE_URL=url, RUSTUP_TOOLCHAIN=args.toolchain, CARGO_BUILD_JOBS=str(args.jobs))
                command = ['cargo', 'test', '-p', 'aero-storage', '--lib', '--locked', test_filter, '--', '--ignored']
                if serial: command.append('--test-threads=1')
                print('$ ' + ' '.join(command), flush=True)
                result = subprocess.run(command, cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=480)
                output = result.stdout.replace(url, '[owned disposable DATABASE_URL]')
                print(output, end='', flush=True)
                summary = re.search(r'test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored', output)
                names = re.findall(r'^test ([\w:]+) \.\.\. ok$', output, re.MULTILINE)
                if result.returncode or not summary or summary.group(2, 3) != ('0', '0') or not names or len(names) != int(summary.group(1)):
                    raise RuntimeError('cache ignored tests failed or zero/partial execution')
                distinct.update(names); runs.append({'filter': test_filter, 'serial': serial, 'passed': len(names)})
    print(json.dumps({'groups': runs, 'distinct_tests': len(distinct), 'environment': 'fresh-local-PG', 'production_acceptance': False}))


if __name__ == '__main__': main()
