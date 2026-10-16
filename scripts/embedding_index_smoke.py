#!/usr/bin/env python3
"""Real content-CAS/usage PG drills; only a fresh owned disposable backend.

Provider/blob timing uses controlled Rust test seams, not external credentials.
Rebuild target/debug/aero-cli before running (migrations are embedded).
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from im_ui_backend import ROOT, isolated_backend


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--toolchain', default=os.environ.get('RUSTUP_TOOLCHAIN', 'stable'))
    parser.add_argument('--jobs', type=int, choices=range(1, 17), default=4)
    args = parser.parse_args()
    checks = [
        ('aero-storage', 'message::index_partition_tests::', True),
        ('aero-storage', 'ai_job::db_tests::', True),
        ('aero-storage', 'message::index_space_tests::', False),
        ('aero-storage', 'message::index_space_tests::', True),
        ('aero-storage', 'message::index_fence_tests::', False),
        ('aero-storage', 'message::index_fence_tests::', True),
        ('aero-storage', 'message::recall_index_fence_tests::', True),
        ('aero-storage', 'has_embedding_reflects_stored_vector', True),
        ('aero-storage', 'participant::db_tests::index_erasure::', True),
        ('aero-ai', 'worker::embedding::tests::', True),
        ('aero-storage', 'ai_usage::tests::', True),
        ('aero-im-core', 'at7_stale_side_effect_version_completes_without_spending', True),
    ]
    # Each group starts with an EMPTY migrated database. Older recall fixtures
    # retain rows; their side-effect jobs must not poison a queue-wide relay drill.
    for package, test_filter, serial in checks:
        with tempfile.TemporaryDirectory(prefix='aero-embedding-index-smoke-') as tmp:
            directory = Path(tmp)
            with isolated_backend(directory, start_gateway=False, pg_image=args.pg_image):
                config = (directory / 'config.toml').read_text()
                match = re.search(r'url = "(postgres://[^\"]+)"', config)
                if not match:
                    raise RuntimeError('owned database configuration was not recorded')
                system_keys = {'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}
                env = {key: value for key, value in os.environ.items() if key in system_keys}
                env.update(DATABASE_URL=match.group(1), RUSTUP_TOOLCHAIN=args.toolchain,
                           CARGO_BUILD_JOBS=str(args.jobs))
                command = ['cargo', 'test', '-p', package, '--lib', '--locked', test_filter,
                           '--', '--ignored']
                if serial:
                    command.append('--test-threads=1')
                result = subprocess.run(command, cwd=ROOT, env=env, text=True,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=240)
                # Do not print the temporary DB credential even if a dependency logs it.
                output = result.stdout.replace(match.group(1), '[owned disposable DATABASE_URL]')
                print(output, end='', flush=True)
                if result.returncode != 0:
                    raise RuntimeError(f'{package} {test_filter} failed ({result.returncode})')
                summary = re.search(r'test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored', output)
                if not summary or int(summary.group(1)) < 1 or summary.group(2, 3) != ('0', '0'):
                    raise RuntimeError(f'{package} {test_filter} did not actually run its ignored tests')
    print(json.dumps({'environment': 'localhost/disposable', 'production_acceptance': False,
                      'external_provider_acceptance': False, 'groups': len(checks)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
