import assert from "node:assert/strict";
import { globSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = realpathSync(fileURLToPath(new URL("../../apps", import.meta.url)));
const { sources } = JSON.parse(readFileSync(new URL("../../docs/material-inventory.json", import.meta.url), "utf8"));

function read(path) {
  const local = realpathSync(resolve(root, path));
  assert.ok(local.startsWith(root + sep), `Outside apps: ${path}`);
  return readFileSync(local, "utf8");
}

function files(pattern) {
  const matches = globSync(pattern, { cwd: root })
    .map(path => path.replaceAll("\\", "/"))
    .filter(path => !path.startsWith("mobile/android/capacitor-cordova-android-plugins/") && !path.endsWith(".test.ts"));
  assert.ok(matches.length, `Discovery pattern matched nothing: ${pattern}`);
  return matches;
}

// Discover independently of the inventory. No generated WebView assets, test
// harnesses or SDK resources. System-owned handoffs are recorded at the caller.
function discover() {
  const owners = new Set([
    ...files("web/src/**/*.tsx").filter(path => !path.endsWith(".test.tsx") && path !== "web/src/e2e.tsx"),
    ...files("desktop/resources/**/*.html"),
    ...files("mobile/ios/App/App/**/*.storyboard"),
  ]);
  const include = (pattern, renders) => {
    for (const path of files(pattern)) if (renders.test(read(path))) owners.add(path);
  };
  include("desktop/src/**/*.ts", /new BrowserWindow\(|Menu\.buildFromTemplate\(|dialog\.showMessageBox\(/);
  include("mobile/ios/App/App/**/*.swift", /\b(?:WindowGroup|UIViewControllerRepresentable|UIAlertController|UIActivityViewController|UIViewController|View)\b/);
  include("mobile/android/*/src/main/java/**/*.{kt,java}", /setContentView\(|AlertDialog\.Builder\(|Notification\.Builder\(|@Composable\b/);
  return owners;
}

function tree(path) {
  return ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
}

function visit(node, inspect) {
  inspect(node);
  ts.forEachChild(node, child => visit(child, inspect));
}

function checkDestinations(map) {
  const app = tree("web/src/App.tsx").statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "App");
  assert.ok(app?.body, "Missing App router");
  const registered = new Set(Object.entries(map).filter(([file]) => file.startsWith("web/src/"))
    .flatMap(([, rows]) => rows.map(row => row.template)));
  visit(app.body, node => {
    if (!ts.isJsxSelfClosingElement(node) && !ts.isJsxOpeningElement(node)) return;
    const tag = node.tagName.getText();
    assert.ok(registered.has(tag), `Unmapped App destination ${tag}`);
  });
}

// A newly added dialog must get its own row even when no file was added.
function checkPanels(map, path, name) {
  const type = tree(path).statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === name);
  assert.ok(type, `Missing ${path} ${name}`);
  const kinds = new Set();
  visit(type, node => {
    if (!ts.isPropertySignature(node) || node.name.getText() !== "kind") return;
    const cases = ts.isUnionTypeNode(node.type) ? node.type.types : [node.type];
    for (const member of cases) {
      assert.ok(ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal), `Expected literal ${name} kind`);
      kinds.add("panel:" + member.literal.text);
    }
  });
  assert.ok(kinds.size, `No dialogs discovered in ${name}`);
  const panels = map[path].filter(row => row.id.startsWith("panel:"));
  assert.deepEqual(new Set(panels.map(row => row.id)), kinds, `Unmapped or obsolete panel in ${path}`);
  assert.ok(panels.every(row => row.template === "WorkspaceDialog"), `Unexpected dialog template in ${path}`);
  assert.match(read(path), /<WorkspaceDialog\b/);
}

function checkAndroid(map) {
  for (const path of files("mobile/android/*/src/main/AndroidManifest.xml")) {
    const module = path.slice(0, -"AndroidManifest.xml".length);
    const owners = Object.entries(map).filter(([file]) => file.startsWith(module));
    const activities = [...read(path).matchAll(/<activity\b[^>]*?android:name="([^"]+)"/g)];
    assert.ok(activities.length, `No activities found in ${path}`);
    for (const [, activity] of activities) {
      const name = activity.split(".").at(-1);
      assert.ok(owners.some(([, rows]) => rows.some(row => row.template === name)), `Unmapped activity ${activity}`);
    }
  }
  const layouts = Object.entries(map).flatMap(([file, rows]) =>
    rows.flatMap(row => (row.layouts ?? []).map(layout => file.split("/java/")[0] + "/res/layout/" + layout + ".xml")));
  assert.deepEqual(layouts.sort(), files("mobile/android/*/src/main/res/layout*/*.xml").sort(), "Unmapped or obsolete layout");
}

function checkRows(path, rows) {
  const code = read(path);
  const components = new Set();
  if (path.endsWith(".tsx")) visit(tree(path), node => {
    if (ts.isFunctionDeclaration(node) && node.name) components.add(node.name.text);
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) components.add(node.name.getText());
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) components.add(node.tagName.getText());
  });
  assert.ok(Array.isArray(rows) && rows.length, `No views in ${path}`);
  const ids = new Set();
  for (const row of rows) {
    for (const prop of ["id", "template", "entry", "states", "recovery", "test", "journey"]) {
      assert.ok(typeof row[prop] === "string" && row[prop].trim(), `Missing ${prop} in ${path} ${row.id}`);
    }
    assert.ok(!ids.has(row.id), `Duplicate ${path} ${row.id}`);
    ids.add(row.id);
    assert.match(row.template, /^\w+$/);
    const bound = path.endsWith(".tsx") ? components.has(row.template) : new RegExp(`\\b${row.template}\\b`).test(code);
    assert.ok(bound, `Missing template ${row.template} in ${path}`);
    assert.match(row.test, /(?:\.test\.(?:tsx?|mjs)|Test\.kt|Tests\.swift|\/e2e\/\w+\.py)$/);
    const journey = row.journey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = row.test.includes(".test.")
      ? `(?:\\bit|\\btest|\\))\\(\\s*["']${journey}["']`
      : `\\b(?:fun|func|def)\\s+${journey}\\(`;
    assert.ok(new RegExp(pattern).test(read(row.test)), `Missing journey in ${row.test}: ${row.journey}`);
  }
}

function checkOwners(map) {
  for (const file of discover()) assert.ok(Object.hasOwn(map, file), `Unmapped source ${file}`);
}

test("Material inventory binds owners, panel variants, manifests, layouts and test names", () => {
  checkOwners(sources);
  checkDestinations(sources);
  checkPanels(sources, "web/src/App.tsx", "WorkspacePanel");
  checkPanels(sources, "web/src/IosWorkspace.tsx", "OpenDialog");
  checkAndroid(sources);
  for (const [file, rows] of Object.entries(sources)) checkRows(file, rows);
});

test("rejects a missing owner, panel, activity, layout, template or journey", () => {
  const map = structuredClone(sources);
  const app = "web/src/App.tsx";
  map["web/src/AccessPage.tsx"] = map["web/src/AccessPage.tsx"].filter(row => row.template !== "AccessPage");
  assert.throws(() => checkDestinations(map), /Unmapped App destination AccessPage/);
  const [gate] = map[app];
  assert.throws(() => checkRows(app, [{ ...gate, template: "MissingTemplate" }]), /Missing template/);
  assert.throws(() => checkRows(app, [{ ...gate, journey: "unknown scenario" }]), /Missing journey/);
  map[app] = map[app].filter(row => row.id !== "panel:rename");
  assert.throws(() => checkPanels(map, app, "WorkspacePanel"), /Unmapped or obsolete panel/);
  delete map[app];
  assert.throws(() => checkOwners(map), /Unmapped source/);
  const launch = Object.values(map).flat().find(row => row.template === "MainActivity");
  launch.layouts = [];
  assert.throws(() => checkAndroid(map), /Unmapped or obsolete layout/);
  launch.template = "ObsoleteActivity";
  assert.throws(() => checkAndroid(map), /Unmapped activity/);
});
