"""Bounded CDP controls for current Solid entry; never click hidden/inert actions."""
import json
import time
from sfu_browser_smoke import wait_for


def query(selector: str) -> str:
    return f'document.querySelector({json.dumps(selector)})'


async def condition(page, expression: str, label: str, timeout: float = 20):
    try:
        return await wait_for(label, time.monotonic() + timeout,
                              lambda: page.evaluate(f'Boolean({expression})'), bool)
    except Exception as reason:
        alerts = await page.evaluate('[...document.querySelectorAll("[role=alert]")].map(el => el.textContent.slice(0, 300))')
        navigation = await page.evaluate('({workspace:document.querySelector("select[aria-label=切换工作区]")?.value, room:document.querySelector(".conversation-header")?.textContent.slice(0,150), located:document.querySelector(".located-message")?.textContent.slice(0,150), dialog:document.querySelector("[role=dialog]")?.textContent.slice(0,500)})')
        drawer = await page.evaluate('''(() => {
            const panel = document.querySelector('[data-navigation-panel]');
            const focused = document.activeElement;
            return { compact: matchMedia('(max-width: 620px)').matches, state: panel?.dataset.state,
                focusedInside: panel?.contains(focused), focusedTag: focused?.tagName,
                focusedLabel: focused?.getAttribute('aria-label'), focusedClass: focused?.className,
                backgroundInert: document.querySelector('main')?.inert, topbarInert: document.querySelector('.topbar')?.inert,
                overflow: document.body.style.overflow, width: innerWidth };
        })()''')
        buttons = await page.evaluate('[...document.querySelectorAll("[role=dialog] button")].map(el => ({text:el.textContent.trim(),disabled:el.disabled}))')
        exceptions = [event.get('params', {}).get('exceptionDetails', {}).get('text', '') for event in page.events if event.get('method') == 'Runtime.exceptionThrown']
        raise RuntimeError(f'{label} failed; UI alerts={json.dumps(alerts, ensure_ascii=False)}; navigation={json.dumps(navigation, ensure_ascii=False)}; drawer={json.dumps(drawer, ensure_ascii=False)}; buttons={json.dumps(buttons, ensure_ascii=False)}; exceptions={json.dumps(exceptions)}') from reason


async def open_navigation(page):
    await page.evaluate('''(() => {
      const panel = document.querySelector('[data-navigation-panel]');
      if (panel?.hidden) document.querySelector('.mobile-navigation-trigger').click();
    })()''')
    await condition(page, '!document.querySelector("[data-navigation-panel]")?.hidden', 'navigation available')


async def close_navigation(page):
    await page.evaluate('''(() => {
      const panel = document.querySelector('[data-navigation-panel]');
      if (panel?.dataset.state === 'open') panel.querySelector('[data-navigation-close]').click();
    })()''')
    await condition(page, 'document.querySelector("[data-navigation-panel]")?.dataset.state !== "open"', 'navigation dismissed')


async def initialize_cache_if_lost(page):
    """Explicit visible recovery after a story intentionally discards body cache."""
    await close_navigation(page)
    lost = await page.evaluate('document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "lost"')
    if lost:
        await click(page, '初始化新消息缓存')
    await condition(page, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "ready"', 'explicit new cache accepted without cursor fallback')
    return lost


async def press_key(page, key: str):
    code = {'Enter': 13, 'Tab': 9, 'Escape': 27}[key]
    for kind in ('keyDown', 'keyUp'):
        event = {'type': kind, 'key': key, 'code': key, 'windowsVirtualKeyCode': code}
        if key == 'Enter' and kind == 'keyDown':
            event.update(text='\r', unmodifiedText='\r')
        await page.command('Input.dispatchKeyEvent', event)


async def click(page, text: str, scope: str = 'document'):
    hidden_navigation = await page.evaluate(f'''(() => {{
      const button = [...{scope}.querySelectorAll('button')].find(el => el.textContent.trim() === {json.dumps(text)} && !el.disabled);
      return !!button?.closest('[data-navigation-panel][hidden]');
    }})()''')
    if hidden_navigation:
        await open_navigation(page)
    await page.evaluate(f'''(() => {{
      const button = [...{scope}.querySelectorAll('button')].find(el => el.textContent.trim() === {json.dumps(text)} && !el.disabled);
      if (!button || button.closest('[hidden], [inert]') || !button.getClientRects().length) throw new Error('missing visible available button');
      button.click();
    }})()''')


async def click_when_available(page, text: str, scope: str = 'document', timeout: float = 20):
    """Wait for UI readiness and click once in the SAME probe; no request replay.

    Disabled/hidden/inert/unlaid-out buttons remain ineligible. An evaluate/CDP
    error propagates immediately: never retry a possibly executed activation.
    """
    expression = f'''(() => {{
      const root = {scope};
      const button = root && [...root.querySelectorAll('button')].find(el => el.textContent.trim() === {json.dumps(text)} && !el.matches(':disabled'));
      if (!button || button.closest('[hidden], [inert]') || !button.getClientRects().length || getComputedStyle(button).visibility !== 'visible') return false;
      button.click(); return true;
    }})()'''
    await wait_for(f'visible available button: {text}', time.monotonic() + timeout,
                   lambda: page.evaluate(expression), bool)


async def input_value(page, selector: str, value: str):
    await page.evaluate(f'''(() => {{
      const input = document.querySelector({json.dumps(selector)});
      if (!input) throw new Error('missing input'); input.value = {json.dumps(value)};
      input.dispatchEvent(new Event('input', {{bubbles:true}}));
    }})()''')


async def register(page, name: str, nonce: str, *, wait_for_shell: bool = True):
    await condition(page, 'document.querySelector(".auth-form")', 'login surface')
    await click(page, '注册', 'document.querySelector(".auth-tabs")')
    await input_value(page, '.auth-form input[type="email"]', f'{name.lower()}-{nonce}@example.test')
    await input_value(page, '.auth-form input[type="text"]', name)
    await input_value(page, '.auth-form input[type="password"]', f'Ui-smoke-{nonce}-A9!')
    await page.evaluate('document.querySelector("form.auth-form").requestSubmit()')
    if wait_for_shell:
        await condition(page, 'document.querySelector(".chat-page")', 'registered chat shell')


async def select_team(page):
    await open_navigation(page)
    await condition(page, 'document.querySelector("select[aria-label=切换工作区]")?.options.length > 1', 'accessible workspace list')
    await page.evaluate('''(() => {
      const select = document.querySelector('select[aria-label=切换工作区]');
      select.value = [...select.options].find(el => el.textContent === 'UI smoke team').value;
      select.dispatchEvent(new Event('change', {bubbles:true}));
    })()''')


async def lose_committed_write_response(page, suffix: str, method: str = 'POST'):
    """Drop this profile's first successful response, never the real server write."""
    await page.evaluate(f'''(() => {{
      const original = window.fetch;
      window.__lostWriteStatus = null;
      window.fetch = async (...args) => {{
        const response = await original(...args);
        if (args[1]?.method === {json.dumps(method)} && new URL(String(args[0]), location.href).pathname.endsWith({json.dumps(suffix)}) && response.ok) {{
          window.fetch = original; window.__lostWriteStatus = response.status;
          throw new Error('UI smoke: successful response lost');
        }}
        return response;
      }};
    }})()''')


async def close_dialog(page, *, keep_navigation: bool = False):
    await click(page, '关闭', 'document.querySelector("[data-iris-dialog-backdrop] [role=dialog]")')
    await condition(page, '!document.querySelector("[data-iris-dialog-backdrop]")', 'dialog closed')
    if not keep_navigation:
        await close_navigation(page)
