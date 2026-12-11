import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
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
  app.isReady = () => true;
  app.setLoginItemSettings = settings => events.push("login:" + settings.openAtLogin);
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
  assert.deepEqual(events, ["inspector.close", "login:false", "app.quit"]);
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

test("samples startup over short inspector calls before running the TLS probe", async () => {
  const expression = harness.buildElectronProbeExpression(resolve("private/probe.cjs"), "https://localhost:43210/");
  let tick = 0;
  const window = {
    isVisible: () => tick >= 2,
    webContents: { isCrashed: () => false, isLoadingMainFrame: () => tick === 2, getURL: () => "https://private.example.invalid/" },
  };
  const inspector = {
    async send(method, options, timeout) {
      assert.equal(method, "Runtime.evaluate");
      if (options.expression === expression) {
        assert.equal(options.awaitPromise, true);
        assert.equal(options.expression, expression);
        assert.equal(tick, 3);
        assert.ok(timeout <= 45_000);
        return { result: { value: "probe" } };
      }
      assert.ok(timeout <= 5_000);
      const value = await runInNewContext(options.expression, {
        require: () => ({
          app: { isReady: () => true },
          BrowserWindow: { getAllWindows: () => tick ? [window] : [] },
        }),
      });
      return { result: { value } };
    },
  };
  const result = await harness.evaluateWhenReady(inspector, expression, () => tick * 100, async () => { tick++; });
  assert.equal(result.result.value, "probe");
});

test("distinguishes stalled startup from a stalled probe without exposing URLs", async () => {
  const window = {
    isVisible: () => false,
    webContents: { getURL: () => "https://private.example.invalid/", isCrashed: () => false, isLoadingMainFrame: () => false },
  };
  const inspector = {
    async send(_, options) {
      if (!options.expression) throw new Error("timed out at private URL");
      const value = await runInNewContext(options.expression, {
        require: () => ({ app: { isReady: () => true }, BrowserWindow: { getAllWindows: () => [window] } }),
      });
      return { result: { value } };
    },
  };
  let time = 0;
  await assert.rejects(harness.evaluateWhenReady(inspector, "", () => time, async () => { time += 45_000; }),
    { message: "Electron startup deadline: workspace hidden" });
  window.isVisible = () => true;
  await assert.rejects(harness.evaluateWhenReady(inspector, ""), { message: "Electron TLS probe did not return: workspace ready" });
  inspector.send = async () => { throw new Error("stalled at private URL"); };
  await assert.rejects(harness.evaluateWhenReady(inspector, ""), { message: "Electron startup sample failed: initial" });
});

test("an expired inspector command cannot close the shutdown channel or answer its next request", async () => {
  const commands = [];
  class Socket extends EventTarget {
    closed = false;
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(data) {
      assert(!this.closed, "shutdown needs the original connection");
      const { id, params } = JSON.parse(data);
      commands.push(params.expression);
      if (commands.length === 1) return;
      for (const reply of [{ id: id - 1, result: "late" }, { id, result: "scheduled" }]) {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(reply) }));
      }
    }
    close() { this.closed = true; }
  }
  const inspector = await harness.connectElectronInspector("ws://127.0.0.1", Socket);
  try {
    await assert.rejects(inspector.send("Runtime.evaluate", { expression: "startup" }, 5), /deadline/u);
    assert.equal(await inspector.send("Runtime.evaluate", { expression: "shutdown" }, 1_000), "scheduled");
    assert.deepEqual(commands, ["startup", "shutdown"]);
  } finally {
    inspector.close();
  }
});

test("only a completed, live packaged recovery document can be hidden during TLS acceptance", async () => {
  const appRoot = resolve("private app", "app.asar");
  const recovery = pathToFileURL(join(appRoot, "dist", "resources", "recovery.html")).href;
  for (const { url = recovery, loading, crashed, readyState = "complete", retry = true, expected } of [
    { expected: true }, { url: "https://example.invalid/" }, { url: recovery.replace("dist/", "") },
    { loading: true }, { crashed: true }, { readyState: "interactive" }, { retry: false },
  ]) {
    let now = 0;
    let calls = 0;
    const webContents = {
      getURL: () => url, isLoadingMainFrame: () => !!loading, isCrashed: () => !!crashed,
      async executeJavaScript(source) {
        assert.equal(url, recovery);
        assert(!loading && !crashed);
        return runInNewContext(source, { document: { readyState, getElementById: id => (id === "retry" && retry ? {} : null) } });
      },
    };
    const inspector = {
      async send(_, options) {
        if (options.expression === "TLS") { calls++; return { result: { value: "probe" } }; }
        const value = await runInNewContext(options.expression, {
          process: { getBuiltinModule: process.getBuiltinModule },
          require: () => ({
            app: { isReady: () => true, getAppPath: () => appRoot },
            BrowserWindow: { getAllWindows: () => [{ isVisible: () => false, webContents }] },
          }),
        });
        return { result: { value } };
      },
    };
    const result = harness.evaluateWhenReady(inspector, "TLS", () => now, async () => { now += 45_000; });
    if (expected) assert.equal((await result).result.value, "probe");
    else await assert.rejects(result, /Electron startup deadline/u);
    assert.equal(calls, expected ? 1 : 0);
  }
});

test("the packaged GUI launch does not suppress the workspace window required by the trust probe", async () => {
  const executable = resolve("Multi Device Context.exe");
  const profile = resolve("owned phase");
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  const app = await harness.launchPackagedElectron(executable, profile, (command, args, options) => {
    assert.equal(command, executable);
    assert.ok(args.includes(`--user-data-dir=${profile}`));
    assert.ok(!args.includes("--background"));
    assert.ok(!options.windowsHide, "a GUI readiness check must not request SW_HIDE");
    queueMicrotask(() => child.stderr.end("Debugger listening on ws://127.0.0.1:1234/test\n"));
    return child;
  });
  assert.equal(app.child, child);
});
