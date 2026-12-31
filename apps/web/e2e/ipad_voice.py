"""Serve dist-ipad on MDC_E2E_URL after ios:sync --release. No device or microphone needed."""
import os
import re

from playwright.sync_api import expect, sync_playwright

BRIDGE = """
window.CapacitorCustomPlatform = {name: "ios"};
window.webkit = {messageHandlers: {bridge: {postMessage() {}}, mdcIosBootstrap: {
  async postMessage(request) {
    const chat = '30252a0e-bbfb-4b9e-9887-0b6479c9b056';
    const base = {protocolVersion: 1};
    if (request.operation === 'status') return {...base, phase:'ready', workspace:true};
    if (request.action === 'snapshot') return {...base, phase:'ready', online:true,
      writesEnabled:true, pendingCount:0, account:{name:'Alex Demo'},
      device:{id:chat, name:'Tablet', access:'all', version:3},
      contexts:[{id:chat, title:'Weekend trip', createdAt:Date.now()-960000, updatedAt:Date.now()-120000}]};
    if (request.action === 'items') return {...base, items:[{
      id:'30252a0e-bbfb-4b9e-9887-0b6479c9b057', contextId:chat, createdAt:Date.now()-120000,
      device:{id:chat, name:"Tablet"},
      content:{kind:'attachment', name:'Voice note.m4a', contentType:'audio/mp4', size:12034},
      voiceNote:true, ready:true, durationMs:12220,
      transcription:window.failTranscript ? {state:'failed',error:'Try again',retryable:true}
        : {state:'completed', text:'Pociąg odjeżdża w sobotę o ósmej dwanaście. Spotkajmy się o siódmej pięćdziesiąt pięć przy głównym wejściu na dworzec. Wezmę mapę szlaku i listę rzeczy do spakowania.'}
    }]};
    if (request.action === 'voice') {
      if (request.kind === 'start') window.take = {phase:'recording', createdAt:Date.now(),
        itemId:request.itemId, contextId:request.contextId, level:0};
      return {...base, capture:window.take || {phase:'idle'}};
    }
    return base;
  }
}}};
"""


def check(browser, width, height, motion):
    page = browser.new_page(viewport=dict(width=width, height=height), has_touch=True, reduced_motion=motion)
    page.add_init_script(BRIDGE)
    page.goto(os.getenv("MDC_E2E_URL", "http://127.0.0.1:4173/"))
    if width < 840:
        page.get_by_role("button", name="Open chats menu").click()
    page.get_by_role("button", name="Weekend trip", exact=True).click()
    text = page.locator(".transcription-text")
    expect(text).to_be_visible()
    card = page.locator(".file-card").bounding_box()
    box = text.bounding_box()
    play = page.locator(".ipad-media-button").bounding_box()
    assert box["x"] - card["x"] >= 14 and abs(box["x"] - play["x"]) < 1
    assert card["x"] + card["width"] - box["x"] - box["width"] >= 14
    assert card["y"] + card["height"] - box["y"] - box["height"] >= 14
    page.get_by_role("button", name="Record voice note", exact=True).click()
    wave = page.locator(".voice-level-wave")
    expect(wave).to_be_visible()
    assert wave.bounding_box()["width"] >= 110
    page.evaluate("window.take.level = 0.75")
    if motion == "reduce":
        expect(page.locator(".voice-level-segment-lit").first).to_be_visible()
    else:
        bar = page.locator(".voice-level-bar").last
        expect(bar).to_have_attribute("style", re.compile(r"scaleY\(0\.75\)"))
        assert bar.bounding_box()["height"] > 12
    assert page.locator(".composer").evaluate("el => el.scrollWidth <= el.clientWidth")
    page.close()


def check_failure(browser, scheme):
    page = browser.new_page(viewport=dict(width=1080, height=810), color_scheme=scheme)
    page.add_init_script("window.failTranscript = true;" + BRIDGE)
    page.goto(os.getenv("MDC_E2E_URL", "http://127.0.0.1:4173/"))
    page.get_by_role("button", name="Weekend trip", exact=True).click()
    label = page.get_by_text("Transcription failed", exact=True)
    expect(label).to_be_visible()
    assert label.evaluate("""el => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--danger)';
        el.append(probe);
        const matches = getComputedStyle(el).color === getComputedStyle(probe).color;
        probe.remove();
        return matches;
    }""")
    page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.webkit.launch() if os.getenv("MDC_METER_BROWSER") == "webkit" else pw.chromium.launch(channel="chrome")
        for size in [(1080, 810), (810, 1080), (375, 810), (320, 640)]:
            for mode in ("no-preference", "reduce"):
                check(browser, *size, mode)
        for scheme in ("light", "dark"):
            check_failure(browser, scheme)
        browser.close()
