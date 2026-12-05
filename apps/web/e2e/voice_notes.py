"""Exercise the shared web composer and MediaRecorder with a real Chromium microphone fixture."""
import json
import os
import re
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.environ.get("MDC_E2E_URL", "http://127.0.0.1:4173/e2e.html?voice")

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
    context = browser.new_context(viewport={"width": 1200, "height": 760}, permissions=["microphone"])
    page = context.new_page()
    uploads = {}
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
            assert parse_qs(url.query) == {"new": ["1" if creates_context else "0"]}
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
    stop = page.get_by_role("button", name="Stop recording")
    expect(stop).to_be_visible()
    expect(page.get_by_text("Recording voice note", exact=True)).to_be_visible()
    other_chat = page.get_by_role("button", name="Website handoff", exact=True)
    expect(other_chat).to_have_attribute("aria-disabled", "true")
    other_chat.press("Enter")
    expect(page.get_by_text("Stop recording or wait for the local save before changing chats.")).to_be_visible()
    expect(page.get_by_role("heading", name="Website handoff", exact=True)).to_have_count(0)
    expect(stop).to_be_enabled()
    expect(textbox).to_have_value("Keep my separate draft")
    page.wait_for_timeout(1000)
    stop.press("Enter")
    expect(page.get_by_text("Saved on this device · syncs when online")).to_be_visible()
    expect(textbox).to_have_value("Keep my separate draft")
    pending = page.evaluate("window.mdcVoiceTest.pending()")
    assert len(pending) == 1 and pending[0]["size"] > 1024
    source = pending[0]
    key = (source["contextId"], source["itemId"])
    source_row = page.locator(f'[data-item-id="{key[1]}"]')
    assert not uploads
    expect(page.get_by_text("Transcription in progress", exact=True)).to_have_count(0)
    source_row.get_by_role("button", name=re.compile("Play voice note")).press("Enter")
    player = source_row.locator("audio")
    expect(player).to_be_visible()
    page.wait_for_function("element => element.currentTime > 0 && !element.paused", arg=player.element_handle())
    page.wait_for_function("element => Number.isFinite(element.duration) && element.seekable.length > 0", arg=player.element_handle())
    seek_time, duration = player.evaluate("el => { el.pause(); el.currentTime = el.duration / 2; return [el.currentTime, el.duration]; }")
    assert 0.2 < seek_time and abs(seek_time - duration / 2) < 0.1, (seek_time, duration)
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
    note.get_by_role("button", name="Retry transcription").press("Enter")
    expect(note).to_be_focused()
    expect(note.get_by_text("Retry requested.", exact=True)).to_be_visible()
    assert retries == [key]
    assert page.evaluate("([chat, source]) => window.mdcVoiceTest.claim(chat, source)", key) == note_id
    expect(note.get_by_text("Transcription in progress", exact=True)).to_be_visible()
    assert page.evaluate("([chat, source]) => window.mdcVoiceTest.finish(chat, source, true)", key) == note_id
    expect(note.get_by_text("To jest przykładowa transkrypcja.", exact=True)).to_be_visible()
    note.get_by_role("button", name="Go to voice note").press("Enter")
    expect(source_row).to_be_focused()
    source_row.get_by_role("button", name="Go to transcription").press("Enter")
    expect(note).to_be_focused()
    second_note_id = page.evaluate("([chat, source]) => window.mdcVoiceTest.claim(chat, source)", second_key)
    second_note = page.locator(f'[data-item-id="{second_note_id}"]')
    expect(second_note.get_by_text("Transcription in progress", exact=True)).to_be_visible()
    second_source.get_by_role("button", name="Go to transcription").press("Enter")
    expect(second_note).to_be_focused()
    second_note.get_by_role("button", name="Go to voice note").press("Enter")
    expect(second_source).to_be_focused()
    expect(textbox).to_have_value("Keep my separate draft")
    assert not errors, errors
    browser.close()

print("Voice notes: keyboard, frozen chat, two Chromium recordings, offline playback/seek, raw upload, delayed claim, retry and linked notes passed")
