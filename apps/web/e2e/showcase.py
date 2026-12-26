"""Capture the synthetic gallery. See docs/showcase/README.md for the iPad flag."""
import argparse
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import Route, expect, sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--ipad", action="store_true", help="Include the iPad view on VITE_MDC_MOBILE=true")
args = parser.parse_args()
BASE_URL = os.environ.get(
    "MDC_SHOWCASE_URL", "http://127.0.0.1:4173/e2e.html?showcase=1"
)
base = urlparse(BASE_URL)
if (base.scheme != "http" or base.hostname not in ("127.0.0.1", "localhost")
        or base.username is not None or base.path != "/e2e.html"
        or base.query not in ("showcase", "showcase=1") or base.fragment):
    raise ValueError("Use the local Vite e2e.html?showcase fixture")
ORIGIN = f"http://{base.netloc}"
OUTPUT = Path(os.environ.get("MDC_SHOWCASE_DIR", Path(__file__).resolve().parents[3] / "docs" / "showcase"))
OUTPUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def local_only(route: Route) -> None:
    url = route.request.url
    if url.startswith((ORIGIN + "/", "data:", "blob:")):
        route.continue_()
    else:
        errors.append("Unexpected non-fixture request")
        route.abort()


def check_console(message) -> None:
    # The dev middleware serves the legacy devices list after a v2 capability probe.
    if message.location["url"] == ORIGIN + "/__e2e/api/access/v2/devices" and "404" in message.text:
        return
    if message.type in ("error", "warning"):
        errors.append(message.text)


def new_page(browser, width, height, *, touch=False, scheme="light"):
    page = browser.new_page(
        viewport={"width": width, "height": height},
        color_scheme=scheme, has_touch=touch, is_mobile=touch,
        locale="en-US", timezone_id="Europe/Warsaw", reduced_motion="reduce",
        service_workers="block",
    )
    page.route("**/*", local_only)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", check_console)
    page.clock.set_fixed_time("2026-09-24T18:07:00+02:00")
    return page


def capture(page, name, *, full_page=False):
    expect(page.locator("vite-error-overlay")).to_have_count(0)
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    page.evaluate("document.fonts.ready")
    page.mouse.move(0, 0)
    assert not errors, errors
    page.screenshot(path=OUTPUT / f"{name}.png", full_page=full_page, animations="disabled", caret="hide")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel=os.getenv("MDC_SHOWCASE_CHANNEL"))
    page = new_page(browser, 1200, 900)
    page.goto(BASE_URL + "&deviceColors&voice", wait_until="networkidle")
    expect(page).to_have_title("Contexts · UI test")
    expect(page.get_by_text("Alex Demo", exact=True)).to_be_visible()
    expect(page.get_by_text("alex@example.com", exact=True)).to_be_visible()
    page.get_by_role("button", name="Project notes", exact=True).click()
    expect(page.get_by_role("heading", name="Project notes", exact=True)).to_be_visible()
    expect(page.get_by_text("Synced", exact=True)).to_be_visible()
    expect(page.get_by_text("Handoff checklist")).to_be_in_viewport(ratio=1)
    expect(page.get_by_title("project-brief.pdf", exact=True)).to_be_in_viewport(ratio=1)
    capture(page, "hero-desktop")

    page.get_by_role("button", name="Design references", exact=True).click()
    page.get_by_role("button", name="Open image calm-workspace-board.png").click()
    preview = page.get_by_role("dialog", name="Image preview: calm-workspace-board.png")
    expect(preview).to_be_visible()
    preview.get_by_role("img", name="calm-workspace-board.png").evaluate("img => img.decode()")
    capture(page, "image-preview")
    page.keyboard.press("Escape")

    page.get_by_role("button", name="Open settings").click()
    page.get_by_role("combobox", name="Theme").select_option("dark")
    page.get_by_role("button", name="Close dialog").click()
    page.get_by_label("Search chat titles").fill("design")
    expect(page.get_by_role("button", name="Design references", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Project notes", exact=True)).to_have_count(0)
    expect(page.locator("html")).to_have_attribute("data-theme", "dark")
    capture(page, "dark-search")

    page = new_page(browser, 390, 844, touch=True)
    page.goto(BASE_URL + "&voice&android", wait_until="networkidle")
    page.get_by_role("button", name="Open chats menu").tap()
    page.get_by_role("button", name="Weekend trip", exact=True).tap()
    expect(page.get_by_role("heading", name="Weekend trip", exact=True)).to_be_visible()
    expect(page.get_by_text("Train leaves")).to_be_in_viewport(ratio=1)
    expect(page.get_by_title("weekend-packing-list.txt", exact=True)).to_be_in_viewport(ratio=1)
    capture(page, "mobile-weekend-trip")

    page = new_page(browser, 390, 844, touch=True, scheme="dark")
    page.goto(BASE_URL + "&voice&android&shortcut", wait_until="networkidle")
    page.context.set_offline(True)
    page.evaluate("window.mdcVoiceTest.savedShortcut()")
    expect(page.get_by_text("Offline", exact=True)).to_be_visible()
    expect(page.locator("[data-saved-highlight] .voice-player-time")).to_have_text("0:18")
    capture(page, "mobile-offline")

    # device_names.py can leave renamed devices in the shared dev middleware.
    page = new_page(browser, 960, 900)
    page.goto(ORIGIN + "/e2e.html?deviceNames", wait_until="networkidle")
    page.evaluate("window.mdcDeviceTest.reset()")
    page.goto(ORIGIN + "/e2e.html?deviceNames&access", wait_until="networkidle")
    expect(page.get_by_text("Synthetic fixture · no real account")).to_be_visible()
    for device in ("Dell Pro", "MacBook Pro", "Chrome on Android"):
        expect(page.get_by_role("heading", name=device, exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Create key")).to_be_disabled()
    capture(page, "device-access", full_page=True)

    if args.ipad:
        from ipad_voice import BRIDGE

        page = new_page(browser, 1080, 810, touch=True)
        page.add_init_script(BRIDGE)
        page.goto(ORIGIN + "/", wait_until="networkidle")
        page.get_by_role("button", name="Weekend trip", exact=True).click()
        expect(page.locator(".transcription-text")).to_be_in_viewport(ratio=1)
        capture(page, "voice-notes")

    assert not errors, errors
    browser.close()

print(f"PASS {BASE_URL}; showcase screenshots={OUTPUT}")
