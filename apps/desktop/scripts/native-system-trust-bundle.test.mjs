import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as harness from "./native-system-trust.mjs";

test("finishes phase cleanup when the main process exits with stderr still inherited by a helper", async () => {
  const child = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
      stdio: ["ignore", "ignore", 2], windowsHide: true,
    }).unref();
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
    process.stdout.write("ready\\n");
  `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  try {
    await once(child.stdout, "data");
    const shutdown = harness.closeElectronApplication({ child });
    child.stdin.end();
    await shutdown;
    assert.equal(child.exitCode, 0);
    assert.equal(child.stderr.readableEnded, false, "cleanup waited for the inherited stderr pipe to end");
  } finally {
    child.kill();
    child.stderr.destroy();
  }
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
