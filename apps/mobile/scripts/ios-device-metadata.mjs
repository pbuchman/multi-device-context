import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const bundleId = 'com.multidevicecontext.ipad';
const numericVersion = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/u;
const buildNumber = /^[1-9]\d{0,3}$/u;

export function deviceBuildMetadata({ packageVersion, version, build, previousBuild }) {
  if (typeof version !== 'string' || !numericVersion.test(version) || version !== packageVersion) {
    throw new Error('Version must be three numeric components and equal the mobile package version');
  }
  if (typeof build !== 'string' || !buildNumber.test(build) ||
      typeof previousBuild !== 'string' ||
      (previousBuild !== '0' && !buildNumber.test(previousBuild)) ||
      Number(build) <= Number(previousBuild)) {
    throw new Error('Build must be a positive decimal integer (1–9999) greater than the explicitly recorded previous build');
  }
  return {
    version, build, bundleId,
    xcodeOverrides: [`MARKETING_VERSION=${version}`, `CURRENT_PROJECT_VERSION=${build}`],
  };
}

function osComponents(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2}))?$/u.test(value)) {
    throw new Error('Missing or invalid OS version');
  }
  return value.split('.').map(Number);
}

export function verifyDeviceInfo(info, expected, deviceOS) {
  if (info?.CFBundleIdentifier !== expected.bundleId ||
      info.CFBundleShortVersionString !== expected.version ||
      info.CFBundleVersion !== expected.build) {
    throw new Error('Built application bundle, marketing version, or build does not match');
  }
  if (!Array.isArray(info.CFBundleSupportedPlatforms) ||
      info.CFBundleSupportedPlatforms.length !== 1 || info.CFBundleSupportedPlatforms[0] !== 'iPhoneOS' ||
      !Array.isArray(info.UIDeviceFamily) ||
      info.UIDeviceFamily.length !== 1 || info.UIDeviceFamily[0] !== 2) {
    throw new Error('Built application must target physical iPad only');
  }
  const minimum = osComponents(info.MinimumOSVersion);
  const target = osComponents(deviceOS);
  for (let i = 0; i < 3; i++) {
    const difference = (minimum[i] ?? 0) - (target[i] ?? 0);
    if (difference > 0) throw new Error('Built application minimum OS exceeds the intended device OS');
    if (difference < 0) break;
  }
  return { minimumOS: info.MinimumOSVersion, deviceOS };
}

function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      version: { type: 'string' },
      build: { type: 'string' },
      'previous-build': { type: 'string' },
      'app-info': { type: 'string' },
      'device-os': { type: 'string' },
    },
  });
  const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const metadata = deviceBuildMetadata({
    packageVersion,
    version: values.version,
    build: values.build,
    previousBuild: values['previous-build'],
  });
  const appInfo = values['app-info'];
  const deviceOS = values['device-os'];
  if ((appInfo === undefined) !== (deviceOS === undefined)) {
    throw new Error('Supply --app-info and --device-os together when verifying a built app');
  }
  if (appInfo === undefined) {
    process.stdout.write(`${JSON.stringify(metadata)}\n`);
    return;
  }
  let info;
  try {
    const plist = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', resolve(appInfo)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 128 * 1024,
      timeout: 5000,
    });
    info = JSON.parse(plist);
  } catch {
    throw new Error('Cannot read built application Info.plist');
  }
  const checked = verifyDeviceInfo(info, metadata, deviceOS);
  process.stdout.write(`${JSON.stringify({ ...metadata, ...checked, verified: 'bundle-metadata-only' })}\n`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`iPad device metadata check failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
