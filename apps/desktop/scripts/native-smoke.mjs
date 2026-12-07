// Runs only on an ephemeral native CI runner. Tests the installed artifact;
// no test server, alternate trusted origin, or authentication bypass is shipped.
import { _electron as electron } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
const executablePath = process.env.MDC_NATIVE_EXECUTABLE;
assert.ok(
  executablePath,
  "MDC_NATIVE_EXECUTABLE must point to the installed artifact",
);
assert.ok(
  ["win32", "darwin"].includes(process.platform),
  "Native acceptance requires Windows or macOS",
);
const report = {
  platform: process.platform,
  architecture: process.arch,
  startedAt: new Date().toISOString(),
  checks: [],
  hostedUiRequired: process.env.MDC_REQUIRE_HOSTED_UI === "true",
};
let app;
function saveProgress() {
  mkdirSync("release", { recursive: true });
  writeFileSync("release/native-smoke.json", JSON.stringify(report, null, 2) + "\n");
}
function checkpoint(message) {
  report.checks.push(message);
  saveProgress();
  console.log(`Native smoke: ${message}`);
}
function step(message) {
  report.currentStep = message;
  saveProgress();
  console.log(`Native smoke step: ${message}`);
}
// Electron evaluate/close can wait indefinitely after an OS modal or lost IPC.
// Keep diagnostics and fail instead of consuming the full native-job timeout.
const deadline = setTimeout(() => {
  report.passed = false;
  report.failure = "Installed-app verification exceeded its 180-second deadline";
  saveProgress();
  console.error(JSON.stringify(report, null, 2));
  app?.process()?.kill("SIGKILL");
  process.exit(1);
}, 180_000);
try {
  step("Launch the installed application");
  app = await electron.launch({ executablePath, timeout: 60000 });
  const window = await app.firstWindow({ timeout: 60000 });
  await window.waitForLoadState("domcontentloaded");
  step("Inspect the installed runtime");
  const runtime = await app.evaluate(({ app, BrowserWindow, safeStorage }) => ({
    packaged: app.isPackaged,
    encryption: safeStorage.isEncryptionAvailable(),
    windows: BrowserWindow.getAllWindows().length,
    platform: process.platform,
    architecture: process.arch,
    login: app.getLoginItemSettings({
      ...(process.platform === "win32"
        ? { path: `"${process.execPath}"` }
        : {}),
      args: ["--background"],
    }),
    preferences:
      BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences(),
  }));
  const menus = await app.evaluate(({ Menu, BrowserWindow }) => {
    const menu = Menu.getApplicationMenu();
    return {
      file: menu.items.some(item => item.label === "File"),
      visible: BrowserWindow.getAllWindows()[0].isMenuBarVisible(),
      commands: ["new-chat", "delete-chat", "reload", "check-for-updates", "quit"].map(id => {
        const item = menu.getMenuItemById(id);
        return { id, accelerator: item?.accelerator, enabled: item?.enabled };
      }),
    };
  });
  assert.equal(menus.file, true);
  if (process.platform === "win32") assert.equal(menus.visible, true);
  for (const [id, accelerator] of [["new-chat", "CmdOrCtrl+N"], ["delete-chat", "CmdOrCtrl+Shift+Backspace"], ["reload", "CmdOrCtrl+R"], ["quit", "CmdOrCtrl+Q"]]) {
    assert.equal(menus.commands.find(item => item.id === id).accelerator, accelerator);
  }
  assert.equal(menus.commands.find(item => item.id === "delete-chat").enabled, false);
  assert.equal(menus.commands.find(item => item.id === "check-for-updates").enabled, true);
  checkpoint("Visible native File menu, update check, and New/Delete/Reload/Quit accelerators on installed app");
  assert.equal(runtime.packaged, true);
  assert.equal(runtime.encryption, true);
  assert.equal(runtime.windows, 1);
  assert.equal(
    runtime.architecture,
    process.platform === "darwin" ? "arm64" : "x64",
  );
  assert.equal(runtime.preferences.sandbox, true);
  assert.equal(runtime.preferences.contextIsolation, true);
  assert.equal(runtime.preferences.nodeIntegration, false);
  assert.equal(runtime.preferences.webSecurity, true);
  checkpoint(
    "Installed packaged executable, expected architecture, secure preferences and OS encryption",
  );
  if (process.platform === "darwin") {
    step("Inspect the installed menu-bar image representations");
    const trayImage = await app.evaluate(({ app, nativeImage }) => {
      const { join } = process.getBuiltinModule("path");
      const image = nativeImage.createFromPath(join(app.getAppPath(), "dist", "resources", "trayTemplate.png"));
      const retina = image.toPNG({ scaleFactor: 2 });
      return {
        empty: image.isEmpty(),
        template: image.isTemplateImage(),
        size: image.getSize(),
        scales: image.getScaleFactors(),
        retinaSize: { width: retina.readUInt32BE(16), height: retina.readUInt32BE(20) },
      };
    });
    assert.equal(trayImage.empty, false);
    assert.equal(trayImage.template, true);
    assert.deepEqual(trayImage.size, { width: 16, height: 16 });
    assert.ok(trayImage.scales.includes(1));
    assert.ok(trayImage.scales.includes(2));
    assert.deepEqual(trayImage.retinaSize, { width: 32, height: 32 });
    checkpoint("Installed macOS template menu-bar image is 16 points with a 32 px Retina representation");
  }
  assert.equal(
    runtime.login.openAtLogin,
    true,
    "OS startup registration must be enabled",
  );
  if (process.platform === "win32")
    assert.equal(
      runtime.login.executableWillLaunchAtLogin,
      true,
      "Windows StartupApproved must allow launch",
    );
  checkpoint(
    "OS reports the installed app registered and enabled for login launch",
  );
  if (report.hostedUiRequired) {
    await window.waitForURL(
      (url) => url.origin === process.env.MDC_APP_ORIGIN,
      { timeout: 60000 },
    );
    await window.waitForFunction(() => window.contextDesktop?.version === 1);
    const bridge = await window.evaluate(async () => ({
      version: window.contextDesktop.version,
      accountProfile: typeof window.contextDesktop.getAccountProfile,
      accountAvatar: typeof window.contextDesktop.getAccountAvatar,
      device: await window.contextDesktop.getDevice(),
      startup: await window.contextDesktop.getLaunchAtLogin(),
      updates: {
        get: typeof window.contextDesktop.getUpdateState,
        check: typeof window.contextDesktop.checkForUpdates,
        start: typeof window.contextDesktop.startUpdate,
        install: typeof window.contextDesktop.installUpdate,
        subscribe: typeof window.contextDesktop.onUpdateState,
        state: await window.contextDesktop.getUpdateState(),
      },
      node: typeof window.require,
    }));
    assert.equal(bridge.version, 1);
    assert.equal(bridge.accountProfile, "function");
    assert.equal(bridge.accountAvatar, "function");
    assert.deepEqual(
      [bridge.updates.get, bridge.updates.check, bridge.updates.start, bridge.updates.install, bridge.updates.subscribe],
      ["function", "function", "function", "function", "function"],
    );
    assert.equal(bridge.updates.state.platform, process.platform);
    assert.match(bridge.updates.state.currentVersion, /^\d+\.\d+\.\d+$/);
    await assert.rejects(window.evaluate(() => window.contextDesktop.getAccountProfile()), /Sign in with Google/);
    await assert.rejects(window.evaluate(() => window.contextDesktop.getAccountAvatar()), /Sign in with Google/);
    checkpoint("Native account, update state and update subscription bridge methods are present and validated");
    assert.ok(bridge.device.id);
    assert.equal(bridge.node, "undefined");
    assert.equal(bridge.startup, true);
    checkpoint(
      "Hosted interface loads with isolated native bridge and startup enabled",
    );
    await window.evaluate(async () => {
      await window.contextDesktop.setLaunchAtLogin(false);
    });
    assert.equal(
      await window.evaluate(() => window.contextDesktop.getLaunchAtLogin()),
      false,
    );
    await window.evaluate(async () => {
      await window.contextDesktop.setLaunchAtLogin(true);
    });
    assert.equal(
      await window.evaluate(() => window.contextDesktop.getLaunchAtLogin()),
      true,
    );
    checkpoint("Actual OS startup setting toggles");
    const contextId = "00000000-0000-4000-8000-000000000088";
    await app.evaluate(({ app }, id) => app.emit("open-url", { preventDefault() {} }, `multi-device-context://context/${id}`), contextId);
    assert.deepEqual(await window.evaluate(() => window.contextDesktop.takeNavigation()), { contextId });
    await app.evaluate(({ app }) => app.emit("activate"));
    assert.deepEqual(await window.evaluate(() => window.contextDesktop.takeNavigation()), {});
    checkpoint("Native context links and manual reopen emit distinct navigation intents");
    // Exercise the public bridge on the real trusted hosted login page, without
    // authenticating, replacing app origin, or introducing a shipped test hook.
    report.currentStep = "Subscribe to native workspace commands";
    await window.evaluate(() => {
      window.__nativeCommandSmoke = [];
      window.__stopNativeCommandSmoke = window.contextDesktop.onCommand(request => window.__nativeCommandSmoke.push(request));
    });
    await window.waitForFunction(() => typeof window.__stopNativeCommandSmoke === "function");
    const waitReady = async () => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("delete-chat").enabled)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error("Native workspace command subscription did not become ready");
    };
    report.currentStep = "Wait for native workspace readiness";
    await waitReady();
    const clickMenu = async id => app.evaluate(({ Menu, BrowserWindow }, command) => {
      const item = Menu.getApplicationMenu().getMenuItemById(command);
      item.click(item, BrowserWindow.getAllWindows()[0], {});
    }, id);
    report.currentStep = "Receive New chat menu command";
    await clickMenu("new-chat");
    await window.waitForFunction(() => window.__nativeCommandSmoke.some(request => request.command === "new-chat"));
    report.currentStep = "Receive Delete chat menu command";
    await clickMenu("delete-chat");
    await window.waitForFunction(() => window.__nativeCommandSmoke.some(request => request.command === "delete-chat"));
    // Quit is intercepted through before-quit even when invoked by its native role.
    report.currentStep = "Receive intercepted native Quit command";
    await app.evaluate(({ app }) => app.quit());
    await window.waitForFunction(() => window.__nativeCommandSmoke.some(request => request.command === "quit"));
    report.currentStep = "Refuse Quit and preserve the application window";
    await window.evaluate(async () => {
      const request = window.__nativeCommandSmoke.find(request => request.command === "quit");
      await window.contextDesktop.completeCommand(request.id, false);
    });
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
    report.currentStep = process.platform === "win32" ? "Receive native F5 Reload command" : "Receive Reload menu command";
    if (process.platform === "win32") {
      // CDP page.keyboard does not reliably traverse Electron's native
      // before-input-event path. Inject through webContents on the OS runner.
      await app.evaluate(({ BrowserWindow }) => {
        const target = BrowserWindow.getAllWindows()[0];
        target.show(); target.focus(); target.webContents.focus();
        target.webContents.sendInputEvent({ type: "keyDown", keyCode: "F5" });
        target.webContents.sendInputEvent({ type: "keyUp", keyCode: "F5" });
      });
    } else await clickMenu("reload");
    await window.waitForFunction(() => window.__nativeCommandSmoke.some(request => request.command === "reload"));
    report.currentStep = "Acknowledge Reload and load a fresh hosted document";
    const reloaded = window.waitForEvent("load");
    await window.evaluate(async () => {
      const request = window.__nativeCommandSmoke.find(request => request.command === "reload");
      await window.contextDesktop.completeCommand(request.id, true);
    });
    await reloaded;
    report.currentStep = "Restore native bridge and clear command subscription after Reload";
    await window.waitForFunction(() => window.contextDesktop?.version === 1);
    assert.equal(await window.evaluate(() => window.__nativeCommandSmoke), undefined);
    assert.equal(await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("delete-chat").enabled), false);
    checkpoint("Native New/Delete dispatch, refused Quit remains open, acknowledged Reload navigates and clears subscription");
    delete report.currentStep;

    await window.evaluate(() =>
      window.contextDesktop.copyText("  Native smoke fixture\n"),
    );
    const copied = await app.evaluate(async ({ clipboard }) => {
      const items = await clipboard.read();
      return (await items[0].getType("text/plain")).text();
    });
    assert.equal(copied, "  Native smoke fixture\n");
    const captured = await window.evaluate(() =>
      window.contextDesktop.readClipboard(),
    );
    assert.equal(captured.text, copied);
    await window.evaluate(() =>
      window.contextDesktop.copyFile({
        name: "native-fixture.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array([0, 1, 255, 128]),
      }),
    );
    const files = await window.evaluate(async () => {
      const snapshot = await window.contextDesktop.readClipboard();
      return snapshot.files.map((file) => ({
        ...file,
        bytes: Array.from(file.bytes),
      }));
    });
    assert.deepEqual(files, [
      {
        name: "native-fixture.bin",
        contentType: "application/octet-stream",
        bytes: [0, 1, 255, 128],
      },
    ]);
    checkpoint(
      "Real native clipboard text and copied-file round trip preserves bytes",
    );
    const png = await app.evaluate(
      async ({ clipboard, ClipboardItem, nativeImage }) => {
        const bytes = nativeImage
          .createFromBitmap(
            Buffer.from([
              0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255,
              255,
            ]),
            { width: 2, height: 2 },
          )
          .toPNG();
        await clipboard.write([
          new ClipboardItem({
            "image/png": new Blob([bytes], { type: "image/png" }),
          }),
        ]);
        return Array.from(bytes);
      },
    );
    const screenshot = await window.evaluate(async () => {
      const snapshot = await window.contextDesktop.readClipboard();
      return snapshot.files.map((file) => ({
        contentType: file.contentType,
        bytes: Array.from(file.bytes),
      }));
    });
    assert.equal(screenshot.length, 1);
    assert.equal(screenshot[0].contentType, "image/png");
    await window.evaluate(
      (bytes) =>
        window.contextDesktop.copyFile({
          name: "native-screenshot.png",
          contentType: "image/png",
          bytes: new Uint8Array(bytes),
        }),
      png,
    );
    // Chromium intentionally omits image/png from macOS format enumeration
    // when copied files are present. Inspect the actual native pasteboard there.
    const imageSize = process.platform === "darwin"
      ? JSON.parse(execFileSync("swift", ["-e", String.raw`
import AppKit
let pasteboard = NSPasteboard.general
 guard let data = pasteboard.data(forType: .png),
       let bitmap = NSBitmapImageRep(data: data) else {
   fatalError("Copied screenshot lacks a decodable native PNG representation")
 }
 print("{\"width\":\(bitmap.pixelsWide),\"height\":\(bitmap.pixelsHigh)}")
`], { encoding: "utf8", timeout: 60000 }))
      : await app.evaluate(async ({ clipboard, nativeImage }) => {
          const items = await clipboard.read();
          const image = items.find((item) => item.types.includes("image/png"));
          if (!image) return null;
          const blob = await image.getType("image/png");
          return nativeImage
            .createFromBuffer(Buffer.from(await blob.arrayBuffer()))
            .getSize();
        });
    assert.deepEqual(imageSize, { width: 2, height: 2 });
    const copiedImageFile = await window.evaluate(async () => {
      const snapshot = await window.contextDesktop.readClipboard();
      return snapshot.files.map((file) => ({ name: file.name, bytes: Array.from(file.bytes) }));
    });
    assert.deepEqual(copiedImageFile, [{ name: "native-screenshot.png", bytes: png }]);
    checkpoint(
      "Screenshot capture and Copy expose an actual native clipboard image",
    );
  } else {
    assert.ok(
      window.url().startsWith("file:") ||
        new URL(window.url()).origin === process.env.MDC_APP_ORIGIN,
    );
    checkpoint(
      "Window or packaged recovery loads; hosted/native bridge acceptance remains pending",
    );
  }
  step("Capture the installed window");
  await window.screenshot({ path: "release/native-smoke.png" });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].close(),
  );
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisible(),
    ),
    false,
  );
  checkpoint(
    "Closing the window hides it without terminating the application",
  );
  if (process.platform === "win32") {
    await app.evaluate(({ app }) =>
      app.setLoginItemSettings({
        openAtLogin: true,
        enabled: false,
        args: ["--background"],
      }),
    );
    step("Close and reopen after Windows startup disablement");
    await app.close();
    app = await electron.launch({ executablePath, timeout: 60000 });
    const reopened = await app.firstWindow({ timeout: 60000 });
    report.reopenedWindowWasBlank = reopened.url() === "about:blank";
    step("Wait for the reopened application document");
    await reopened.waitForURL(url => url.protocol === "file:" || url.origin === process.env.MDC_APP_ORIGIN, {
      timeout: 60_000,
      waitUntil: "load",
    });
    const login = await app.evaluate(({ app }) =>
      app.getLoginItemSettings({
        path: `"${process.execPath}"`,
        args: ["--background"],
      }),
    );
    assert.equal(login.openAtLogin, true);
    assert.equal(
      login.executableWillLaunchAtLogin,
      false,
      "Reopening the app must preserve Windows-disabled startup",
    );
    checkpoint(
      "Windows startup disablement remains respected after Quit and reopen",
    );
  }
  if (report.hostedUiRequired) {
    await app.close();
    const contextId = "00000000-0000-4000-8000-000000000089";
    app = await electron.launch({ executablePath, args: [`multi-device-context://context/${contextId}`], timeout: 60000 });
    const cold = await app.firstWindow({ timeout: 60000 });
    await cold.waitForURL(url => url.origin === process.env.MDC_APP_ORIGIN, { timeout: 60000 });
    await cold.waitForFunction(() => typeof window.contextDesktop?.takeNavigation === "function");
    assert.deepEqual(await cold.evaluate(() => window.contextDesktop.takeNavigation()), { contextId });
    checkpoint("Cold-start context URL survives application startup and awaits sign-in");
  }
  // Verify actual native quit after a renderer acknowledgement; login/recovery
  // without a bridge also retains an immediate native quit path.
  const lastWindow = await app.firstWindow();
  if (report.hostedUiRequired) {
    await lastWindow.evaluate(() => {
      window.contextDesktop.onCommand(request => {
        if (request.command === "quit") void window.contextDesktop.completeCommand(request.id, true).catch(() => {});
      });
    });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("delete-chat").enabled)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("delete-chat").enabled), true);
  }
  if (process.platform === "win32") {
    step("Wait for the reopened application window");
    // Playwright can report a loaded document before the native window finishes starting.
    await app.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const contents = window.webContents;
      const { promise, resolve, reject } = Promise.withResolvers();
      const ready = () => {
        if (window.isVisible() && !contents.isLoadingMainFrame()) resolve();
      };
      const timeout = setTimeout(() => reject(new Error("Reopened window did not finish starting")), 30_000);
      window.on("show", ready);
      contents.on("did-stop-loading", ready);
      try {
        ready();
        await promise;
      } finally {
        clearTimeout(timeout);
        window.off("show", ready);
        contents.off("did-stop-loading", ready);
      }
    });
  }
  const child = app.process();
  const lifecyclePrefix = "Native smoke lifecycle: ";
  report.quitLifecycle = [];
  const stderr = createInterface({ input: child.stderr });
  stderr.on("line", line => {
    if (!line.startsWith(lifecyclePrefix) && line !== "Waiting for the debugger to disconnect...") return;
    report.quitLifecycle.push(line.replace(lifecyclePrefix, ""));
    console.log(line);
    saveProgress();
  });
  step("Inspect readiness before native Quit");
  report.quitWindow = await app.evaluate(({ app, BrowserWindow }, prefix) => {
    const window = BrowserWindow.getAllWindows()[0];
    const record = message => process.stderr.write(`${prefix}${message}\n`);
    app.on("before-quit", event => record(`before-quit prevented=${event.defaultPrevented}`));
    app.on("will-quit", event => record(`will-quit prevented=${event.defaultPrevented}`));
    app.on("quit", (_event, code) => record(`quit code=${code}`));
    window.on("close", event => record(`window close prevented=${event.defaultPrevented}`));
    window.on("closed", () => record("window closed"));
    return { visible: window.isVisible(), loading: window.webContents.isLoadingMainFrame() };
  }, lifecyclePrefix);
  step("Quit the installed application");
  // Playwright's close calls native app.quit() and disconnects the inspector
  // so Electron can exit while still exercising the renderer acknowledgement.
  await app.close();
  stderr.close();
  app = undefined;
  report.quitExitCode = child.exitCode;
  assert.equal(child.exitCode, 0, "Native Quit must exit with code 0");
  checkpoint("Installed application exits through native Quit and the workspace acknowledgement path when available");
  report.passed = true;
} catch (error) {
  report.passed = false;
  if (report.currentStep && app) {
    report.receivedCommands = await app.windows()[0]?.evaluate(() => window.__nativeCommandSmoke?.map(request => request.command) ?? []).catch(() => []);
  }
  report.failure =
    error instanceof Error ? error.message : "Native smoke failed";
  process.exitCode = 1;
} finally {
  if (app) {
    for (const page of app.windows()) {
      await page.evaluate(async () => {
        const pending = window.__nativeCommandSmoke?.findLast(request => request.command === "quit" || request.command === "reload");
        if (pending) await window.contextDesktop.completeCommand(pending.id, false).catch(() => {});
        window.__stopNativeCommandSmoke?.();
      }).catch(() => {});
    }
    await app.close();
  }
  await mkdir("release", { recursive: true });
  await writeFile(
    "release/native-smoke.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report, null, 2));
  clearTimeout(deadline);
}
