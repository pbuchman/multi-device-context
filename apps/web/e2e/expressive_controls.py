"""Exercise connected commands with real pointers, interrupted motion and forced colors."""
import os

from playwright.sync_api import expect, sync_playwright


URL = os.environ.get("MDC_E2E_URL", "http://127.0.0.1:4173/e2e.html")
SHAPE = """el => {
    const css = getComputedStyle(el);
    return [css.borderStartStartRadius, css.borderStartEndRadius,
            css.borderEndEndRadius, css.borderEndStartRadius];
}"""


def check(browser, touch, reduced, forced):
    page = browser.new_page(
        viewport={"width": 320 if touch else 1180, "height": 720},
        has_touch=touch,
        reduced_motion="reduce" if reduced else "no-preference",
        forced_colors="active" if forced else "none",
        color_scheme="dark" if touch else "light",
    )
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(URL + ("?voice&android" if touch else "?pins"))
    commands = page.get_by_role("group", name="Chat actions", exact=True)
    expect(commands).to_be_visible()
    first, last = commands.get_by_role("button").all()
    expect(first).to_have_accessible_name("Refresh")
    expect(last).to_have_accessible_name("Chat options")
    expect(first).to_be_enabled()
    group = page.get_by_role("group", name="Message actions", exact=True)
    send = group.get_by_role("button", name="Send", exact=True)
    expect(send).to_be_disabled()
    for control in commands.get_by_role("button").all() + group.get_by_role("button").all():
        bounds = control.bounding_box()
        assert bounds["width"] >= 48 and bounds["height"] >= 48, bounds
        assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= page.viewport_size["width"]
    a, b = first.evaluate(SHAPE), last.evaluate(SHAPE)
    assert a[0] == a[-1] == b[1] == b[2] and a[1] == b[0] and a[0] != a[1], (a, b)
    if touch:
        expect(group.get_by_role("button", name="Record voice note")).to_be_enabled()
        assert send.evaluate(SHAPE) == b
    else:
        assert len(set(send.evaluate(SHAPE))) == 1
    if forced:
        expect(first).to_have_css("border-top-style", "solid")
    # Release outside the button to cancel. A shape transition must not move its hit box.
    first.hover()
    original = first.bounding_box()
    page.mouse.down()
    if reduced:
        assert first.evaluate("el => el.getAnimations().length") == 0
    first.evaluate("el => Promise.all(el.getAnimations().map(anim => anim.finished.catch(() => {})))")
    assert len(set(first.evaluate(SHAPE))) == 1 and first.bounding_box() == original
    page.mouse.move(1, 200)
    page.mouse.up()
    last.focus()
    for _ in range(2):
        page.keyboard.press("Enter")
        expect(page.get_by_role("dialog")).to_be_visible()
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog")).to_have_count(0)
        expect(last).to_be_focused()
    assert not errors, errors
    page.close()


with sync_playwright() as pw:
    chrome = pw.chromium.launch()
    for touch in (False, True):
        for reduced, forced in ((False, False), (True, False), (True, True)):
            check(chrome, touch, reduced, forced)
    chrome.close()
    print("PASS connected controls, hit areas, cancellation, focus, reduced motion and forced colors")
