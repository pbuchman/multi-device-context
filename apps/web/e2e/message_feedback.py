"""Exercise message-owned copy and durable sync feedback in a compact Chromium chat."""
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.environ.get("MDC_E2E_URL", "http://127.0.0.1:4173/e2e.html?feedback")
SCREENSHOTS = os.environ.get("MDC_FEEDBACK_SCREENSHOTS")


def screenshot(page, name):
    if SCREENSHOTS:
        Path(SCREENSHOTS).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=Path(SCREENSHOTS) / f"{name}.png", animations="disabled")


with sync_playwright() as playwright, playwright.chromium.launch() as browser:
    context = browser.new_context(viewport={"width": 393, "height": 740}, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"])
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: errors.append(message.text) if message.type in ("error", "warning") else None)
    page.goto(BASE_URL, wait_until="networkidle")
    expect(page).to_have_title("Contexts · UI test")
    expect(page).to_have_url(BASE_URL)
    page.get_by_role("button", name="Open chats menu").tap()
    page.get_by_role("button", name="Website handoff", exact=True).tap()
    expect(page.get_by_role("heading", name="Website handoff")).to_be_visible()
    expect(page.locator("vite-error-overlay")).to_have_count(0)

    text = "Here’s the layout I was working on. Picking this up on the Mac."
    copy_row = page.locator("article").filter(has_text=text)
    copy = copy_row.get_by_role("button", name="Copy message")
    page.evaluate("mdcFeedbackTest.failNextCopy()")
    copy.tap()
    expect(copy_row.get_by_role("alert")).to_have_text("Clipboard permission denied. Try Copy again.")
    expect(page.locator(".toast")).to_have_count(0)
    screenshot(page, "copy-failure-compact")
    copy.tap()
    expect(copy).to_have_attribute("title", "Copied")
    expect(copy_row.get_by_role("alert")).to_have_count(0)
    assert page.evaluate("navigator.clipboard.readText()") == text
    screenshot(page, "copied-compact")

    field = page.get_by_role("textbox", name="Message to yourself")
    send = page.get_by_role("button", name="Send", exact=True)
    page.evaluate("mdcFeedbackTest.pausePublish()")
    page.evaluate("mdcFeedbackTest.failNextPublish()")
    field.fill("A message to retry")
    send.tap()
    pending = page.locator("article").filter(has_text="A message to retry")
    expect(pending).to_be_visible()
    expect(pending.get_by_text("Waiting to sync")).to_have_count(0)
    expect(pending.get_by_text("Waiting to sync")).to_be_visible(timeout=5000)
    expect(page.locator(".toast")).to_have_count(0)
    page.evaluate("mdcFeedbackTest.resumePublish()")
    expect(pending.get_by_role("alert")).to_have_text("Message could not sync")
    page.goto(BASE_URL, wait_until="networkidle")
    page.get_by_role("button", name="Open chats menu").tap()
    page.get_by_role("button", name="Website handoff", exact=True).tap()
    expect(pending.get_by_role("alert")).to_have_text("Message could not sync")
    retry = pending.get_by_role("button", name="Retry sync")
    expect(retry).to_be_visible()
    screenshot(page, "sync-failure-compact")
    retry.tap()
    expect(pending.get_by_role("alert")).to_have_count(0)
    expect(retry).to_have_count(0)
    expect(pending).to_be_visible()

    page.evaluate("mdcFeedbackTest.failNextPublish()")
    page.get_by_role("button", name="Add files or code").tap()
    with page.expect_file_chooser() as picker:
        page.get_by_role("button", name="Choose and send files…").tap()
    picker.value.set_files({"name": "fixture.txt", "mimeType": "text/plain", "buffer": b"Synthetic attachment"})
    file = page.locator("article").filter(has_text="fixture.txt")
    expect(file.get_by_role("alert")).to_have_text("File could not sync")
    expect(file.get_by_role("button", name="Copy fixture.txt")).to_be_disabled()
    file.get_by_role("button", name="Retry sync").tap()
    expect(file.get_by_role("alert")).to_have_count(0)
    expect(file.get_by_role("button", name="Copy fixture.txt")).to_be_enabled()

    context.set_offline(True)
    field.fill("A message saved offline")
    send.tap()
    offline = page.locator("article").filter(has_text="A message saved offline")
    expect(page.locator(".titlebar").get_by_text("Offline", exact=True)).to_be_visible()
    expect(offline.get_by_text("Saved on this device · waiting for a connection")).to_be_visible()
    expect(send).to_be_in_viewport()
    expect(page.locator(".toast")).to_have_count(0)
    screenshot(page, "offline-compact")
    context.set_offline(False)
    expect(offline.get_by_text("Saved on this device · waiting for a connection")).to_have_count(0)
    expect(offline).to_be_visible()
    assert not errors, errors
    print("Compact Chromium copy, delayed sync, persisted failure, retry and offline checks passed.")
