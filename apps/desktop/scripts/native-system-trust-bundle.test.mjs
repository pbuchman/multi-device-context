import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as harness from "./native-system-trust.mjs";

test("finishes phase cleanup when the main process exits before stdio closes", async () => {
  // Model the Node ChildProcess sequence without depending on the host's
  // treatment of inherited OS handles.
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stderr: new PassThrough(),
  });
  const shutdown = harness.closeElectronApplication({ child });
  child.exitCode = 0;
  child.emit("exit", 0, null);
  const finishedBeforeClose = await Promise.race([
    shutdown.then(() => true),
    new Promise(resolvePromise => setImmediate(resolvePromise, false)),
  ]);
  child.emit("close", 0, null);
  await shutdown;
  assert.equal(finishedBeforeClose, true);
  assert.equal(child.stderr.destroyed, true);
});

test("detaches the main-process inspector before requesting ordinary Electron quit", async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stderr: new PassThrough(),
  });
  const events = [];
  const app = new EventEmitter();
  app.exit = code => {
    events.push("app.exit");
    child.exitCode = code;
    child.emit("exit", code, null);
  };
  app.quit = () => {
    events.push("app.quit");
    child.exitCode = 0;
    child.emit("exit", 0, null);
  };
  const inspector = {
    async send(_method, { expression }) {
      const value = runInNewContext(expression, {
        require: () => ({ app }),
        process: {
          getBuiltinModule: () => ({ close: () => events.push("inspector.close") }),
          stderr: { write() {} },
        },
        setImmediate,
      });
      return { result: { value } };
    },
    close() {},
  };
  await harness.closeElectronApplication({ child, inspector });
  assert.deepEqual(events, ["inspector.close", "app.quit"]);
});

test("builds an importable probe around the production network module boundary", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mdc-system-trust-bundle-unit-"));
  const sourceDirectory = join(directory, "src");
  const output = join(directory, "network-probe.cjs");
  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "network.ts"), `
import { net } from "electron";
export const desktopFetch: typeof fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init);
`);
    assert.equal(typeof harness.compileElectronProbe, "function");
    await harness.compileElectronProbe(directory, output);
    const bundle = await readFile(output, "utf8");
    assert.match(bundle, /native-system-trust-fixture/u);
    assert.match(bundle, /desktopFetch/u);
    assert.match(bundle, /require\("electron"\)/u);
    assert.match(bundle, /ERR_CERT_AUTHORITY_INVALID/u);
    assert.match(bundle, /redirect: "manual"/u);
    assert.match(bundle, /runSystemTrustProbe/u);
    assert.doesNotMatch(bundle, /app\.exit|native-system-trust-result/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("selects the packaged Windows runtime produced by electron-builder", () => {
  const desktopDirectory = resolve("apps/desktop");
  assert.equal(
    harness.packagedElectronExecutable(desktopDirectory),
    join(desktopDirectory, "release", "win-unpacked", "Multi Device Context.exe"),
  );
});

test("builds a main-process inspector probe without a TLS bypass", () => {
  const bundlePath = resolve("private/network-probe.cjs");
  assert.equal(typeof harness.buildElectronProbeExpression, "function");
  const expression = harness.buildElectronProbeExpression(bundlePath, "https://localhost:43210/redirect");
  assert.match(expression, /process\.getBuiltinModule\("module"\)/u);
  assert.match(expression, /runSystemTrustProbe/u);
  assert.match(expression, /setLoginItemSettings/u);
  assert.match(expression, /packagedApplication: app\.isPackaged/u);
  assert.match(expression, new RegExp(JSON.stringify(bundlePath).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.doesNotMatch(expression, /ignore-certificate|rejectUnauthorized|certificate-error/iu);
});

test("accepts only the owned local phase-controller arguments", () => {
  const values = {
    electronPath: resolve("release/win-unpacked/Multi Device Context.exe"),
    bundlePath: resolve("private/network-probe.cjs"),
    url: "https://localhost:43210/redirect",
    userDataPath: resolve("private/user-data"),
    resultPath: resolve("private/result.json"),
  };
  const args = [
    "--native-system-trust-phase",
    "--electron", values.electronPath,
    "--bundle", values.bundlePath,
    "--url", values.url,
    "--user-data", values.userDataPath,
    "--result", values.resultPath,
  ];
  assert.equal(typeof harness.parseElectronPhaseArguments, "function");
  assert.deepEqual(harness.parseElectronPhaseArguments(args), values);
  assert.throws(() => harness.parseElectronPhaseArguments([...args, "--extra"]), /exact phase-controller arguments/u);
  assert.throws(
    () => harness.parseElectronPhaseArguments(args.map(value => value === values.url ? "https://example.com/redirect" : value)),
    /loopback HTTPS/u,
  );
});

test("binds the acceptance runtime expectation to the desktop manifest's exact Electron pin", async () => {
  const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(harness.expectedElectronVersion, metadata.devDependencies.electron);
});

test("delays the packaged trust probe and teardown until the foreground window has finished loading", async () => {
  const expression = harness.buildElectronProbeExpression(resolve("private/probe.cjs"), "https://localhost:43210/");
  for (const stalled of [false, true]) {
    let tick = 0;
    const events = [];
    const window = {
      isVisible: () => tick >= 2,
      webContents: { isLoadingMainFrame: () => stalled || tick === 2 },
    };
    const app = {
      whenReady: async () => {},
      getPath: () => "owned-profile",
      setLoginItemSettings: () => events.push("cleanup"),
      getLoginItemSettings: () => ({ openAtLogin: false }),
      isPackaged: true,
    };
    const probe = { runSystemTrustProbe: async () => { events.push("probe:" + tick); return { ok: true }; } };
    const result = runInNewContext(expression, {
      require: () => ({ app, BrowserWindow: { getAllWindows: () => tick ? [window] : [] } }),
      process: {
        versions: { electron: "fixture" },
        getBuiltinModule: () => ({ createRequire: () => () => probe }),
      },
      Date: { now: () => tick * 10_000 },
      setTimeout: callback => { tick++; callback(); },
    });
    if (stalled) {
      await assert.rejects(result, /did not finish startup/u);
      assert.deepEqual(events, ["cleanup"]);
    } else {
      assert.equal((await result).result.ok, true);
      assert.deepEqual(events, ["probe:3", "cleanup"]);
    }
  }
});
