import { createRequire } from 'node:module';

const androidConfig = createRequire(import.meta.url)('./capacitor.config.json');

/** Android remains the default for the existing Gradle and CI entry points. */
export function createCapacitorConfig(platform = 'android') {
  if (platform === 'android') return androidConfig;
  if (platform !== 'ios') throw new Error('Unsupported mobile platform');
  return {
    appId: 'com.multidevicecontext.ipad',
    appName: androidConfig.appName,
    webDir: '../web/dist-ipad',
    server: { hostname: 'localhost', iosScheme: 'capacitor' },
    ios: { preferredContentMode: 'desktop' },
    plugins: {
      CapacitorHttp: { enabled: false, disabled: true },
      CapacitorCookies: { enabled: false, disabled: true },
    },
  };
}

// Capacitor has one root config. Select iOS only for an explicit CLI target;
// an inherited shell environment must never redirect Android sync or packaging.
const [command, target] = process.argv.slice(2);
const platformCommands = new Set(['add', 'sync', 'copy', 'update', 'open', 'run', 'build', 'ls']);
export default createCapacitorConfig(platformCommands.has(command) && target === 'ios' ? 'ios' : 'android');
