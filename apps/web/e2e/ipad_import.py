"""Verify the iPad renderer's handoff to a synthetic drop and Quick Look bridge."""
import os

from playwright.sync_api import expect, sync_playwright

from ipad_voice import BRIDGE


IMPORT = """
const bridge = window.webkit.messageHandlers.mdcIosBootstrap;
const original = bridge.postMessage;
window.actions = [];
bridge.postMessage = async request => {
  const result = await original(request);
  if (request.action === 'items') {
    const item = result.items[0];
    result.items = [{id:item.id, contextId:item.contextId, createdAt:item.createdAt, ready:true,
      content:{kind:'attachment', name:'Route.pdf', contentType:'application/pdf', size:1024}}];
  }
  if (request.action === 'prepareImport') {
    window.actions.push(request.source);
    result.file = {handle:'30252a0e-bbfb-4b9e-9887-0b6479c9b058',
      name:'Saturday-walking-route-through-the-lakes-and-back.pdf', size:2048, contentType:'application/pdf'};
  }
  if (request.action === 'attachment') window.actions.push(request.kind);
  if (['sendImport', 'write', 'discardImport'].includes(request.action)) window.actions.push(request.action);
  if (request.action === 'diagnostics') {
    return {...result, build:'42', pendingCount:0, draftCount:1, synced:true, writesEnabled:true};
  }
  return result;
};
"""


def check_import(browser, scheme, narrow):
    page = browser.new_page(viewport=dict(width=320 if narrow else 1080, height=810),
                            has_touch=True, color_scheme=scheme, reduced_motion="reduce")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script(BRIDGE + IMPORT)
    page.goto(os.getenv("MDC_E2E_URL", "http://127.0.0.1:4173/"))
    drawer = page.get_by_role("button", name="Open chats menu")
    if narrow:
        drawer.click()
    page.get_by_role("button", name="Weekend trip", exact=True).click()
    draft = page.get_by_role("textbox", name="Message to yourself")
    draft.fill("Keep these notes")
    preview = page.get_by_role("button", name="Preview file", exact=True)
    expect(preview).to_be_visible()
    assert preview.bounding_box()["height"] >= 48
    preview.click()
    page.get_by_role("button", name="Add files or code").click()
    page.get_by_role("button", name="Drop a file", exact=True).click()
    confirmation = page.get_by_role("dialog", name="Send file?")
    expect(confirmation.get_by_text("Send to “Weekend trip”.")).to_be_visible()
    if narrow:
        page.evaluate("document.documentElement.style.fontSize = '200%'")
    expect(confirmation.get_by_text("Saturday-walking-route-through-the-lakes-and-back.pdf")).to_be_visible()
    assert confirmation.evaluate("el => el.scrollWidth <= el.clientWidth")
    assert page.evaluate("window.actions") == ["preview", "drop"]
    confirmation.get_by_role("button", name="Cancel").click()
    expect(confirmation).to_have_count(0)
    expect(draft).to_have_value("Keep these notes")
    expect(page.get_by_role("heading", name="Weekend trip")).to_be_visible()
    if narrow:
        page.evaluate("document.documentElement.style.fontSize = ''")
        drawer.click()
    page.get_by_role("button", name="Open settings", exact=False).click()
    page.get_by_role("button", name="iPad diagnostics").click()
    diagnostics = page.locator(".ipad-diagnostics")
    expect(diagnostics).to_be_visible()
    if narrow:
        page.evaluate("document.documentElement.style.fontSize = '200%'")
    assert diagnostics.evaluate("el => el.scrollWidth <= el.clientWidth")
    expect(diagnostics.get_by_text("Recently synchronized")).to_be_visible()
    page.keyboard.press("Escape")
    expect(diagnostics).to_have_count(0)
    assert page.evaluate("window.actions") == ["preview", "drop", "discardImport"]
    assert not errors, errors
    page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.webkit.launch()
        for theme in ("light", "dark"):
            for compact in (False, True):
                check_import(browser, theme, compact)
        browser.close()
