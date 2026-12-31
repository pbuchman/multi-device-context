"""Measure compact UI at identical scroll anchors in synthetic Vite fixtures.

Run twice against separate dev servers, using the same Chrome and axe-core:
  python3 apps/web/e2e/expressive.py --url http://127.0.0.1:4195 --axe /path/to/axe.min.js --out /tmp/before --baseline
  python3 apps/web/e2e/expressive.py --url http://127.0.0.1:4196 --axe /path/to/axe.min.js --out /tmp/after --before /tmp/before
"""
import argparse
import base64
import json
from html import escape
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright


CLOCK = "2026-12-26T14:30:00+01:00"
CHAT = "Website handoff"
DRAFT = "Keep this draft"

# Range geometry includes clipped and even overpainted text. Intersect all
# scrollports, reserve the ellipsis width and sample the painted hit target.
# This is a geometric proxy for visible non-space fixture characters, not OCR.
MEASURE = r"""state => {
  const all = selector => [...document.querySelectorAll(selector)];
  const style = el => getComputedStyle(el);
  const rect = el => el.getBoundingClientRect();
  const canvas = document.createElement('canvas').getContext('2d');
  function clip(el) {
    const area = {left:0, top:0, right:innerWidth, bottom:innerHeight};
    for (let e = el; e; e = e.parentElement) {
      const css = style(e), r = rect(e);
      if (css.overflowY !== 'visible') {
        area.top = Math.max(area.top, r.top + e.clientTop);
        area.bottom = Math.min(area.bottom, r.top + e.clientTop + e.clientHeight);
      }
      if (css.overflowX !== 'visible') {
        canvas.font = css.font;
        const dots = css.textOverflow === 'ellipsis' && e.scrollWidth > e.clientWidth
          ? canvas.measureText('…').width : 0;
        area.left = Math.max(area.left, r.left + e.clientLeft);
        area.right = Math.min(area.right, r.left + e.clientLeft + e.clientWidth - dots);
      }
    }
    return area;
  }
  function inside(r, area) {
    return r.width > 0 && r.height > 0 && r.top >= area.top - 0.5 &&
      r.bottom <= area.bottom + 0.5 && r.left >= area.left - 0.5 && r.right <= area.right + 0.5;
  }
  function hit(el, x, y) {
    return el.contains(document.elementFromPoint(x,y));
  }
  function full(el) {
    const r = rect(el);
    return el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      inside(r, clip(el.parentElement)) &&
      [0.2,0.5,0.8].every(x => [0.2,0.5,0.8].every(y =>
         hit(el, r.left + r.width*x, r.top + r.height*y)));
  }
  function characters(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let count = 0, node;
    while ((node = walker.nextNode())) {
      const owner = node.parentElement;
      if (owner.closest('option,svg,.voice-sr-only') ||
          !owner.checkVisibility({opacityProperty:true, visibilityProperty:true})) continue;
      const area = clip(owner);
      for (let i=0; i<node.length; i++) {
        if (/\s/.test(node.data[i])) continue;
        range.setStart(node,i); range.setEnd(node,i+1);
        const r = range.getBoundingClientRect();
        if (inside(r,area) && hit(owner,r.left+r.width/2,r.top+r.height/2)) count++;
      }
    }
    return count;
  }
  const groups = {
    chats: {rows:'.context-row', titles:'.context-select > span:first-child'},
    conversation: {messages:'article[data-item-id]', text:'.text-card', code:'.code-card pre',
                   files:'.file-detail', title:'.title-group h1'},
    settings: {settings:'.workspace-dialog .setting-row', title:'.workspace-dialog h2'},
    access: {devices:'.access-devices > li', title:'.access-page h1, .access-page h2, .access-page h3'},
    rename: {title:'.workspace-dialog h2', actions:'.dialog-buttons button'}
  };
  const metrics = {};
  for (const group of state) {
    for (const [name,selector] of Object.entries(groups[group])) {
      const elements = all(selector);
      metrics[name] = elements.map(el => ({
        id: el.dataset.itemId || el.textContent.trim(),
        full: full(el), chars: characters(el), font: parseFloat(style(el).fontSize),
        height: Math.round(rect(el).height*10)/10
      }));
    }
  }
  // Measure the command, not the icon or the group. IDs survive wrappers,
  // reordering and changes to the space distributed between group members.
  const targets = {};
  const touch = matchMedia('(pointer: coarse)').matches;
  function command(id, selector, root=document, minimum=48) {
    const matches = root.querySelectorAll(selector);
    if (matches.length !== 1) throw Error('Expected exactly one ' + id);
    const {width,height} = rect(matches[0]);
    targets[id] = {width,height,minimum};
  }
  if (state.includes('conversation')) {
    command('chat.refresh', '.titlebar button[aria-label="Refresh"]');
    command('chat.options', '.titlebar button[aria-label="Chat options"]');
    command('composer.add', '.composer-tools button[aria-label="Add files or code"]');
    command('composer.send', '.composer-tools button[aria-label="Send"]');
    if (touch) {
      command('chat.drawer', '.titlebar button[aria-label="Open chats menu"]');
      command('composer.paste', '.composer-tools button.paste-send');
      if (document.querySelector('.voice-recorder-status[data-phase="recording"]')) {
        command('voice.stop', 'button[aria-label="Stop and save recording"]');
        command('voice.cancel', '.voice-recorder-status button[aria-haspopup="dialog"]');
        command('update.download', '.update-notice button');
      } else command('voice.record', 'button[aria-label="Record voice note"]');
    }
    for (const card of all('article[data-item-id]')) {
      for (const action of ['Copy','Delete','Options']) {
        const label = action === 'Options' ? '[aria-haspopup="dialog"]' : '[aria-label^="'+action+' "]';
        command(card.dataset.itemId + '.' + action, '.item-actions button'+label, card);
      }
    }
  }
  if (state.includes('chats')) {
    if (touch) command('drawer.close', '.sidebar button[aria-label="Close chats menu"]');
    command('drawer.settings', '.sidebar button.account');
    command('drawer.new', '.sidebar button.new-context');
    for (const row of all('.context-row')) {
      const title = row.querySelector('.context-select').getAttribute('aria-label');
      const {id} = window.mdcPinTest.records().find(chat => chat.title === title);
      command(id+'.select', 'button.context-select', row, touch ? 48 : 32);
      command(id+'.options', 'button[aria-label^="Options for "]', row, touch ? 48 : 32);
    }
  }
  if (state.includes('rename') || state.includes('settings'))
    command('dialog.close', '.workspace-dialog button[aria-label="Close dialog"]');
  if (state.includes('rename')) {
    command('rename.cancel', '.dialog-buttons button.secondary');
    command('rename.save', '.dialog-buttons button[type="submit"]');
  }
  if (state.includes('settings')) command('settings.theme', '.workspace-dialog .setting-row select');
  if (state.includes('access')) command('access.refresh', '.access-section-heading button');
  const timeline = document.querySelector('.timeline');
  return {
    metrics, targets, touch, timeline: timeline && {height: timeline.clientHeight, top:timeline.scrollTop,
      bottom:timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop},
    overflow: all('html,.workspace-dialog,.dialog-buttons,.composer,.composer-tools,.titlebar,.access-page')
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName),
    animations: document.getAnimations().filter(a => a.playState === 'running').length
  };
}"""

AXE = """async () => {
  const result = await axe.run(document,{resultTypes:['violations']});
  return result.violations.filter(v=>['serious','critical'].includes(v.impact))
    .map(v=>({id:v.id,impact:v.impact,nodes:v.nodes.map(n=>[n.target,n.failureSummary])}));
}"""


def target_issues(data):
    return [f"{name} {axis} {target[axis]} below {target['minimum']}px"
            for name, target in data["targets"].items() for axis in ("width", "height")
            if target[axis] < target["minimum"]]


def losses(before, after):
    issues = []
    if before["targets"].keys() != after["targets"].keys():
        issues.append("Command IDs changed")
    # Compare usable target area only up to the required size. A 64px Send
    # button can become 48px when another command joins the group.
    for name, old in before["targets"].items():
        new = after["targets"].get(name)
        if new and any(new[axis] < min(old[axis], old["minimum"]) for axis in ("width", "height")):
            issues.append(f"{name} target shrank below minimum")
    for group, rows in before["metrics"].items():
        current = after["metrics"][group]
        if [r["id"] for r in rows] != [r["id"] for r in current]:
            issues.append(f"{group} content/order changed")
            continue
        for index, (old, new) in enumerate(zip(rows, current)):
            if new["font"] != old["font"]:
                issues.append(f"{group}[{index}] font {old['font']} → {new['font']}")
            if old["full"] and not new["full"]:
                issues.append(f"{group}[{index}] no longer complete")
            if new["chars"] < old["chars"]:
                issues.append(f"{group}[{index}] visible characters {old['chars']} → {new['chars']}")
    return issues


def controls(page, groups, initial):
    # Cover only part of the text while leaving the DOM and boxes unchanged.
    page.evaluate("""() => {
      const box = document.querySelector('.text-card').getBoundingClientRect();
      const mask = document.createElement('div');
      mask.id = 'test-cover';
      Object.assign(mask.style, {position:'fixed', zIndex:99999, background:'black',
        left:box.left+'px', top:box.top+'px', width:box.width/4+'px',height:box.height+'px'});
      document.body.append(mask);
    }""")
    covered = page.evaluate(MEASURE, groups)
    # Also obscure the last visible letters of a long, already ellipsized
    # title. A count of rows and a check for ellipsis would both miss this.
    page.evaluate("""() => {
      const title = document.querySelector('.context-select > span:first-child');
      if (title.scrollWidth <= title.clientWidth) throw Error('Expected a truncated pinned chat');
      const r = title.getBoundingClientRect();
      Object.assign(document.querySelector('#test-cover').style, {
        left:r.right-r.width/3+'px', top:r.top+'px', width:r.width/3+'px', height:r.height+'px'
      });
    }""")
    shortened = losses(initial, page.evaluate(MEASURE, groups))
    page.locator("#test-cover").evaluate("el => el.remove()")
    style = page.add_style_tag(content='.composer-tools button[aria-label="Send"] {transform:scale(.5)!important}')
    smaller = page.evaluate(MEASURE, groups)
    style.evaluate("el => el.remove()")
    shrink = losses(initial, smaller)
    assert any("composer.send target shrank" in issue for issue in shrink), shrink
    assert any("composer.send" in issue for issue in target_issues(smaller))
    unchanged = page.evaluate(MEASURE, groups)
    detected = losses(initial, covered)
    assert any("text[0] visible characters" in issue for issue in detected), detected
    assert any("titles[0] visible characters" in issue for issue in shortened), shortened
    assert initial == unchanged and not losses(initial, unchanged)
    return {"unchanged": True, "occluded": detected, "obscuredTitle": shortened, "shrink": shrink}


def run_case(browser, args, results, width, height, scheme, zoom):
    phone = width == 320
    prefix = f"{width}x{height}-{zoom}-{scheme}"
    errors = []
    with browser.new_context(
        viewport={"width": width, "height": height}, has_touch=phone, is_mobile=phone,
        locale="en-US", timezone_id="Europe/Warsaw", reduced_motion="reduce",
        color_scheme=scheme, service_workers="block", permissions=["microphone"],
    ) as context:
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))

        def local_only(route):
            if route.request.url.startswith((args.url + "/", "data:", "blob:")):
                route.continue_()
            else:
                errors.append("Unexpected non-fixture request")
                route.abort()

        page.route("**/*", local_only)
        page.clock.set_fixed_time(CLOCK)

        def open_fixture(query):
            page.goto(args.url + "/e2e.html?" + query, wait_until="domcontentloaded")
            expect(page).to_have_title("Contexts · UI test")
            page.add_style_tag(content=f"html {{ font-size:{zoom}% !important }}")
            page.add_script_tag(path=str(args.axe))
            if query == "deviceNames&access":
                # AccessPanel mounts alone. Mirror production index.html instead
                # of the e2e.html light default which only Workspace replaces.
                page.evaluate("document.documentElement.dataset.theme = 'system'")
            expect(page.locator("html")).to_have_css("color-scheme", scheme)

        def button(name):
            return page.get_by_role("button", name=name, exact=True)

        def capture(name, groups, anchor="top"):
            key = prefix + "-" + name
            page.mouse.move(0, 0)
            page.evaluate("""async anchor => {
              await document.fonts.ready;
              await Promise.all([...document.images].map(img => img.decode()));
              const frame = () => new Promise(requestAnimationFrame);
              await frame();
              for (const el of document.querySelectorAll('.timeline,.context-list,.workspace-dialog'))
                el.scrollTop = anchor === 'bottom' && el.matches('.timeline') ? el.scrollHeight : 0;
              await frame(); await frame();
            }""", anchor)
            data = page.evaluate(MEASURE, groups)
            assert data["touch"] == phone
            if "conversation" in groups:
                assert abs(data["timeline"][anchor]) <= 1, data
            if "chats" in groups:
                assert len(data["metrics"]["rows"]) == 5
            if key == "1440x920-100-light-start":
                results["controls"] = controls(page, groups, data)
            data["axe"] = page.evaluate(AXE)
            results["axe"] = page.evaluate("axe.version")
            page.screenshot(path=args.out / f"{key}.png", caret="hide", animations="disabled")
            assert not errors, errors
            results["states"][key] = data
            print(key, "axe", len(data["axe"]), "overflow", data["overflow"], flush=True)

        open_fixture("pins&deviceColors" + ("&voice&android" if phone else ""))
        if phone:
            button("Open chats menu").tap()
        button(CHAT).click()
        expect(page.get_by_role("heading", name=CHAT, exact=True)).to_be_visible()
        expect(page.locator("article[data-item-id]")).to_have_count(3)
        expect(page.locator(".text-card")).to_have_css("font-size", f"{16*zoom//100}px")
        expect(page.locator(".attachment-preview")).to_be_visible()
        groups = ["conversation"] if phone else ["conversation", "chats"]
        capture("chat", groups, "bottom")
        capture("start", groups)
        composer = page.get_by_label("Message to yourself")
        composer.fill(DRAFT)
        if phone:
            button("Open chats menu").tap()
            capture("drawer", ["chats"])
        target = button("Meeting notes")
        target.press("Shift+F10")
        rename = page.get_by_role("menuitem", name="Rename chat")
        expect(rename).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(page.get_by_role("menuitem", name="Pin chat")).to_be_focused()
        page.keyboard.press("Home")
        expect(rename).to_be_focused()
        page.keyboard.press("Enter")
        page.get_by_label("Chat name", exact=True).fill("New meeting notes")
        capture("rename", ["rename"])
        page.keyboard.press("Tab")
        assert page.locator(".workspace-dialog :focus-visible").count() == 1
        page.keyboard.press("Escape")
        expect(target).to_be_focused()
        expect(composer).to_have_value(DRAFT)
        expect(page.locator(".context-select[aria-current=page]")).to_have_text(CHAT)
        page.get_by_role("button", name="Open settings").click()
        expect(page.get_by_role("combobox", name="Theme")).to_be_visible()
        # A Git archive has no HEAD. Keep this synthetic label the same length
        # as in an ordinary working tree regardless of Vite's build metadata.
        build = page.locator(".setting-row").filter(has_text="UI build").locator("small")
        build.evaluate("el => el.textContent = '0123456789ab'")
        capture("settings", ["settings"])
        page.keyboard.press("Escape")
        expect(page.locator(".workspace-dialog")).to_have_count(0)

        open_fixture("deviceNames&access")
        expect(page.get_by_role("heading", name="Chrome on Android")).to_be_visible()
        capture("access", ["access"])
        if phone:
            open_fixture("voice&android&availableUpdate")
            expect(button("Download and install")).to_be_visible()
            button("Open chats menu").tap()
            button(CHAT).tap()
            expect(page.locator(".attachment-preview")).to_be_visible()
            button("Record voice note").tap()
            button("Continue to microphone").tap()
            expect(button("Stop and save recording")).to_be_visible()
            capture("recording", ["conversation"], "bottom")
            for control in (button("Download and install"), button("Send"), button("Stop and save recording")):
                control.scroll_into_view_if_needed()
                expect(control).to_be_in_viewport(ratio=0.99)
                assert control.evaluate("""el => {
                  for (let p = el.parentElement; p; p = p.parentElement)
                    if (p.scrollTop && getComputedStyle(p).overflowY === 'hidden') return false;
                  return true;
                }""")


def compare(args, results, failures):
    baseline = json.loads((args.before / "metrics.json").read_text())
    for field in ("clock", "browser", "axe"):
        if results[field] != baseline[field]:
            raise ValueError(f"Different {field} in reference capture")
    if results["states"].keys() != baseline["states"].keys():
        raise ValueError("Reference must contain the same states")
    cases = {"chat": "Koniec rozmowy", "start": "Początek rozmowy", "drawer": "Lista rozmów",
             "settings": "Ustawienia", "rename": "Zmiana nazwy", "access": "Dostęp urządzeń",
             "recording": "Nagrywanie i dostępna aktualizacja"}
    labels = {"messages": "wiadomości", "rows": "rozmowy", "settings": "ustawienia",
              "devices": "urządzenia", "actions": "czynności", "title": "nagłówki"}
    sections = []
    links = []
    for key, current in results["states"].items():
        previous = baseline["states"][key]
        issues = losses(previous, current)
        if issues:
            failures.setdefault(key, []).extend(issues)
        size, zoom, scheme, view = key.split("-")
        theme = "jasny" if scheme == "light" else "ciemny"
        title = f"{cases[view]} · {size} · {zoom}% · {theme}"
        if view == "chat":
            links.append(f'<a href="#{key}">{size} · {zoom}% · {theme}</a>')
        figures = []
        for label, directory, data in [("Przed", args.before, previous), ("Po", args.out, current)]:
            image = base64.b64encode((directory / f"{key}.png").read_bytes()).decode()
            counts = []
            for name, rows in data["metrics"].items():
                if name in labels:
                    full = sum(row["full"] for row in rows)
                    chars = sum(row["chars"] for row in rows)
                    counts.append(f"{labels[name]} {full}/{len(rows)} ({chars} zn.)")
            figures.append(f'<figure><figcaption><strong>{label}</strong> · {" · ".join(counts)}</figcaption>'
                           f'<img loading="lazy" alt="{title}, {label.lower()}" src="data:image/png;base64,{image}"></figure>')
        status = escape(", ".join(failures.get(key, [])))
        sections.append(f'<section id="{key}"><h2>{title}</h2><p>{status}</p><div>{"".join(figures)}</div>'
                        '<a href="#top">Wróć do spisu</a></section>')
    (args.out / "comparison.json").write_text(json.dumps(failures, indent=2))
    (args.out / "index.html").write_text(f"""<!doctype html><html lang="pl">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MDC · Porównanie widoków</title>
<style>
body {{color:#152c22;background:#f4f8f6;font:1rem/1.5 system-ui;margin:2vw}}
header {{max-width:70ch}} nav,div {{display:flex;flex-wrap:wrap;gap:1rem}}
section {{border-top:1px solid #71867a;margin:2rem 0}} a {{color:#005539}}
figure {{margin:0;flex:1 1 min(100%,26rem)}} img {{max-width:100%;margin-top:.7rem}}
section p {{color:#8e1515}} figcaption {{overflow-wrap:anywhere}}
</style><body id="top"><header><h1>MDC · Porównanie widoków</h1>
<p>Porównano {len(sections)} widoków z fikcyjnymi danymi. Chrome {escape(results["browser"])} w trybie ograniczonego ruchu.
Testy axe-core {escape(results["axe"])} obejmują poważne i krytyczne błędy.
Liczba widoków z zastrzeżeniami po zmianie wynosi {len(failures)}.</p>
<p>Podpisy podają liczbę całych elementów względem wszystkich i widoczne znaki bez spacji,
łącznie z metadanymi. Pomiar wykorzystuje geometrię tekstu i wykrywanie elementu pod kursorem.
Nagrywanie korzysta z symulowanego mikrofonu. Widoki telefonu pochodzą z przeglądarki.</p>
<nav aria-label="Wybór rozmiaru i motywu">{''.join(links)}</nav></header><main>{''.join(sections)}</main></body></html>""",
                                        encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Local Vite origin")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--axe", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--before", type=Path)
    mode.add_argument("--baseline", action="store_true", help="Record reference defects without failing the comparison setup")
    args = parser.parse_args()
    if args.before and args.before.resolve() == args.out.resolve():
        parser.error("Choose a separate output directory to preserve the reference")
    args.url = args.url.rstrip("/")
    url = urlparse(args.url)
    if (url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost") or url.username
            or url.path or url.query or url.fragment):
        parser.error("Use a local synthetic Vite origin")
    args.out.mkdir(exist_ok=True, parents=True)
    expect.set_options(timeout=12000)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", args=[
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
        ])
        results = {"clock": CLOCK, "browser": browser.version, "states": {}}
        for scheme in ("light", "dark"):
            for zoom in (100, 200):
                for width, height in ((1440, 920), (320, 640)):
                    run_case(browser, args, results, width, height, scheme, zoom)
                    (args.out / "metrics.json").write_text(json.dumps(results, indent=2))
        browser.close()
    failures = {}
    for key, data in results["states"].items():
        issues = [name for name in ("axe", "overflow", "animations") if data[name]]
        issues.extend(target_issues(data))
        if any(row["height"] < (48 if data["touch"] else 32) for row in data["metrics"].get("rows", [])):
            issues.append("short chat row")
        if issues:
            failures[key] = issues
    if args.before:
        compare(args, results, failures)
    if args.baseline:
        # Only completed captures reach this point. Setup, interactions,
        # measurement errors and failing negative controls are still fatal.
        (args.out / "reference-issues.json").write_text(json.dumps(failures, indent=2))
        print("REFERENCE", len(results["states"]), "states with", len(failures), "affected states")
        return
    if failures:
        raise SystemExit(json.dumps(failures, indent=2))
    print("PASS", len(results["states"]), "states")


if __name__ == "__main__":
    main()
