#!/usr/bin/env python3
"""Verify deferred workspace assets and recover one real failed module load."""
import argparse
import asyncio
import contextlib
import json
from pathlib import Path
import secrets
import subprocess
import tempfile

from im_ui_backend import ROOT, isolated_backend, stop
from im_ui_controls import click_when_available, condition, register
from sfu_browser_smoke import create_page, wait_for_devtools_port


async def exercise(base, directory, chrome):
    profile = directory / 'chrome'
    process = subprocess.Popen([
        chrome, '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        '--remote-debugging-port=0', '--remote-allow-origins=*', '--no-first-run',
        f'--user-data-dir={profile}', 'about:blank',
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    page = None
    try:
        port = await wait_for_devtools_port(profile, process, 15)
        page = await create_page(port, 'about:blank', 15)
        await page.command('Network.enable')
        await page.command('Page.navigate', {'url': base + '/'})
        await condition(page, 'document.querySelector(".auth-form")', 'unauthenticated login is interactive')
        module_requested = lambda event: event.get('method') == 'Network.requestWillBeSent' and '/assets/ChatShell-' in event['params']['request']['url']
        websocket_count = lambda: sum(event.get('method') == 'Network.webSocketCreated' for event in page.events)
        assert not any(map(module_requested, page.events))
        assert websocket_count() == 0

        await page.command('Network.setBlockedURLs', {'urls': ['*/assets/ChatShell-*.js']})
        await register(page, 'DeferredShell', secrets.token_hex(5), wait_for_shell=False)
        await condition(page, 'document.body.textContent.includes("工作区页面加载失败。")', 'actual module fetch failure is visible')
        assert any(map(module_requested, page.events))
        participant = await page.evaluate('localStorage.getItem("aero_pid")')
        assert participant and websocket_count() == 0

        await page.command('Network.setBlockedURLs', {'urls': []})
        await click_when_available(page, '重新加载页面')
        await condition(page, 'document.querySelector(".chat-page")', 'reload restores the authenticated shell')
        await condition(page, '''performance.getEntriesByType('resource').some((item) => new URL(item.name).pathname.startsWith('/assets/ChatShell-'))''',
                        'the workspace imports its own production asset')
        assert await page.evaluate('localStorage.getItem("aero_pid")') == participant
        assert websocket_count() == 1
        print(json.dumps({'signed_out_shell_module_not_requested': True, 'failed_shell_import_visible': True,
                          'reload_preserves_session_and_opens_one_gateway_socket': True, 'production_acceptance': False}))
    finally:
        if page:
            with contextlib.suppress(Exception):
                await page.close()
        stop(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chrome', default='google-chrome')
    parser.add_argument('--web-directory', type=Path, default=ROOT / 'web/dist')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aero-shell-boot-') as temp:
        directory = Path(temp)
        with isolated_backend(directory, web_directory=args.web_directory.resolve()) as base:
            asyncio.run(exercise(base, directory, args.chrome))


if __name__ == '__main__':
    main()
