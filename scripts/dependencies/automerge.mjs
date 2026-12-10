#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  changeType, dependencyMetadata, eligiblePr, fixesAdvisory, isDependabot, lockChanges,
  manifestChanges, repositoryPattern, requiredCiProtection, shaPattern, tagVersions, workflowChanges,
} from './policy.mjs';

const skipped = reason => ({ merged: false, reason });
const qualityWorkflow = '.github/workflows/quality.yml';
const platformWorkflows = ['.github/workflows/native-installers.yml', '.github/workflows/android.yml'];
const mergeWorkflows = [qualityWorkflow, ...platformWorkflows];

function applicableWorkflows(files) {
  return [qualityWorkflow, ...platformWorkflows.filter(workflow => {
    const source = readFileSync(new URL(`../../${workflow}`, import.meta.url), 'utf8');
    const trigger = parse(source, { maxAliasCount: 0 })?.on?.pull_request;
    if (!Array.isArray(trigger?.paths) || !trigger.paths.every(glob => typeof glob === 'string' && !glob.startsWith('!'))) {
      throw new Error(`Unsupported pull request path filter in ${workflow}.`);
    }
    return files.some(({ filename }) => trigger.paths.some(glob => path.matchesGlob(filename, glob)));
  })];
}

const paths = {
  npm: /^(?:pnpm-lock\.yaml|package\.json|(?:apps|packages)\/[\w.-]+\/package\.json)$/,
  actions: /^\.github\/workflows\/[\w.-]+\.ya?ml$/,
};

export function mergeDependencyUpdate({ event, env = process.env, run = execFileSync }) {
  const repository = env.MDC_GITHUB_REPOSITORY ?? '';
  if (!repositoryPattern.test(repository)) throw new Error('Invalid repository.');
  const workflow = event?.workflow_run;
  const head = workflow?.head_sha, branch = workflow?.head_branch;
  const prefix = /^dependabot\/(npm_and_yarn|github_actions)\/[\w.@/-]+$/.exec(branch ?? '')?.[1];
  if (workflow?.event !== 'pull_request' || workflow.conclusion !== 'success' || !mergeWorkflows.includes(workflow.path) ||
      workflow.head_repository?.full_name !== repository || !prefix || !shaPattern.test(head) ||
      !Number.isSafeInteger(workflow.id) || workflow.id < 1 || !Number.isSafeInteger(workflow.run_attempt) || workflow.run_attempt < 1) {
    return skipped('No successful PR validation run for a same-repository Dependabot branch.');
  }
  const ecosystem = prefix === 'npm_and_yarn' ? 'npm' : 'actions';
  const root = `repos/${repository}`;
  const options = { encoding: 'utf8', env: { ...env, GH_TOKEN: env.MDC_GITHUB_TOKEN ?? '' }, maxBuffer: 32 * 1024 * 1024 };
  const api = (endpoint, flags = []) => JSON.parse(run('gh', ['api', ...flags, endpoint], options));
  const pages = endpoint => {
    const result = api(endpoint, ['--paginate', '--slurp']);
    if (!Array.isArray(result) || !result.every(Array.isArray)) throw new Error('GitHub returned an incomplete paginated response.');
    return result.flat();
  };

  // GitHub sometimes omits pull_requests from a workflow_run payload, even for this repository.
  const owner = repository.split('/')[0];
  const query = new URLSearchParams({ state: 'open', base: 'main', head: `${owner}:${branch}`, per_page: '100' });
  const candidates = api(`${root}/pulls?${query}`);
  if (!Array.isArray(candidates) || candidates.length !== 1 || !isDependabot(candidates[0]?.user) ||
      candidates[0].head?.sha !== head) {
    return skipped('The tested head no longer identifies one eligible Dependabot pull request.');
  }
  const pr = candidates[0];
  if (!Number.isSafeInteger(pr.number) || pr.number < 1) return skipped('Invalid pull request number.');
  const endpoint = `${root}/pulls/${pr.number}`;
  const details = api(endpoint);
  // The list-pulls response does not include changed_files on GitHub.
  if (!eligiblePr(details, repository, head, branch) || details.base.sha !== pr.base.sha) {
    return skipped('The pull request changed since the validation run.');
  }

  // Compare immutable commits, with GitHub verifying the single head commit and returning the full PR file list.
  const base = details.base.sha;
  const comparison = api(`${root}/compare/${base}...${head}`);
  const commit = comparison?.commits?.[0];
  const mergeBase = comparison?.merge_base_commit;
  const files = comparison?.files;
  if (comparison?.base_commit?.sha !== base || !shaPattern.test(mergeBase?.sha) ||
      comparison.total_commits !== 1 || comparison.commits?.length !== 1 || commit?.sha !== head ||
      commit.parents?.length !== 1 || commit.parents[0].sha !== mergeBase.sha || !isDependabot(commit.author) ||
      commit.commit?.verification?.verified !== true || commit.commit.verification.reason !== 'valid' ||
      !Array.isArray(files) || files.length !== details.changed_files || new Set(files.map(file => file?.filename)).size !== files.length ||
      !files.every(file => file?.status === 'modified' && paths[ecosystem].test(file.filename) && shaPattern.test(file.sha))) {
    return skipped('The verified head or changed files require manual review.');
  }
  const queryRuns = new URLSearchParams({ event: 'pull_request', head_sha: head, per_page: '100' });
  const runs = api(`${root}/actions/runs?${queryRuns}`);
  if (!Array.isArray(runs?.workflow_runs) || runs.total_count !== runs.workflow_runs.length) {
    return skipped('GitHub returned an incomplete validation run list.');
  }
  for (const required of applicableWorkflows(files)) {
    const run = runs.workflow_runs.filter(candidate => candidate.path === required && candidate.event === 'pull_request' &&
      candidate.head_branch === branch && candidate.head_sha === head && candidate.head_repository?.full_name === repository &&
      Number.isSafeInteger(candidate.run_number)).sort((a, b) => b.run_number - a.run_number)[0];
    if (run?.status !== 'completed' || run.conclusion !== 'success' || !Number.isSafeInteger(run.id) || run.id < 1 ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return skipped(`Awaiting successful validation from ${required}.`);
    const jobs = api(`${root}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    const requiredJobs = required === qualityWorkflow ? jobs?.jobs?.filter(job => job.name === 'ci') : jobs?.jobs;
    if (jobs?.total_count !== jobs?.jobs?.length || !requiredJobs?.length || (required === qualityWorkflow && requiredJobs.length !== 1) ||
        !requiredJobs.every(job => job.head_sha === head && job.run_id === run.id && job.status === 'completed' && job.conclusion === 'success')) {
      return skipped(`Required jobs have not passed in ${required}.`);
    }
  }

  const metadata = dependencyMetadata(commit.commit.message, ecosystem);
  if (!metadata) {
    return skipped('Dependabot metadata requires manual review.');
  }

  const tree = ref => {
    if (!shaPattern.test(ref)) throw new Error('Invalid tree SHA.');
    const result = api(`${root}/git/trees/${ref}?recursive=1`);
    if (result?.sha !== ref || result.truncated !== false || !Array.isArray(result.tree)) throw new Error('GitHub returned an incomplete tree.');
    return new Map(result.tree.map(entry => [entry.path, entry]));
  };
  const oldTree = tree(mergeBase.commit?.tree?.sha), newTree = tree(commit.commit.tree?.sha);
  const read = sha => {
    const blob = api(`${root}/git/blobs/${sha}`);
    if (blob?.sha !== sha || blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('Invalid Git blob.');
    const bytes = Buffer.from(blob.content, 'base64');
    if (bytes.length !== blob.size) throw new Error('Incomplete Git blob.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const changes = [];
  for (const { filename, sha } of files) {
    const old = oldTree.get(filename), next = newTree.get(filename);
    if (old?.type !== 'blob' || next?.type !== 'blob' || old.mode !== '100644' || next.mode !== '100644' ||
        !shaPattern.test(old.sha) || next.sha !== sha || old.sha === sha) return skipped(`Unexpected Git object for ${filename}.`);
    const before = read(old.sha), after = read(next.sha);
    let diff;
    if (ecosystem === 'actions') {
      diff = workflowChanges(before, after);
    } else if (filename === 'pnpm-lock.yaml') {
      diff = lockChanges(parse(before, { maxAliasCount: 0 }), parse(after, { maxAliasCount: 0 }), metadata);
    } else {
      diff = manifestChanges(JSON.parse(before), JSON.parse(after));
    }
    if (!diff || (filename !== 'pnpm-lock.yaml' && diff.length === 0)) return skipped(`Edits to ${filename} require manual review.`);
    changes.push(...diff);
  }
  const seen = new Set(), tags = new Map(), advisoryCache = new Map();
  const version = (name, sha) => {
    if (!tags.has(name)) tags.set(name, tagVersions(pages(`repos/${name}/tags?per_page=100`)));
    const candidates = tags.get(name).get(sha);
    return candidates?.size === 1 ? [...candidates][0] : undefined;
  };
  const advisories = (name, version) => {
    const affected = `${name}@${version}`;
    if (!advisoryCache.has(affected)) {
      const query = new URLSearchParams({ ecosystem, type: 'reviewed', affects: affected, per_page: '100' });
      advisoryCache.set(affected, pages(`advisories?${query}`));
    }
    return advisoryCache.get(affected);
  };
  for (const change of changes) {
    const { name } = change;
    const { before, after } = ecosystem === 'actions' ? { before: version(name, change.before), after: version(name, change.after) } : change;
    const entry = metadata.get(name);
    const type = changeType(before, after);
    if (!entry || !type || type !== entry.type || after !== entry.version) {
      return skipped('A changed dependency version requires manual review.');
    }
    if (type === 'major' && !fixesAdvisory({ name, before, after }, ecosystem, advisories(name, before), advisories(name, after))) {
      return skipped('A major update without a verified security fix requires manual review.');
    }
    seen.add(name);
  }
  if (seen.size !== metadata.size) return skipped('The verified changes do not cover every declared dependency.');

  const current = api(endpoint);
  if (!eligiblePr(current, repository, head, branch) || current.base.sha !== base || current.changed_files !== files.length) {
    return skipped('The pull request changed during policy checks.');
  }
  const protection = api(`${root}/branches/main`);
  if (!requiredCiProtection(protection) || protection.commit?.sha !== base) {
    return skipped('Current main must require GitHub Actions ci for everyone.');
  }
  try {
    const result = api(`${endpoint}/merge`, ['--method', 'PUT', '-f', `sha=${head}`, '-f', 'merge_method=squash']);
    if (result?.merged !== true) return skipped('GitHub withheld the merge.');
  } catch (error) {
    const message = error.stderr ?? '';
    if (ecosystem === 'actions' && /without [`']?workflows[`']? permission/i.test(message)) {
      return { ...skipped('GitHub requires workflow-file permission to merge these eligible action pins. The pull request is still open.'), warning: true };
    }
    if (/\(HTTP (405|409)\)/.test(message)) return skipped('GitHub withheld the merge because the head changed or a requirement is pending.');
    throw error;
  }
  return { merged: true };
}

export function main() {
  const event = JSON.parse(readFileSync(process.env.MDC_GITHUB_EVENT_PATH ?? '', 'utf8'));
  const result = mergeDependencyUpdate({ event });
  if (result.merged) {
    process.stdout.write('Merged the verified Dependabot head after all applicable PR validation passed.\n');
  } else {
    const level = result.warning ? 'warning' : 'notice';
    process.stdout.write(`::${level}::No automated merge. ${result.reason}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
