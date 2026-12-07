"""Exercise the composer meter using a controlled audio stream in Chromium or WebKit."""
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.environ.get("MDC_E2E_URL", "http://127.0.0.1:4173/e2e.html?voice")
BROWSER = os.environ.get("MDC_METER_BROWSER", "chromium")
SCREENSHOTS = os.environ.get("MDC_VOICE_LAYOUT_SCREENSHOTS")
MICROPHONE = """
    Object.defineProperty(MediaDevices.prototype, "getUserMedia", {
      configurable: true,
      writable: true,
      value: async () => {
        // The Record button calls getUserMedia in the user gesture.
        const context = new AudioContext();
        const resume = context.resume();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const output = context.createMediaStreamDestination();
        gain.gain.value = 0;
        oscillator.connect(gain);
        gain.connect(output);
        oscillator.start();
        await resume;
        window.setFixtureVolume = (volume) => gain.gain.setValueAtTime(volume, context.currentTime);
        return output.stream;
      },
    });
"""


def check_meter(browser, name, viewport, reduced_motion, color_scheme):
    compact = viewport["width"] < 600
    with browser.new_context(
        viewport=viewport, reduced_motion=reduced_motion, color_scheme=color_scheme,
        is_mobile=compact, has_touch=compact,
    ) as context:
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda message: errors.append(message.text) if message.type in ("error", "warning") else None)
        page.add_init_script(MICROPHONE)
        page.goto(f"{BASE_URL}&android" if compact else BASE_URL, wait_until="networkidle")
        expect(page).to_have_title("Contexts · UI test")
        expect(page.get_by_role("heading", name="New chat")).to_be_visible()
        support = page.evaluate("""() => ({
          secure: window.isSecureContext, recorder: typeof MediaRecorder,
          audioContext: typeof AudioContext,
          formats: typeof MediaRecorder === 'undefined' ? [] :
            ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].filter(mime => MediaRecorder.isTypeSupported(mime)),
        })""")
        assert support["secure"] and support["formats"] and support["audioContext"] == "function", (BROWSER, browser.version, support)
        if BROWSER == "webkit":
            # Playwright's WebKit offline emulation also makes local Blob reads fail.
            page.evaluate("""() => {
              Object.defineProperty(navigator, 'onLine', { value: false });
              window.dispatchEvent(new Event('offline'));
            }""")
        else:
            context.set_offline(True)
        page.get_by_role("button", name="Record voice note", exact=True).click()
        page.get_by_role("button", name="Continue to microphone").click()

        stop = page.get_by_role("button", name="Stop and save recording")
        expect(stop).to_be_visible()
        row = page.locator(".voice-recorder-status")
        label = row.get_by_role("status")
        wave = row.locator(".voice-level-wave")
        timer = row.locator("time")
        expect(label).to_have_text("Recording voice note")
        expect(wave).to_be_visible()
        expect(wave).to_have_attribute("aria-hidden", "true")
        expect(timer).to_be_visible()
        label_box, wave_box, timer_box = (element.bounding_box() for element in (label, wave, timer))
        assert label_box["x"] + label_box["width"] <= wave_box["x"], (name, label_box, wave_box)
        assert wave_box["x"] + wave_box["width"] <= timer_box["x"], (name, wave_box, timer_box)
        assert abs(label_box["y"] - timer_box["y"]) < 2, (name, label_box, timer_box)

        bars = wave.locator(".voice-level-bar")
        segments = wave.locator(".voice-level-segment-lit")
        if reduced_motion == "reduce":
            expect(bars.first).to_be_hidden()
            expect(segments).to_have_count(0)
        else:
            expect(bars.last).to_be_visible()
            expect(bars.last).to_have_css("transform", "matrix(1, 0, 0, 0.09, 0, 0)")
        page.evaluate("window.setFixtureVolume(0.23)")
        if reduced_motion == "reduce":
            expect(segments.nth(1)).to_be_visible()
        else:
            page.wait_for_function("""() => {
              const bars = document.querySelectorAll('.voice-level-bar');
              const height = bar => new DOMMatrixReadOnly(getComputedStyle(bar).transform).m22;
              return height(bars[bars.length - 4]) > 0.45 && height(bars[0]) < 0.12;
            }""")
        if SCREENSHOTS:
            Path(SCREENSHOTS).mkdir(parents=True, exist_ok=True)
            page.screenshot(path=Path(SCREENSHOTS) / f"voice-meter-{name}.png")

        page.evaluate("window.setFixtureVolume(0)")
        if reduced_motion == "reduce":
            expect(segments).to_have_count(0)
        else:
            expect(bars.last).to_have_css("transform", "matrix(1, 0, 0, 0.09, 0, 0)")
            page.wait_for_function("""() => [...document.querySelectorAll('.voice-level-bar')].every(
              bar => new DOMMatrixReadOnly(getComputedStyle(bar).transform).m22 < 0.12)
            """)
        stop.click()
        expect(wave).to_have_count(0)
        expect(page.get_by_text("Saved on this device · waiting for a connection")).to_be_visible()
        pending = page.evaluate("window.mdcVoiceTest.pending()")
        assert len(pending) == 1 and pending[0]["size"] > 0, (name, pending)
        assert not errors, (name, errors)


if BROWSER not in ("chromium", "webkit"):
    raise SystemExit("MDC_METER_BROWSER must be chromium or webkit")

with sync_playwright() as playwright:
    browser = getattr(playwright, BROWSER).launch()
    check_meter(browser, "desktop", {"width": 1200, "height": 760}, "no-preference", "light")
    check_meter(browser, "compact", {"width": 320, "height": 520}, "no-preference", "dark")
    check_meter(browser, "compact-reduced-motion", {"width": 320, "height": 520}, "reduce", "dark")
    print(f"Voice meter ({BROWSER} {browser.version}): silence, tone, reduced motion and offline recording passed")
    browser.close()
