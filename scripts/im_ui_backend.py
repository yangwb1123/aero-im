"""Owned disposable backend for the Solid browser smoke; no shared deployment access."""
from __future__ import annotations

import contextlib
from dataclasses import dataclass
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class CallGateways:
    caller: str
    callee: str
    process: subprocess.Popen

    def crash_caller(self) -> None:
        if self.process.poll() is not None:
            raise RuntimeError('owned caller gateway exited before the crash fixture')
        self.process.kill()
        self.process.wait(timeout=5)



def run(*command: str, **kwargs):
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **kwargs)
    if result.returncode != 0:
        diagnostic = (result.stderr or result.stdout)[-3000:].replace('temporary-ui-only', '[redacted]')
        raise RuntimeError(f'{Path(command[0]).name} failed ({result.returncode}): {diagnostic}')
    return result


def free_port() -> int:
    with socket.socket() as value:
        value.bind(('127.0.0.1', 0))
        return value.getsockname()[1]


def stop(process: subprocess.Popen) -> None:
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)


@contextlib.contextmanager
def isolated_backend(directory: Path, *, start_gateway: bool = True, pg_image: str = 'pgvector/pgvector:pg17',
                     redis_image: str = 'redis:7-alpine', direct_calls: bool = False, group_calls: bool = False,
                     live_playback: bool = False, saved_search_monitor: bool = False, web_directory: Path | None = None,
                     postgres_replay_gate=None):
    containers: list[str] = []
    processes = []
    proxy = contextlib.ExitStack()
    prefix = f'aero-im-ui-{secrets.token_hex(5)}'
    try:
        def container(kind: str, image: str, port: int, extra: list[str]) -> int:
            name = f'{prefix}-{kind}'
            if kind == 'pg':
                extra = [*extra, '--tmpfs', '/var/lib/postgresql/data:rw']
            run('docker', 'run', '--pull=never', '-d', '--name', name,
                '--label', 'aero.smoke=im-browser', '-p', f'127.0.0.1::{port}', *extra, image,
                *(['-js'] if kind == 'nats' else []))
            containers.append(name)
            return int(run('docker', 'port', name, f'{port}/tcp').stdout.strip().split(':')[-1])
        pg = container('pg', pg_image, 5432,
                       ['-e', 'POSTGRES_USER=aero', '-e', 'POSTGRES_PASSWORD=temporary-ui-only', '-e', 'POSTGRES_DB=aero_ui'])
        redis = container('redis', redis_image, 6379, []) if start_gateway else free_port()
        nats = container('nats', 'nats:2.10-alpine', 4222, []) if start_gateway else free_port()
        (directory / 'pg-container.txt').write_text(containers[0])
        for _ in range(100):
            if subprocess.run(['docker', 'exec', containers[0], 'pg_isready', '-h', '127.0.0.1', '-U', 'aero', '-d', 'aero_ui'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.2)
        else:
            raise RuntimeError('temporary PostgreSQL did not become ready')
        private = directory / 'private.pem'
        public = directory / 'public.pem'
        run('openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', str(private))
        run('openssl', 'pkey', '-in', str(private), '-pubout', '-out', str(public))
        os.chmod(private, 0o600)
        assets = web_directory or ROOT / 'web/dist'
        app_pg = proxy.enter_context(postgres_replay_gate.serve(pg)) if postgres_replay_gate else pg
        pg_query = '?sslmode=disable' if postgres_replay_gate else ''

        def gateway_config(node: Path, port: int) -> None:
            rtmp = free_port()
            config = f'''[server]
host = "127.0.0.1"
port = {port}
web_dir = {json.dumps(str(assets))}
blob_dir = {json.dumps(str(node / 'blobs'))}
hls_dir = {json.dumps(str(node / 'hls'))}
rtmp_listen = "127.0.0.1:{rtmp}"
[database]
url = "postgres://aero:temporary-ui-only@127.0.0.1:{app_pg}/aero_ui{pg_query}"
max_connections = 16
[redis]
url = "redis://127.0.0.1:{redis}"
[nats]
url = "nats://127.0.0.1:{nats}"
[auth]
jwt_private_key_pem = """{private.read_text()}"""
jwt_public_key_pem = """{public.read_text()}"""
issuer = "aero-im-ui-smoke"
access_ttl_secs = 3600
refresh_ttl_secs = 604800
[telemetry]
log_level = "warn"
'''
            (node / 'config.toml').write_text(config)
            os.chmod(node / 'config.toml', 0o600)

        port = free_port()
        gateway_config(directory, port)
        # Do not inherit paid providers, another deployment's AERO env, or credentials.
        system_keys = {'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}
        env = {key: value for key, value in os.environ.items() if key in system_keys}
        env.update(AERO_RATE_LIMIT_PER_SEC='1000', AERO_AUTH_RATE_LIMIT_PER_SEC='1000',
                   AERO_INSTANCE_ID=prefix, AERO_BLOB_BACKEND='local', AERO_PUBLIC_BASE_URL=f'http://127.0.0.1:{port}')
        if direct_calls or group_calls:
            env.update(AERO_STUN_URLS='stun:127.0.0.1:9')
        if direct_calls:
            env.update(AERO_DIRECT_CALLS='1')
        if group_calls:
            env.update(AERO_GROUP_CALLS='1', AERO_SFU_BIND_ADDR='0.0.0.0:0', AERO_SFU_ADVERTISE_HOST='127.0.0.1',
                       AERO_BRIDGE_ADVERTISE_HOST='127.0.0.1', AERO_INTERNAL_BRIDGE_SECRET=secrets.token_urlsafe(32))
        if live_playback:
            env.update(AERO_INGEST_HOST='127.0.0.1', AERO_STUN_URLS='stun:127.0.0.1:9',
                       AERO_CSP_POLICY="default-src 'self'; script-src 'self'; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws:")
        if saved_search_monitor:
            env['AERO__SERVER__SAVED_SEARCH_MONITOR_SECS'] = '1'
        run(str(ROOT / 'target/debug/aero-cli'), 'migrate', cwd=directory, env=env)
        if not start_gateway:
            yield f'http://127.0.0.1:{port}'
            return
        def launch(node: Path, port: int, instance: str):
            base = f'http://127.0.0.1:{port}'
            gateway_env = {**env, 'AERO_INSTANCE_ID': instance, 'AERO_PUBLIC_BASE_URL': base}
            with (node / 'gateway.log').open('wb') as output:
                process = subprocess.Popen([str(ROOT / 'target/debug/aero-server')], cwd=node,
                                           env=gateway_env, stdout=output, stderr=output, start_new_session=True)
            processes.append(process)
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError(f'temporary gateway {node.name} exited; inspect its local log')
                try:
                    with urllib.request.urlopen(base + '/health/ready', timeout=1) as response:
                        if response.status == 200:
                            return base, process
                except Exception:
                    time.sleep(.2)
            raise RuntimeError(f'temporary gateway {node.name} did not become ready')

        base, caller = launch(directory, port, prefix)
        if not (direct_calls or group_calls):
            yield base
        else:
            peer_dir = directory / 'peer-gateway'
            peer_dir.mkdir(mode=0o700)
            peer_port = free_port()
            gateway_config(peer_dir, peer_port)
            peer_base, _ = launch(peer_dir, peer_port, prefix + '-peer')
            yield CallGateways(base, peer_base, caller)
    finally:
        for process in reversed(processes):
            stop(process)
        proxy.close()
        for name in reversed(containers):
            subprocess.run(['docker', 'rm', '-f', '-v', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
