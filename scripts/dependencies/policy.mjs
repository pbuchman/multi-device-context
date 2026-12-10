import { isDeepStrictEqual } from 'node:util';
import { isMap, isSeq, parse, parseDocument } from 'yaml';

export const shaPattern = /^[a-f0-9]{40}$/;
export const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
const npmName = /^(?:@[a-z\d_.-]+\/)?[a-z\d_.-]+$/;
const actionName = /^[a-z\d][a-z\d_.-]*\/[a-z\d][a-z\d_.-]*$/i;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const dependencySections = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (a, b) => isDeepStrictEqual(Object.keys(a).sort(), Object.keys(b).sort());

export function isDependabot(user) {
  return user?.login === 'dependabot[bot]' && user.id === 49699333 && user.type === 'Bot';
}

export function eligiblePr(pr, repository, head, branch) {
  return isDependabot(pr?.user) && pr.state === 'open' && pr.draft === false &&
    pr.base?.ref === 'main' && pr.base.repo?.full_name === repository && shaPattern.test(pr.base.sha) &&
    pr.head?.ref === branch && pr.head.repo?.full_name === repository && pr.head.sha === head &&
    Number.isSafeInteger(pr.changed_files) && pr.changed_files > 0 && pr.changed_files <= 300;
}

export function dependencyMetadata(message, ecosystem) {
  if (typeof message !== 'string') return;
  const blocks = [...message.matchAll(/^---\r?\n([\s\S]*?)^\.\.\.\r?$/gm)];
  if (blocks.length !== 1) return;
  const metadata = parse(blocks[0][1], { maxAliasCount: 0 });
  const entries = metadata?.['updated-dependencies'];
  if (!Array.isArray(entries) || entries.length === 0) return;
  const names = new Map();
  for (const entry of entries) {
    const name = entry?.['dependency-name'];
    const format = ecosystem === 'npm' ? npmName : actionName;
    const version = entry?.['dependency-version'];
    const type = entry?.['update-type'];
    if (typeof name !== 'string' || !format.test(name) || names.has(name) || typeof version !== 'string' ||
      !versionPattern.test(version.replace(/^v/, '')) || !['version-update:semver-patch', 'version-update:semver-minor', 'version-update:semver-major'].includes(type)) return;
    names.set(name, { version: version.replace(/^v/, ''), type: type.slice('version-update:semver-'.length) });
  }
  return names;
}

function versionParts(version) {
  return versionPattern.exec(version)?.slice(1).map(BigInt);
}

export function changeType(before, after) {
  const old = versionParts(before), next = versionParts(after);
  if (!old || !next || next[0] < old[0]) return;
  if (next[0] > old[0]) return 'major';
  if (next[1] > old[1]) return 'minor';
  if (next[1] === old[1] && next[2] > old[2]) return 'patch';
}

export function manifestChanges(before, after) {
  if (!record(before) || !record(after) || !sameKeys(before, after)) return;
  const changes = [];
  for (const key of Object.keys(before)) {
    if (isDeepStrictEqual(before[key], after[key])) continue;
    const a = before[key], b = after[key];
    if (!dependencySections.has(key) || !record(a) || !record(b) || !sameKeys(a, b)) return;
    for (const [name, old] of Object.entries(a)) {
      const next = b[name];
      if (old === next) continue;
      if (!npmName.test(name) || typeof old !== 'string' || typeof next !== 'string') return;
      const prefix = old.match(/^[~^]?/)[0];
      if (prefix !== next.match(/^[~^]?/)[0]) return;
      const before = old.slice(prefix.length), after = next.slice(prefix.length);
      if (!changeType(before, after)) return;
      changes.push({ name, before, after });
    }
  }
  return changes;
}

function lockPackageVersions(packages, name) {
  return Object.keys(packages).filter(key => key.startsWith(`${name}@`)).map(key => key.slice(name.length + 1));
}

function importerChanges(before, after, targets) {
  if (!record(before) || !record(after) || !sameKeys(before, after)) return;
  const changes = [];
  for (const [path, importer] of Object.entries(before)) {
    const updated = after[path];
    if (!record(importer) || !record(updated) || !sameKeys(importer, updated)) return;
    for (const [section, dependencies] of Object.entries(importer)) {
      const replacements = updated[section];
      if (isDeepStrictEqual(dependencies, replacements)) continue;
      if (!dependencySections.has(section) || !record(dependencies) || !record(replacements) || !sameKeys(dependencies, replacements)) return;
      for (const [name, old] of Object.entries(dependencies)) {
        const next = replacements[name];
        if (isDeepStrictEqual(old, next)) continue;
        if (!record(old) || !record(next) || !sameKeys(old, next) ||
            !Object.keys(old).every(key => ['specifier', 'version'].includes(key) || isDeepStrictEqual(old[key], next[key])) ||
            typeof old.version !== 'string' || typeof next.version !== 'string') return;
        const before = old.version.split('(')[0], after = next.version.split('(')[0];
        if (before === after && old.specifier === next.specifier) continue; // Peer contexts can be re-resolved.
        if (!targets.has(name) || !changeType(before, after)) return;
        if (old.specifier !== next.specifier && !manifestChanges({ dependencies: { [name]: old.specifier } }, { dependencies: { [name]: next.specifier } })) return;
        changes.push({ name, before, after });
      }
    }
  }
  return changes;
}

export function lockChanges(before, after, targets) {
  if (!record(before) || !record(after) || !sameKeys(before, after) || before.lockfileVersion !== '9.0' ||
    !record(before.packages) || !record(after.packages)) return;
  for (const key of Object.keys(before)) {
    if (!['importers', 'packages', 'snapshots'].includes(key) && !isDeepStrictEqual(before[key], after[key])) return;
  }
  for (const [key, pkg] of Object.entries(after.packages)) {
    if (Object.hasOwn(before.packages, key)) {
      if (!isDeepStrictEqual(before.packages[key], pkg)) return;
    } else if (!record(pkg?.resolution) || Object.keys(pkg.resolution).length !== 1 ||
        typeof pkg.resolution.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.resolution.integrity)) return;
  }
  const changes = importerChanges(before.importers, after.importers, targets);
  if (!changes) return;
  for (const [name, { version }] of targets) {
    const old = lockPackageVersions(before.packages, name), next = lockPackageVersions(after.packages, name);
    if (!next.includes(version)) return;
    for (const previous of old.filter(value => !next.includes(value))) {
      changes.push({ name, before: previous, after: version });
    }
  }
  return changes;
}

function actionPins(source) {
  const document = parseDocument(source);
  const jobs = document.get('jobs', true);
  if (document.errors.length || document.warnings.length || !isMap(jobs)) return;
  const pins = [];
  for (const { value: job } of jobs.items) {
    if (!isMap(job)) continue;
    const steps = job.get('steps', true);
    const uses = isSeq(steps) ? [job, ...steps.items] : [job];
    for (const step of uses.filter(isMap)) {
      const node = step.get('uses', true);
      if (!node?.range || typeof node.value !== 'string') continue;
      const start = source.lastIndexOf('\n', node.range[0]) + 1;
      const newline = source.indexOf('\n', node.range[1]);
      const end = newline === -1 ? source.length : newline;
      const line = source.slice(start, end);
      const pin = /^([ ]*(?:- +)?uses: +)([\w.-]+\/[\w.-]+)@([a-f0-9]{40})(?: +# +v?\d+(?:\.\d+){0,2})?[ ]*\r?$/.exec(line);
      if (pin && actionName.test(pin[2]) && node.value === `${pin[2]}@${pin[3]}`) {
        pins.push({ start, end, name: pin[2], sha: pin[3], line: `${pin[1]}${pin[2]}@SHA` });
      }
    }
  }
  let normalized = source;
  for (const pin of [...pins].reverse()) normalized = normalized.slice(0, pin.start) + pin.line + normalized.slice(pin.end);
  return { pins, normalized };
}

export function workflowChanges(before, after) {
  const old = actionPins(before), next = actionPins(after);
  if (!old || !next || old.normalized !== next.normalized || old.pins.length !== next.pins.length) return;
  return old.pins.flatMap(({ name, sha }, index) => {
    const replacement = next.pins[index];
    return sha === replacement.sha ? [] : [{ name, before: sha, after: replacement.sha }];
  });
}

export function tagVersions(tags) {
  const versions = new Map();
  for (const tag of tags) {
    const version = typeof tag?.name === 'string' && tag.name.replace(/^v/, '');
    if (!version || !versionPattern.test(version) || !shaPattern.test(tag.commit?.sha)) continue;
    const candidates = versions.get(tag.commit.sha) ?? new Set();
    candidates.add(version);
    versions.set(tag.commit.sha, candidates);
  }
  return versions;
}

export function fixesAdvisory({ name, before, after }, ecosystem, oldAdvisories, newAdvisories) {
  const stillAffected = new Set(newAdvisories.map(advisory => advisory?.ghsa_id));
  return oldAdvisories.some(advisory => advisory?.type === 'reviewed' && advisory.withdrawn_at === null &&
    /^GHSA-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{4}$/.test(advisory.ghsa_id) && !stillAffected.has(advisory.ghsa_id) &&
    Array.isArray(advisory.vulnerabilities) && advisory.vulnerabilities.some(vulnerability => {
      const rawPatch = vulnerability?.first_patched_version;
      const patched = typeof rawPatch === 'string' && rawPatch.replace(/^v/, '');
      return vulnerability?.package?.name === name && vulnerability.package.ecosystem === ecosystem && patched &&
        changeType(before, patched) && (patched === after || changeType(patched, after));
    }));
}

export function requiredCiProtection(branch) {
  return branch?.protected === true &&
    branch.protection?.required_status_checks?.enforcement_level === 'everyone' &&
    Array.isArray(branch.protection.required_status_checks.checks) &&
    branch.protection.required_status_checks.checks.some(check => check.context === 'ci' && check.app_id === 15368);
}
