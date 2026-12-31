import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import ts from "typescript";
import { CONTEXT_ORIGIN_PALETTE } from "../../apps/web/src/context-origins.ts";

const root = new URL("../../apps/web/src/", import.meta.url);
const read = file => readFileSync(new URL(file, root), "utf8");
const sheets = new Set(["material.css", "theme.css", "access.css", "chat-context-menu.css",
  "ios-workspace.css", "voice-copy-menu.css", "voice-player.css"]);
const color = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|oklab|lch|oklch|color)\s*\(/i;
const styleFile = /\.(?:css|less|scss|sass|styl)(?:[?#]|$)/i;

// Each exception is consumed once. These values depend on measured bounds,
// progress, account-assigned origin or live audio, never feature preferences.
const geometry = {
  "chat-context-menu.tsx": ['style={{ left: position.x, top: position.y }}'],
  "media.tsx": ['style={{ left: position.x, top: position.y }}'],
  "workspace-view.tsx": ['style={position}', 'style={originStyle(contextOrigin(context, origins))}',
    'element.style.height = "auto"',
    'element.style.height = `${Math.max(48, Math.min(element.scrollHeight, 160, (window.visualViewport?.height ?? window.innerHeight) * 0.25))}px`'],
  "sidebar-resize.tsx": ['sidebar.style.width = compact ? "" : `${width}px`', 'sidebar.style.width = ""'],
  "IosWorkspace.tsx": ['root.style.setProperty("--ipad-viewport-height", `${viewport.height}px`)'],
  "update-ui.tsx": ['style={{ width: `${native.progress?.percent ?? 0}%` }}'],
  "voice-view.tsx": ['style={progressStyle}', 'bar.style.transform = `scaleY(${Math.max(0.09, history[index]!).toFixed(2)})`',
    'mic.style.setProperty("--voice-level-glow", `${level * 7}px`)'],
  "voice-copy-menu.tsx": ['menu.style.maxWidth = `${Math.max(0, viewWidth - 2 * inset)}px`',
    'menu.style.maxHeight = `${Math.max(0, viewHeight - 2 * inset)}px`', 'menu.style.left = `${left}px`', 'menu.style.top = `${top}px`'],
};

// These optional slots predate the material controls. Only data and callbacks
// may cross this boundary, never computed keys, nested spreads or style slots.
function knownSpread(file, tag, node) {
  if (file === "voice-view.tsx") return (tag === "VoiceRecorderMeter" && node.getText() === "meter")
    || (tag === "VoicePlayer" && node.getText() === "props");
  const slots = {
    "App.tsx": { IosNativeContextReader: ["share", "live"], WorkspaceDialog: ["description", "initialFocusRef"] },
    "IosWorkspace.tsx": { WorkspaceDialog: ["description"], ChatSidebar: ["listNotice"] },
  }[file]?.[tag];
  if (!slots) return false;
  function matches(n) {
    if (ts.isParenthesizedExpression(n)) return matches(n.expression);
    if (ts.isConditionalExpression(n)) return matches(n.whenTrue) && matches(n.whenFalse);
    return ts.isObjectLiteralExpression(n) && n.properties.every(p =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && slots.includes(p.name.getText()));
  }
  return matches(node);
}

function checkSource(file, source, example = false) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const errors = tree.parseDiagnostics.map(d => d.messageText);
  const owner = file === "material.tsx";
  const compact = expression => expression.replace(/\s+/g, "");
  const allowed = new Set(geometry[file]?.map(compact));
  const factories = new Set(["createElement", "cloneElement", "jsx", "jsxs"]);
  const names = new Map();
  const fail = (n, reason) => errors.push(`${file}:${tree.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${reason}`);
  const raw = /^(button|input|textarea|select|style|link)$/;
  const external = /^(color|background|font|fontSize|borderRadius|css|sx|dangerouslySetInnerHTML)$/;
  let slider = file === "voice-view.tsx";
  let screen = 0;
  let group = 0;
  let rows = 0;
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
      const symbol = (binding.propertyName ?? binding.name).text;
      if (factories.has(symbol)) factories.add(binding.name.text);
      if (/\/material(?:\.[jt]sx?)?$/.test(statement.moduleSpecifier.text)) names.set(binding.name.text, symbol);
    }
  }

  function walk(n) {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      let value = n.initializer;
      while (ts.isAsExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression;
      if (ts.isStringLiteralLike(value) && raw.test(value.text)) fail(n, "aliased raw control");
      if (ts.isIdentifier(n.name) && factories.has(value.name?.text ?? value.text)) factories.add(n.name.text);
      if (ts.isObjectBindingPattern(n.name)) for (const binding of n.name.elements) {
        if (factories.has(binding.propertyName?.text)) factories.add(binding.name.getText());
      }
    }
    if (ts.isAsExpression(n) && n.type.getText() === "CSSProperties") {
      const expected = {
        "voice-view.tsx": ['"--voice-progress"'],
        "workspace-view.tsx": ['"--origin-light"', '"--origin-light-active"', '"--origin-dark"', '"--origin-dark-active"'],
      }[file];
      if (!expected || !ts.isObjectLiteralExpression(n.expression) ||
        n.expression.properties.some(p => !ts.isPropertyAssignment(p) || !expected.includes(p.name.getText())))
        fail(n, "unexpected style object");
    }
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
      const tag = n.tagName.getText();
      const native = /^[a-z][\w-]*$/.test(tag);
      const props = n.attributes.properties;
      if (raw.test(tag) && !owner) {
        if (slider && tag === "input" && props.some(p => p.getText() === 'type="range"')) slider = false;
        else fail(n, `use a shared control instead of <${tag}>`);
      }
      if (example) {
        const name = names.get(tag);
        const parent = ts.isJsxSelfClosingElement(n) ? n.parent : n.parent.parent;
        const outer = ts.isJsxElement(parent) ? names.get(parent.openingElement.tagName.getText()) : undefined;
        if (name === "SettingsScreen") screen++;
        else if (name === "SettingsSection" && outer === "SettingsScreen") group++;
        else if (["SettingSwitch", "SettingValue"].includes(name) && outer === "SettingsSection") rows++;
        else fail(n, "expected SettingsScreen > SettingsSection > SettingSwitch or SettingValue");
      }
      const seen = new Set();
      for (const prop of props) {
        if (ts.isJsxSpreadAttribute(prop)) {
          if (!owner && !knownSpread(file, tag, prop.expression)) fail(prop, "pass named domain props without a spread");
          continue;
        }
        const key = prop.name.getText();
        if (seen.has(key)) fail(prop, "duplicate JSX prop");
        seen.add(key);
        if (key === "style" && !allowed.delete(compact(prop.getText())) || external.test(key) ||
            (!native && ["className", "style", "variant", "size", "width", "height"].includes(key))) fail(prop, "unowned presentation prop");
        if (native && !owner && key === "onClick" && !raw.test(tag) && tag !== "a") fail(prop, "use a shared command");
        if (native && !owner && key === "role" && /["'](button|switch|checkbox|radio|textbox|combobox|slider)["']/.test(prop.getText())) fail(prop, "hand-built control");
      }
    }
    if (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n)) {
      if (styleFile.test(n.text) && !(ts.isImportDeclaration(n.parent) && sheets.has(n.text.slice(2)) && n.text.startsWith("./"))) fail(n, "unowned stylesheet");
      if (color.test(n.text) && !(file === "context-origins.ts" &&
          ts.findAncestor(n, ts.isVariableDeclaration)?.name.getText() === "CONTEXT_ORIGIN_PALETTE")) fail(n, "literal color");
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === "style" ||
        ts.isElementAccessExpression(n) && n.argumentExpression.text === "style") {
      if (!allowed.delete(compact(n.parent.parent.getText()))) fail(n, "unowned DOM style");
    }
    if (ts.isCallExpression(n)) {
      const method = n.expression.name?.text ?? n.expression.getText();
      const arg = n.arguments[0]?.text;
      if (factories.has(method) && !(method === "createElement" && ["a", "canvas"].includes(arg) && n.arguments.length === 1)) fail(n, "use JSX and shared controls");
      if (method === "insertRule" || method === "setAttribute" && ["style", "class"].includes(arg)) fail(n, "unowned DOM presentation");
    }
    ts.forEachChild(n, walk);
  }
  walk(tree);
  if (example && (screen !== 1 || !group || !rows)) errors.push("expected one complete settings view");
  return errors;
}

function checkSheet(file, text) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const errors = [];
  if (!sheets.has(file)) errors.push("unregistered stylesheet");
  if (file === "material.css") {
    if (/@import/i.test(css)) errors.push("theme must be self-contained");
    return errors;
  }
  const paint = /(?:^|[;{])\s*(?:background(?:-color)?|color|stroke|fill|border-color)\s*:\s*([^;}]+)/gi;
  const semantic = /^(var\(|color-mix\(|transparent\b|inherit\b|none\b|currentColor\b|Highlight(?:Text)?\b|Canvas(?:Text)?\b|ButtonText\b)/i;
  if (color.test(css) || [...css.matchAll(paint)].some(([, value]) => !semantic.test(value.trim())))
    errors.push("literal color");
  if (/@import\s+(?!["']\.\/material\.css["'])/i.test(css)) errors.push("unregistered CSS import");
  if (/\bfont(?:-size)?\s*:[^;}]*\dpx\b/.test(css)) errors.push("fixed-size typography");
  for (const [, token, value] of css.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) {
    if (file === "theme.css") {
      if (/^--origin-(active|bg)$/.test(token)) continue;
      if (/^--(accent|danger|focus|green|ink|line|muted|on-accent)$/.test(token) && /^Highlight(Text)?$/.test(value.trim())) continue;
      if (token === "--hover" && value.replace(/\s/g, "") === "color-mix(insrgb,HighlightText18%,Highlight)") continue;
    }
    if (file === "voice-player.css" && /^--voice-track(-fill)?$/.test(token)) continue;
    if (file === "ios-workspace.css" && token === "--ipad-card-inset") continue;
    errors.push(`unowned custom property ${token}`);
  }
  return errors.map(error => `${file}: ${error}`);
}

test("Web controls and theme declarations stay in their shared owners", () => {
  const errors = [];
  const { window } = new JSDOM(read("../index.html"));
  assert.equal(window.document.querySelector("style,[style],link[rel=stylesheet],button,input,textarea,select"), null);
  window.close();
  const assets = new URL("../public/", root);
  if (existsSync(assets)) assert.ok(!readdirSync(assets, { recursive: true }).some(file => styleFile.test(file)));
  assert.match(read("theme.css"), /@import\s+["']\.\/material\.css["']/);
  for (const file of readdirSync(root, { recursive: true })) {
    if (/\.(?:[cm]?[jt]sx?)$/.test(file) && !/\.test\.[jt]sx?$/.test(file) && file !== "e2e.tsx")
      errors.push(...checkSource(file, read(file)));
    if (styleFile.test(file)) errors.push(...checkSheet(file, read(file)));
  }
  assert.deepEqual(errors, []);
});

// WCAG relative luminance of the actual opaque sRGB theme pairs.
function luminance(hex) {
  assert.match(hex, /^#[a-f\d]{6}$/i);
  const [r, g, b] = hex.slice(1).match(/../g).map(channel => {
    const c = parseInt(channel, 16) / 255;
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

test("system dark equals explicit dark, text contrasts 4.5:1 and control boundaries 3:1", () => {
  const { window } = new JSDOM(`<style>${read("material.css")}</style>`);
  const rules = Array.from(window.document.styleSheets[0].cssRules);
  const dark = rules.find(r => r.selectorText === ':root[data-theme="dark"]');
  const media = rules.find(r => r.conditionText === "(prefers-color-scheme: dark)");
  const system = Array.from(media.cssRules).find(r => r.selectorText === ':root[data-theme="system"]');
  assert.equal(system.style.cssText, dark.style.cssText);
  const light = rules.find(r => r.selectorText === ":root" && r.style.getPropertyValue("--bg"));
  for (const [mode, { style, selectorText }] of [light, dark].entries()) {
    function contrast(fg, bg, minimum = 4.5) {
      const [a, b] = [fg, bg].map(name => luminance(name.startsWith("#") ? name : style.getPropertyValue("--" + name))).sort((x, y) => x - y);
      const ratio = (b + .05) / (a + .05);
      assert.ok(ratio >= minimum, `${selectorText} ${fg} on ${bg}: ${ratio.toFixed(2)}`);
    }
    for (const bg of ["bg", "surface", "side", "soft", "hover", "selected", "tonal"]) {
      for (const fg of ["ink", "muted", "accent", "green", "danger"]) contrast(fg, bg);
      if (bg !== "selected") contrast("outline", bg, 3);
    }
    for (const bg of ["accent", "selected", "tonal", "danger", "error-container"]) contrast("on-" + bg, bg);
    contrast("on-tonal", "hover");
    contrast("danger", "error-container", 3);
    contrast("warning-ink", "warning");
    for (const palette of CONTEXT_ORIGIN_PALETTE) {
      for (const color of palette.slice(2 * mode, 2 * mode + 2)) {
        contrast("ink", color);
        contrast("muted", color);
        contrast("accent", color, 3);
      }
    }
  }
  window.close();
});

const settings = 'import { SettingsScreen as Screen, SettingsSection, SettingSwitch as Toggle } from "./material.js";' +
  'export function Preferences() { return <Screen title="Preferences"><SettingsSection title="Chats">' +
  '<Toggle label="Alerts" checked={false} onChange={() => {}} /></SettingsSection></Screen>; }';

test("rejects manual controls and presentation escapes, including aliased imports and nested JSX", () => {
  assert.deepEqual(checkSource("Fixture.tsx", settings, true), []);
  for (const snippet of [
    'const render = () => <button />', 'const T = "input"; const view = <T/>',
    'import {createElement as make} from "react"; make("button")',
    'const h = React.createElement; h("select")', 'const {createElement: control} = React; control("button")',
    'const Tag = "textarea" as const; const view = <Tag />', 'const row = <div onClick={save} />',
    'const row = <div role="switch" />', 'const row = <div style={{"--bg": "red"}} />',
    'const row = <div {...props}/>', 'element.style.background = "red"', 'import "./new.module.css"',
    'const wrapper = () => <Command {...props}/>', 'const wrapper = () => <Field className="badge" />',
    'const render = () => rows.map(row => <span><textarea /></span>)',
    settings.replace("<Toggle ", '<Toggle label="duplicate" '),
    settings.replace("<Toggle ", '<Toggle color="red" '), settings.replace("<Toggle ", "<Toggle {...props} "),
  ]) assert.ok(checkSource("Fixture.tsx", snippet).length, snippet);
  assert.ok(checkSource("Fixture.tsx", settings.replaceAll("Screen title", "div title").replace("</Screen>", "</div>"), true).length);
  assert.ok(checkSource("Fixture.tsx", settings.replace("./material.js", "./fake.js"), true).length);
  assert.ok(checkSource("voice-view.tsx", 'const progressStyle = {"--bg":"red"} as CSSProperties;').length);
  assert.ok(checkSheet("fake.module.css", ".x{margin:0}").length);
  for (const rule of ["color:#ffeeaa", "background: red", "color:oklch(55% .25 10)", "--accent:var(--ink)", "font-size:15px"])
    assert.ok(checkSheet("theme.css", `.x{${rule}}`).length, rule);
});

if (process.env.MDC_UI_EXAMPLE) test("isolated settings exercise uses the production control contract", () => {
  assert.deepEqual(checkSource("Fixture.tsx", readFileSync(process.env.MDC_UI_EXAMPLE, "utf8"), true), []);
});
