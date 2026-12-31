"""Run against the iPad Vite bundle on MDC_E2E_URL. Simulate the bridge and keyboard, never a device."""
import os

from playwright.sync_api import expect, sync_playwright

from ipad_voice import BRIDGE


READING = """
localStorage.setItem('mdc-sidebar-width:v1:30252a0e-bbfb-4b9e-9887-0b6479c9b056', '440');
const bridge = window.webkit.messageHandlers.mdcIosBootstrap;
const original = bridge.postMessage;
window.writes = [];
bridge.postMessage = async request => {
  if (request.action === 'write' || (window.readOnly && request.action === 'saveDraft')) {
    window.writes.push(request.action);
  }
  const response = await original(request);
  if (request.action === 'snapshot') response.writesEnabled = !window.readOnly;
  if (request.action === 'items') {
    const note = response.items[0];
    const paragraph = note.transcription.text + ' ';
    note.transcription.text = paragraph.repeat(45) + 'Wróćmy nad jezioro. ' + paragraph.repeat(35);
    response.next = '30252a0e-bbfb-4b9e-9887-0b6479c9b058';
    response.limited = true;
    if (window.arrival) response.items.push({
      id:'30252a0e-bbfb-4b9e-9887-0b6479c9b059', contextId:note.contextId,
      createdAt:Date.now(), content:{kind:'text', text:'Map ready.'}
    });
  }
  return response;
};
window.marker = () => {
  const text = document.querySelector('.transcription-text').firstChild;
  const start = text.data.indexOf('Wróćmy');
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, start + 1);
  return range.getBoundingClientRect().top - document.querySelector('.timeline').getBoundingClientRect().top;
};
window.keyboard = height => {
  Object.defineProperty(visualViewport, 'height', {configurable:true, value:innerHeight - height});
  visualViewport.dispatchEvent(new Event('resize'));
};
"""


def settle(page):
    # ResizeObserver schedules restoration on the following animation frame.
    page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))))")


def check_reading(browser, read_only, scheme):
    page = browser.new_page(viewport=dict(width=810, height=1080), has_touch=True, color_scheme=scheme)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script(BRIDGE + READING + f"window.readOnly = {str(read_only).lower()};")
    page.goto(os.getenv("MDC_E2E_URL", "http://127.0.0.1:4173/"))
    page.get_by_role("button", name="Open chats menu").click()
    page.get_by_role("button", name="Weekend trip", exact=True).click()
    text = page.locator(".transcription-text")
    expect(text).to_be_visible()
    timeline = page.locator(".timeline")
    draft = page.get_by_role("textbox", name="Message to yourself")
    if read_only:
        expect(draft).to_have_count(0)
        expect(page.get_by_text("Read-only on this iPad")).to_be_visible()
    else:
        draft.fill("Bring the train tickets.")
        draft.evaluate("el => el.setSelectionRange(6, 6)")
        page.evaluate("keyboard(320)")
    settle(page)
    timeline.evaluate("el => el.scrollTop += marker() - 36")
    settle(page)
    initial = page.evaluate("marker()")
    assert abs(initial - 36) <= 1
    width = text.bounding_box()["width"]
    for w, h in ((1080, 810), (600, 810), (810, 1080)):
        page.set_viewport_size(dict(width=w, height=h))
        if not read_only:
            page.evaluate("keyboard(300)" if h == 810 else "keyboard(320)")
        settle(page)
        if w != 810:
            assert text.bounding_box()["width"] < width
        assert page.evaluate("document.body.scrollWidth <= innerWidth")
        assert page.locator("main button:visible").evaluate_all(
            "buttons => buttons.every(b => b.offsetHeight >= 48 && b.offsetWidth >= 48)"
        )
        expect(page.get_by_role("heading", name="Weekend trip")).to_be_visible()
        if not read_only:
            expect(draft).to_be_focused()
            expect(draft).to_have_value("Bring the train tickets.")
            assert draft.evaluate("el => el.selectionStart === 6 && el.selectionEnd === 6")
            assert draft.evaluate("el => el.getBoundingClientRect().bottom <= visualViewport.height")
        offset = page.evaluate("marker()")
        assert abs(offset - initial) <= 24, (initial, offset, w, scheme, read_only)
    page.evaluate("window.arrival = true")
    page.get_by_role("button", name="Refresh", exact=True).click()
    latest = page.get_by_role("button", name="New messages")
    expect(latest).to_be_visible()
    assert abs(page.evaluate("marker()") - initial) <= 24
    latest.click()
    expect(latest).to_have_count(0)
    page.set_viewport_size(dict(width=1080, height=810))
    page.evaluate("keyboard(0)")
    settle(page)
    assert timeline.evaluate("el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1")
    expect(page.get_by_text("Map ready.")).to_be_in_viewport()
    assert page.evaluate("window.writes") == []
    assert not errors, errors
    page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.webkit.launch()
        for theme in ("light", "dark"):
            for readonly in (False, True):
                check_reading(browser, readonly, theme)
        browser.close()
