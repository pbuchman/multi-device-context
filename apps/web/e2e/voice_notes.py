"""Exercise the shared web composer and MediaRecorder with a real Chromium microphone fixture."""
import json
import os
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.environ.get("MDC_E2E_URL", "http://127.0.0.1:4173/e2e.html?voice")


def check_compact_voice_layout(browser):
    screenshots = os.environ.get("MDC_VOICE_LAYOUT_SCREENSHOTS")
    if screenshots:
        Path(screenshots).mkdir(parents=True, exist_ok=True)

    for name, width, height, keyboard_height, theme in (
        ("phone", 393, 740, 470, "dark"),
        ("car", 960, 480, 340, "light"),
    ):
        with browser.new_context(
            viewport={"width": width, "height": height},
            permissions=["microphone"],
            is_mobile=True,
            has_touch=True,
            color_scheme=theme,
        ) as context:
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda message: errors.append(message.text) if message.type in ("error", "warning") else None)
            page.goto(f"{BASE_URL}&android", wait_until="networkidle")
            expect(page).to_have_title("Contexts · UI test")
            expect(page.get_by_role("heading", name="New chat")).to_be_visible()
            expect(page.get_by_role("button", name="Paste and send")).to_be_visible()
            record = page.get_by_role("button", name="Record voice note", exact=True)
            record_box = record.bounding_box()
            send = page.get_by_role("button", name="Send", exact=True)
            context.set_offline(True)
            record.tap()
            page.get_by_role("button", name="Continue to microphone").tap()
            stop = page.get_by_role("button", name="Stop and save recording")
            expect(stop).to_be_visible()
            expect(page.get_by_text("Recording voice note", exact=True)).to_be_visible()
            expect(page.locator(".voice-recorder-status time")).to_have_text(re.compile(r"^(?!0:00$)\d:\d{2}$"))
            if screenshots:
                page.screenshot(path=Path(screenshots) / f"{name}-recording.png")
            stop_box = stop.bounding_box()
            send_box = send.bounding_box()
            assert not stop.inner_text() and stop_box["width"] == record_box["width"], (name, stop_box)
            assert min(stop_box["width"], stop_box["height"]) >= 48, (name, stop_box)
            assert stop_box["y"] == send_box["y"] and send_box["x"] - (stop_box["x"] + stop_box["width"]) >= 4, name
            fill = stop.locator("svg").evaluate("icon => getComputedStyle(icon).fill")
            red, green, blue = map(int, re.findall(r"\d+", fill))
            assert red > max(green, blue), (name, fill)
            stop.press("Enter")

            draft = page.get_by_role("textbox", name="Message to yourself")
            draft.fill("Sprawdzam, czy mogę pisać podczas synchronizacji nagrania i oczekiwania na transkrypcję.")
            page.set_viewport_size({"width": width, "height": keyboard_height})
            status = page.get_by_text("Saved on this device · waiting for a connection")
            status.scroll_into_view_if_needed()
            expect(status).to_be_in_viewport(ratio=1)
            expect(draft).to_be_focused()
            expect(send).to_be_in_viewport(ratio=1)
            if screenshots:
                expect(page.locator(".toast")).to_be_hidden()
            if name == "car":
                page.set_viewport_size({"width": width, "height": height})
            if screenshots:
                page.screenshot(path=Path(screenshots) / f"{name}-pending.png")
            card = page.locator(".voice-card")
            play = card.get_by_role("button", name=re.compile("Play voice note"))
            card_box = card.bounding_box()
            assert play.bounding_box()["x"] == status.bounding_box()["x"], name
            for label, item in (("playback", play), ("status", status)):
                box = item.bounding_box()
                inset = min(box["x"] - card_box["x"], card_box["x"] + card_box["width"] - box["x"] - box["width"],
                            box["y"] - card_box["y"], card_box["y"] + card_box["height"] - box["y"] - box["height"])
                assert inset >= 8, (name, label, inset)
            play.tap()
            player = card.locator("audio")
            expect(card.get_by_role("slider")).to_be_in_viewport(ratio=1)
            page.wait_for_function("element => element.readyState >= 2", arg=player.element_handle())
            if screenshots:
                page.screenshot(path=Path(screenshots) / f"{name}-playback.png")
            assert not errors, errors


def check_recording_with_update(browser):
    with browser.new_context(
        viewport={"width": 320, "height": 640}, is_mobile=True, has_touch=True, permissions=["microphone"],
    ) as context:
        page = context.new_page()
        page.goto(f"{BASE_URL}&android&availableUpdate", wait_until="networkidle")
        page.add_style_tag(content="html { font-size: 200% !important }")
        update = page.get_by_role("button", name="Download and install")
        expect(update).to_be_visible()
        context.set_offline(True)
        page.get_by_role("button", name="Record voice note", exact=True).tap()
        page.get_by_role("button", name="Continue to microphone").tap()
        stop = page.get_by_role("button", name="Stop and save recording")
        expect(stop).to_be_visible()
        expect(page.locator(".voice-recorder-status time")).to_have_text(re.compile(r"^(?!0:00$)\d:\d{2}$"))
        for height in (640, 520):
            page.set_viewport_size({"width": 320, "height": height})
            timeline = page.locator(".timeline-region").bounding_box()
            assert timeline and timeline["height"] >= 48, (height, timeline)
            for control in (update, page.get_by_role("button", name="Send", exact=True), stop):
                control.scroll_into_view_if_needed()
                # The rounded update panel clips a fraction of the button's bounding rectangle.
                expect(control).to_be_in_viewport(ratio=0.99 if control is update else 1)
                # Playwright can scroll overflow:hidden ancestors that a touch user cannot.
                assert control.evaluate("""button => {
                    for (let el = button.parentElement; el; el = el.parentElement) {
                        if (el.scrollTop && getComputedStyle(el).overflowY === 'hidden') return false;
                    }
                    return true;
                }"""), (height, control)
        stop.tap()
        expect(page.get_by_text("Saved on this device · waiting for a connection")).to_be_visible()


def player_focus_contrast(play):
    return play.evaluate("""button => {
        const ctx = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
        function luminance(color) {
            // Resolve CSS color-mix() to sRGB before linearizing the channels.
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
                const c = byte / 255;
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        const style = getComputedStyle(button);
        const surface = parseFloat(style.outlineOffset) < 0 ? button : button.closest('.voice-card');
        const ring = luminance(style.outlineColor);
        const bg = luminance(getComputedStyle(surface).backgroundColor);
        return (Math.max(ring, bg) + 0.05) / (Math.min(ring, bg) + 0.05);
    }""")


def check_saved_shortcut(browser):
    screenshots = os.environ.get("MDC_VOICE_LAYOUT_SCREENSHOTS")
    for locale, preference, motion, theme, forced_colors, expected_time in (
        ("en-US", "", "no-preference", "light", "none", r"6:05\s*PM"),
        ("en-US", "&system24", "reduce", "dark", "none", r"18:05"),
        ("en-GB", "", "no-preference", "light", "none", r"18:05"),
        ("en-GB", "", "reduce", "light", "active", r"18:05"),
    ):
        with browser.new_context(
            viewport={"width": 393, "height": 740}, has_touch=True, is_mobile=True,
            locale=locale, reduced_motion=motion, color_scheme=theme, forced_colors=forced_colors,
        ) as context:
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda message: errors.append(message.text) if message.type in ("warning", "error") else None)
            page.goto(f"{BASE_URL}&android&shortcut{preference}", wait_until="networkidle")
            expect(page).to_have_title("Contexts · UI test")
            expect(page.get_by_role("heading", name="New chat")).to_be_visible()
            page.keyboard.press("Tab")
            identity = page.evaluate("window.mdcVoiceTest.savedShortcut()")
            row = page.locator(f'article[data-item-id="{identity["itemId"]}"]')
            other = page.locator(f'article[data-item-id="{identity["otherId"]}"]')
            card = row.locator(".voice-card")
            expect(row).to_be_focused()
            expect(row).to_have_css("outline-style", "none")
            expect(row).to_have_attribute("data-saved-highlight", "")
            expect(page.locator("article[data-saved-highlight]")).to_have_count(1)
            regular_fill = other.locator(".voice-card").evaluate("element => getComputedStyle(element).backgroundColor")
            expect(card).not_to_have_css("background-color", regular_fill)
            styles = card.evaluate("element => { const style = getComputedStyle(element); return [style.outlineStyle, style.boxShadow]; }")
            assert styles == ["none", "none"], styles
            if motion == "reduce":
                expect(card).to_have_css("transition-duration", "0s")
            expect(row).to_be_in_viewport(ratio=1)
            expect(row.locator(".voice-player-time")).to_have_text("0:18")
            expect(other.locator(".voice-player-time")).to_have_text("—:—")
            expect(row.locator(".voice-card").get_by_text("Voice note", exact=True)).to_have_count(0)
            expect(row.get_by_text("2 KB", exact=True)).to_have_count(0)
            expect(row.locator(".item-meta time")).to_have_text(re.compile(f"^{expected_time}$"))
            expect(other.get_by_role("button", name=re.compile(r"Play voice note .*Recording 1$"))).to_be_visible()
            play = row.get_by_role("button", name=re.compile(r"Play voice note .*Recording 2$"))
            expect(play).to_have_accessible_description("Duration 0:18")
            assert row.locator("audio").get_attribute("src") is None
            assert page.evaluate("window.mdcVoiceTest.shortcutReads()") == 0
            assert page.evaluate("window.mdcVoiceTest.shortcutAcknowledged()") == {k: identity[k] for k in ("contextId", "itemId")}
            if screenshots and preference:
                page.screenshot(path=Path(screenshots) / "saved-shortcut-highlight.png")

            expect(page.locator("article[data-saved-highlight]")).to_have_count(0, timeout=3000)
            expect(row).to_be_focused()
            expect(row).to_have_css("outline-style", "none")
            expect(card).to_have_css("background-color", regular_fill)
            page.keyboard.press("Tab")
            expect(play).to_be_focused()
            expect(play).to_have_css("outline-style", "solid")
            if forced_colors == "none":
                contrast = player_focus_contrast(play)
                assert contrast >= 3, (theme, contrast)
            expect(page.locator("article[data-shortcut-focus]")).to_have_count(0)
            expect(row.get_by_role("button", name=re.compile("^Delete"))).to_have_count(0)
            row.get_by_role("button", name=re.compile("^Options")).tap()
            dialog = page.get_by_role("dialog")
            expect(dialog.get_by_text("2 KB", exact=True)).to_be_visible()
            expect(dialog.get_by_role("button", name="Delete message…")).to_be_visible()
            if screenshots and preference:
                page.screenshot(path=Path(screenshots) / "saved-shortcut-more.png")
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            # Keep the actual player layout. Use a long clock label to exercise
            # the wrap boundary independently of the short fixture recording.
            page.set_viewport_size({"width": 320, "height": 640})
            rail = row.locator(".voice-player-rail")
            rail.locator(".voice-player-time").evaluate("el => el.textContent = '1:22:23 / 2:00:00'")
            for zoom in (150, 195, 200):
                page.evaluate("z => document.documentElement.style.fontSize = z + '%'", zoom)
                bounds = rail.get_by_role("slider").bounding_box()
                assert bounds["width"] >= 48 and bounds["height"] >= 48, (zoom, bounds)
                assert rail.evaluate("el => el.scrollWidth <= el.clientWidth")
            assert not errors, errors


def check_time_limit_during_discard_confirmation(browser):
    with browser.new_context(permissions=["microphone"]) as context:
        page = context.new_page()
        page.goto(BASE_URL, wait_until="networkidle")
        context.set_offline(True)
        page.clock.install()
        page.get_by_role("button", name="Record voice note", exact=True).click()
        page.get_by_role("button", name="Continue to microphone").click()
        page.get_by_role("button", name="Cancel recording").click()
        expect(page.get_by_role("button", name="Keep recording")).to_be_focused()
        page.clock.fast_forward(2 * 60 * 60 * 1000)
        expect(page.get_by_role("dialog", name="Discard this recording?")).to_have_count(0)
        expect(page.get_by_text("Saved on this device · waiting for a connection")).to_be_visible()
        saved = page.evaluate("window.mdcVoiceTest.pending()")
        assert len(saved) == 1 and saved[0]["size"] > 0
        expect(page.get_by_text("Recording discarded", exact=True)).to_have_count(0)


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
    context = browser.new_context(viewport={"width": 1200, "height": 760}, permissions=["microphone"])
    page = context.new_page()
    uploads = {}
    fail_next_download = set()
    retries = []
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    def api(route):
        request = route.request
        url = urlparse(request.url)
        context_id, resource, source_id, *action = url.path.split("/")[3:]
        key = (context_id, source_id)
        assert request.headers["authorization"] == "Bearer synthetic-voice-token"
        if request.method == "PUT" and resource == "voice-notes" and not action:
            creates_context = not any(previous[0] == context_id for previous in uploads)
            params = parse_qs(url.query)
            assert int(params.pop("durationMs")[0]) > 0
            assert params == {"new": ["1" if creates_context else "0"]}
            audio = request.post_data_buffer
            assert audio and len(audio) > 1024
            assert request.headers["content-type"] == "audio/webm"
            assert audio.startswith(bytes.fromhex("1a45dfa3"))
            uploads[key] = audio
            route.fulfill(status=201, json={"contextId": context_id, "itemId": source_id})
        elif request.method == "POST" and resource == "voice-notes" and action == ["retry"]:
            assert json.loads(request.post_data) == {}
            assert key in uploads
            retries.append(key)
            route.fulfill(json={"contextId": context_id, "itemId": source_id})
        elif request.method == "GET" and resource == "items" and action == ["content"]:
            if key in fail_next_download:
                fail_next_download.remove(key)
                route.fulfill(status=503, body="Audio temporarily unavailable")
            else:
                route.fulfill(body=uploads[key], content_type="audio/webm")
        else:
            raise AssertionError(f"Unexpected synthetic request {request.method} {url.path}")

    page.route("**/api/contexts/**", api)
    page.goto(BASE_URL, wait_until="networkidle")
    textbox = page.get_by_role("textbox", name="Message to yourself")
    textbox.fill("Keep my separate draft")
    context.set_offline(True)
    page.get_by_role("button", name="Record voice note", exact=True).press("Enter")
    page.get_by_role("button", name="Continue to microphone").press("Enter")
    stop = page.get_by_role("button", name="Stop and save recording")
    expect(stop).to_be_visible()
    expect(page.get_by_text("Recording voice note", exact=True)).to_be_visible()
    cancel = page.get_by_role("button", name="Cancel recording", exact=True)
    cancel.click()
    keep = page.get_by_role("button", name="Keep recording", exact=True)
    expect(keep).to_be_focused()
    keep.press("Escape")
    expect(stop).to_be_visible()
    cancel.click()
    keep.click()
    expect(stop).to_be_visible()
    cancel.click()
    page.get_by_role("button", name="Discard", exact=True).click()
    expect(page.get_by_role("button", name="Record voice note", exact=True)).to_be_visible()
    expect(textbox).to_have_value("Keep my separate draft")
    expect(textbox).to_be_focused()
    assert page.evaluate("window.mdcVoiceTest.pending()") == []
    assert not uploads
    page.get_by_role("button", name="Record voice note", exact=True).click()
    expect(stop).to_be_visible()
    other_chat = page.get_by_role("button", name="Website handoff", exact=True)
    expect(other_chat).to_have_attribute("aria-disabled", "true")
    other_chat.press("Enter")
    expect(page.get_by_text("Stop recording or wait for the local save before changing chats.")).to_be_visible()
    expect(page.get_by_role("heading", name="Website handoff", exact=True)).to_have_count(0)
    expect(stop).to_be_enabled()
    expect(textbox).to_have_value("Keep my separate draft")
    page.wait_for_timeout(1000)
    stop.press("Enter")
    expect(page.get_by_text("Saved on this device · waiting for a connection")).to_be_visible()
    expect(textbox).to_have_value("Keep my separate draft")
    pending = page.evaluate("window.mdcVoiceTest.pending()")
    assert len(pending) == 1 and pending[0]["size"] > 1024 and pending[0]["durationMs"] > 0
    source = pending[0]
    key = (source["contextId"], source["itemId"])
    source_row = page.locator(f'[data-item-id="{key[1]}"]')
    assert not uploads
    seconds = source["durationMs"] // 1_000
    formatted_duration = f"{seconds // 60}:{seconds % 60:02}" if seconds else "<0:01"
    expect(source_row.locator(".voice-player-time")).to_have_text(formatted_duration)
    assert source_row.locator("audio").get_attribute("src") is None
    expect(page.get_by_text("Transcription in progress", exact=True)).to_have_count(0)
    source_row.get_by_role("button", name=re.compile("Play voice note")).press("Enter")
    player = source_row.locator("audio")
    slider = source_row.get_by_role("slider")
    expect(slider).to_be_visible()
    page.wait_for_function("el => el.currentTime > 0 && !el.paused", arg=player.element_handle())
    source_row.get_by_role("button", name=re.compile("Pause voice note")).click()
    assert player.evaluate("el => el.paused")
    source_row.get_by_role("button", name=re.compile("Play voice note")).click()
    page.wait_for_function("el => el.ended", arg=player.element_handle())
    expect(slider).to_be_enabled()
    source_row.get_by_role("button", name=re.compile("Replay voice note")).click()
    page.wait_for_function("el => el.currentTime > 0 && !el.paused", arg=player.element_handle())
    source_row.get_by_role("button", name=re.compile("Pause voice note")).click()
    slider.press("Home")
    slider.press("ArrowRight")
    page.wait_for_function("el => el.currentTime > 0 && !el.seeking && el.paused", arg=player.element_handle())
    with page.expect_response(lambda response: response.status == 201 and "/voice-notes/" in response.url):
        context.set_offline(False)
    expect(source_row.locator(".voice-detail")).to_have_count(0)
    assert set(uploads) == {key}, (list(uploads), key)
    assert page.evaluate("window.mdcVoiceTest.pending()") == []
    expect(source_row).to_be_visible()
    expect(page.get_by_text("Transcription in progress", exact=True)).to_have_count(0)
    expect(other_chat).to_be_enabled()

    page.get_by_role("button", name="Record voice note", exact=True).press("Enter")
    expect(stop).to_be_visible()
    expect(source_row.locator(".voice-playback")).to_have_attribute("inert", "")
    page.wait_for_timeout(1000)
    with page.expect_response(lambda response: response.status == 201 and "/voice-notes/" in response.url):
        stop.press("Enter")
    assert len(uploads) == 2
    second_key = next(other for other in uploads if other != key)
    assert second_key[0] == key[0]
    second_source = page.locator(f'[data-item-id="{second_key[1]}"]')
    expect(second_source).to_be_visible()
    expect(page.get_by_text("Transcription in progress", exact=True)).to_have_count(0)

    textbox.focus()
    note_id = page.evaluate("([chat, source]) => window.mdcVoiceTest.claim(chat, source)", key)
    note = page.locator(f'[data-item-id="{note_id}"]')
    expect(note.get_by_text("Transcription in progress", exact=True)).to_be_visible()
    expect(textbox).to_be_focused()
    assert page.evaluate("([chat, source]) => window.mdcVoiceTest.finish(chat, source, false)", key) == note_id
    expect(note.get_by_text("Transcription failed", exact=True)).to_be_visible()
    failed_label = note.get_by_text("Transcription failed", exact=True)
    assert failed_label.evaluate("""el => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--danger)';
        el.append(probe);
        const matches = getComputedStyle(el).color === getComputedStyle(probe).color;
        probe.remove();
        return matches;
    }""")
    note.get_by_role("button", name="Retry transcription").press("Enter")
    expect(note).to_be_focused()
    expect(note.get_by_text("Retry requested.", exact=True)).to_be_visible()
    expect(note.get_by_role("button", name="Save audio file")).to_be_visible()
    assert retries == [key]
    assert page.evaluate("([chat, source]) => window.mdcVoiceTest.claim(chat, source)", key) == note_id
    expect(note.get_by_text("Transcription in progress", exact=True)).to_be_visible()
    assert page.evaluate("([chat, source]) => window.mdcVoiceTest.finish(chat, source, true)", key) == note_id
    expect(note.get_by_text("To jest przykładowa transkrypcja.", exact=True)).to_be_visible()
    # Deliver the remote title updates independently of the already-rendered transcript.
    for title in ("To jest przykładowa transkrypcja.", "Przykładowa notatka głosowa"):
        page.evaluate("([chat, title]) => window.mdcVoiceTest.deliverContextTitle(chat, title)", [key[0], title])
        expect(page.get_by_role("heading", name=title, exact=True)).to_be_visible()
        expect(page.get_by_role("button", name=title, exact=True)).to_be_visible()
        expect(note.get_by_text("To jest przykładowa transkrypcja.", exact=True)).to_be_visible()
    opener = note.get_by_role("button", name="Copy", exact=True)
    expect(opener).to_have_attribute("aria-expanded", "false")
    expect(page.get_by_role("menu")).to_have_count(0)
    opener.press("Enter")
    transcript = page.get_by_role("menuitem", name="Copy transcript")
    expect(transcript).to_be_focused()
    transcript.press("Enter")
    expect(opener).to_be_focused()
    assert page.evaluate("window.mdcCopiedText") == "To jest przykładowa transkrypcja."
    assert note_id == key[1]
    second_note_id = page.evaluate("([chat, source]) => window.mdcVoiceTest.claim(chat, source)", second_key)
    assert second_note_id == second_key[1]
    expect(second_source.get_by_text("Transcription in progress", exact=True)).to_be_visible()
    fail_next_download.add(second_key)
    second_source.get_by_role("button", name=re.compile("Play voice note")).click()
    retry_playback = second_source.get_by_role("button", name=re.compile("Retry", re.I))
    expect(retry_playback).to_be_visible()
    retry_playback.click()
    page.wait_for_function("el => el.currentTime > 0", arg=second_source.locator("audio").element_handle())
    expect(page.locator("article.item-card")).to_have_count(2)
    expect(textbox).to_have_value("Keep my separate draft")
    screenshots = os.environ.get("MDC_VOICE_LAYOUT_SCREENSHOTS")
    if screenshots:
        Path(screenshots).mkdir(parents=True, exist_ok=True)
        expect(page.locator(".toast")).to_be_hidden()
    for width in (320, 390, 1200):
        page.set_viewport_size({"width": width, "height": 720})
        note.scroll_into_view_if_needed()
        opener.click()
        menu = page.get_by_role("menu")
        expect(menu).to_be_in_viewport(ratio=1)
        delete = note.get_by_role("button", name=re.compile("^Delete"))
        buttons = [opener, note.get_by_role("button", name=re.compile("^Options"))]
        if width == 1200:
            expect(delete).to_be_visible()
            buttons.append(delete)
        else:
            expect(delete).to_have_count(0)
        bounds = [b.bounding_box() for b in buttons]
        assert max(box["y"] for box in bounds) - min(box["y"] for box in bounds) <= 2, (width, bounds)
        if screenshots:
            page.screenshot(path=Path(screenshots) / f"voice-copy-{width}.png")
        transcript.press("ArrowDown")
        audio_option = menu.get_by_role("menuitem", name=re.compile("Copy voice note"))
        expect(audio_option).to_be_focused()
        expect(audio_option).to_have_attribute("aria-disabled", "true")
        audio_option.press("Enter")
        expect(menu).to_be_visible()
        audio_option.press("ArrowDown")
        save = menu.get_by_role("menuitem", name="Save audio file")
        expect(save).to_be_focused()
        save.press("Escape")
        expect(menu).to_have_count(0)
        expect(opener).to_be_focused()
    opener.click()
    page.get_by_role("menuitem", name="Save audio file").click()
    page.wait_for_function("window.mdcSavedAudio?.size > 0")
    assert page.evaluate("window.mdcSavedAudio.size") == len(uploads[key])
    assert not errors, errors
    check_time_limit_during_discard_confirmation(browser)
    check_compact_voice_layout(browser)
    check_recording_with_update(browser)
    check_saved_shortcut(browser)
    browser.close()

print("Voice notes: Chromium capture, immediate duration, playback, transcription, copy and export, compact details, and keyboard-accessible shortcut highlight passed")
