import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = file => readFile(new URL(file, import.meta.url), 'utf8');

test('UIKit drop sheet uses both MDC schemes and keeps a single-item review handoff', async () => {
  const swift = await read('../ios/App/App/WorkspacePresentation.swift');
  const css = await read('../../web/src/material.css');
  const schemes = [':root', ':root[data-theme="dark"]'].map(selector => {
    const start = css.indexOf(selector + ' {');
    assert.notEqual(start, -1, selector);
    return css.slice(start, css.indexOf('}', start));
  });
  for (const role of ['surface', 'ink', 'muted', 'accent', 'outline']) {
    const pair = schemes.map(scheme => scheme.match(new RegExp(`--${role}:\\s*#([0-9a-f]{6});`, 'i'))?.[1]);
    assert.ok(pair.every(Boolean), role);
    assert.ok(swift.includes(`let ${role} = pair(0x${pair[0]}, 0x${pair[1]})`), role);
  }
  assert.match(swift, /session\.items\.count == 1 && session\.hasItemsConforming/);
  assert.match(swift, /guard dropInteraction\(interaction, canHandle: session\)[^\n]*\n\s*onSelection\(self, item\.itemProvider\)/);
  assert.doesNotMatch(await read('../ios/App/App.xcodeproj/project.pbxproj'), /DropProbe/);
});
