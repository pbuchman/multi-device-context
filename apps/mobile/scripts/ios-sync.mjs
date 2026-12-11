import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const options = process.argv.slice(2);
if (options.length > 1 || (options.length === 1 && options[0] !== '--release')) {
  throw new Error('Usage: ios:sync [--release]');
}
if (options.includes('--release') && process.env.MDC_MOBILE_CONFIG_FIXTURE) {
  throw new Error('Release refuses fixture configuration');
}
for (const args of [['run', 'build', '--platform=ios', ...options], ['exec', 'cap', 'sync', 'ios']]) {
  const result = spawnSync('pnpm', args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
