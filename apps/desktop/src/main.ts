import { onlyAudio, trustedMicrophoneFrame, trustedMicrophoneOrigin } from "./microphone.js";
import { DesktopCommands, applicationMenu } from "./commands.js";
import { exchangeInstallationSession, accessPanelUrl } from "./installation.js";
import {
  app,
  autoUpdater as electronAutoUpdater,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  safeStorage,
  systemPreferences,
  session,
  shell,
  Tray,
} from "electron";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFile } from "node:fs/promises";
import {
  ContentSchema,
  UPDATE_CHECK_INTERVAL_MS,
  WINDOWS_UPDATE_FEED_URL,
  contextIdFromProtocol,
  IdSchema,
  RuntimeConfigSchema,
  isTrustedAppUrl,
  type DesktopSignOutResult,
  type NativeFile,
  type PendingClipboardShare,
} from "@mdc/contracts";
import { NsisUpdater } from "electron-updater";
import { AuthManager } from "./auth.js";
import { NativeStore } from "./store.js";
import { LaunchSettings, shouldStartHidden } from "./settings.js";
import { CopiedFiles } from "./copied-files.js";
import { captureClipboard, fileClipboardRepresentations } from "./clipboard.js";
import {
  safeExternalUrl,
  safeFilename,
  validateNativeFile,
  nativeFilePath,
} from "./security.js";
import { MacUpdateBackend } from "./mac-updates.js";
import { NativeUpdateManager } from "./updates.js";
import { AwaitedWindowsInstaller, WindowsUpdateBackend, type WindowsUpdater } from "./windows-updates.js";
import { installDesktopUpdate } from "./update-install.js";
import { completeCommandAction, registerRecoveryIpcHandler, registerTrustedIpcHandler } from "./desktop-ipc.js";
import { desktopFetch } from "./network.js";
import { fetchUpdateCatalog } from "./update-files.js";
import { ConnectionFailure, RecoveryDiagnostics, type ConnectionStage } from "./recovery-diagnostics.js";

declare const MDC_APP_ORIGIN: string;
const recovery = pathToFileURL(join(__dirname, "resources/recovery.html")).href;
let window: BrowserWindow | undefined,
  tray: Tray | undefined,
  store: NativeStore,
  auth: AuthManager | undefined,
  launch: LaunchSettings,
  copies: CopiedFiles,
  diagnostics: RecoveryDiagnostics,
  updates: NativeUpdateManager;
let navigationFailure: { errorDescription: string } | undefined;
let quitting = false,
  connecting: Promise<void> | undefined;
electronAutoUpdater.on("before-quit-for-update", () => { quitting = true; });
const commands = new DesktopCommands({
  send: request => { show(); window?.webContents.send("mdc:command", request); },
  newChat: openNew,
  reload: () => { void connect(); },
  quit: () => { quitting = true; app.quit(); },
  changed: () => { if (app.isReady()) refreshApplicationMenu(); },
});
function refreshApplicationMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu(
    process.platform,
    app.name,
    commands.ready,
    command => { commands.request(command); },
    checkForUpdates,
  )));
}
const callbacks: string[] = [];
let pendingNavigation: { contextId?: string } | undefined;
function navigate(contextId?: string): void {
  pendingNavigation = contextId ? { contextId } : {};
  if (window && isTrustedAppUrl(window.webContents.getURL(), MDC_APP_ORIGIN)) window.webContents.send("mdc:navigate", pendingNavigation);
}
function openNew(): void { navigate(); show(); }
function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return message.length > 0 &&
    message.length < 250 &&
    !message.includes("\n") &&
    !/token|Bearer|private_key|ENOENT|EACCES/iu.test(message)
    ? message
    : "That action could not finish. Please try again.";
}
function report(error: unknown): void {
  void dialog.showMessageBox({
    type: "error",
    title: "Multi Device Context",
    message: errorMessage(error),
  });
}
function show(): void {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
}
function onCallback(url: string): void {
  if (!url.startsWith("multi-device-context:")) return;
  const contextId = contextIdFromProtocol(url);
  if (contextId) { navigate(contextId); show(); return; }
  if (auth) {
    if (auth.handleCallback(url)) show();
  } else if (callbacks.length < 4) callbacks.push(url);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_event, argv) => {
    if (argv.some(arg => arg.startsWith("multi-device-context:"))) { for (const arg of argv) onCallback(arg); show(); }
    else openNew();
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    onCallback(url);
  });
  for (const arg of process.argv) onCallback(arg);
  app.on("before-quit", event => {
    if (!quitting && commands.ready) { event.preventDefault(); commands.request("quit"); }
    else quitting = true;
  });
  app.on("window-all-closed", () => {});
  app.on("activate", openNew);
  void app
    .whenReady()
    .then(start)
    .catch((error) => {
      dialog.showErrorBox("Multi Device Context", errorMessage(error));
      app.quit();
    });
}
async function start(): Promise<void> {
  app.setAppUserModelId("com.multidevicecontext.desktop");
  if (!app.isPackaged)
    throw new Error(
      "Build and install a packaged app to use the native client.",
    );
  if (!app.setAsDefaultProtocolClient("multi-device-context"))
    throw new Error(
      "Could not register the sign-in callback. Reinstall the application.",
    );
  const directory = join(app.getPath("userData"), "private");
  diagnostics = new RecoveryDiagnostics(join(directory, "connection-diagnostic.json"), app.getVersion());
  store = await NativeStore.open(directory, MDC_APP_ORIGIN, hostname(), {
    available: () =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== "linux" ||
        safeStorage.getSelectedStorageBackend() !== "basic_text"),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (bytes) => safeStorage.decryptString(bytes),
  });
  copies = await CopiedFiles.open(join(directory, "clipboard-files"));
  await pruneCopiedFiles();
  launch = new LaunchSettings(app, store);
  await launch.initialize();
  if (process.platform !== "darwin" && process.platform !== "win32")
    throw new Error("This desktop package does not support native updates on this platform.");
  const backend = process.platform === "darwin"
    ? new MacUpdateBackend(join(directory, "updates"), shell, desktopFetch)
    : new WindowsUpdateBackend(
      new NsisUpdater({
        provider: "generic",
        url: WINDOWS_UPDATE_FEED_URL,
      }) as unknown as WindowsUpdater,
      new AwaitedWindowsInstaller({
        resourcesPath: process.resourcesPath,
        beforeQuitForUpdate: () => { electronAutoUpdater.emit("before-quit-for-update"); },
        quit: () => { app.quit(); },
      }),
    );
  updates = new NativeUpdateManager({
    platform: process.platform,
    arch: process.arch,
    currentVersion: app.getVersion(),
    readCatalog: () => fetchUpdateCatalog(desktopFetch),
    systemVersion: (process as NodeJS.Process & { getSystemVersion(): string }).getSystemVersion(),
    backend,
  });
  updates.onUpdateState(state => {
    if (window && !window.isDestroyed() && isTrustedAppUrl(window.webContents.getURL(), MDC_APP_ORIGIN))
      window.webContents.send("mdc:updateState", state);
  });
  let microphoneAllowed = false;
  let microphoneRequestPending = false;
  session.defaultSession.setPermissionRequestHandler((contents, permission, respond, details) => {
    const owner = window;
    const current = () => !!owner && owner === window && !owner.isDestroyed() &&
      owner.isFocused() && contents === owner.webContents && isTrustedAppUrl(contents.getURL(), MDC_APP_ORIGIN);
    if (!current() || !owner || permission !== "media" || !("mediaTypes" in details) ||
        !onlyAudio(details.mediaTypes) || !trustedMicrophoneFrame(details, MDC_APP_ORIGIN)) return respond(false);
    if (microphoneAllowed) return respond(true);
    if (microphoneRequestPending) return respond(false);
    microphoneRequestPending = true;
    const consent = async () => {
      if (process.platform === "darwin") {
        const status = systemPreferences.getMediaAccessStatus("microphone");
        if (status === "denied" || status === "restricted") return false;
        if (status === "not-determined") return systemPreferences.askForMediaAccess("microphone");
      }
      const result = await dialog.showMessageBox(owner, {
        type: "question", buttons: ["Allow microphone", "Cancel"], defaultId: 1, cancelId: 1,
        message: "Allow Multi Device Context to record voice notes with your microphone?",
      });
      return result.response === 0;
    };
    void consent().then(allowed => {
      microphoneAllowed = allowed && current();
      respond(microphoneAllowed);
    }, () => respond(false)).finally(() => { microphoneRequestPending = false; });
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    microphoneAllowed && permission === "media" && details.mediaType === "audio" &&
    trustedMicrophoneOrigin(requestingOrigin, MDC_APP_ORIGIN) && !!window && !window.isDestroyed() &&
    contents === window.webContents && trustedMicrophoneFrame(details, MDC_APP_ORIGIN));
  session.defaultSession.on("will-download", (event) => event.preventDefault());
  window = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 360,
    minHeight: 520,
    show: false,
    backgroundColor: "#f7f7f5",
    title: "Multi Device Context",
    icon: join(__dirname, "resources/app.png"),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
    },
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (process.platform === "win32" && input.type === "keyDown" && input.key === "F5" && !input.control && !input.alt && !input.meta && !input.shift) {
      event.preventDefault(); commands.request("reload");
    }
  });
  window.setMenuBarVisibility(true);
  window.setAutoHideMenuBar(false);
  window.webContents.on("did-start-navigation", details => {
    if (details.isMainFrame && !details.isSameDocument) commands.reset();
  });
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window?.hide();
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      void shell.openExternal(safeExternalUrl(url)).catch(() => {});
    } catch {}
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedAppUrl(url, MDC_APP_ORIGIN)) {
      event.preventDefault();
      try {
        void shell.openExternal(safeExternalUrl(url)).catch(() => {});
      } catch {}
    }
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isTrustedAppUrl(url, MDC_APP_ORIGIN)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) =>
    event.preventDefault(),
  );
  window.webContents.on("did-finish-load", () => {
    if (isTrustedAppUrl(window!.webContents.getURL(), MDC_APP_ORIGIN))
      window!.webContents.send("mdc:shareClipboard");
  });
  window.webContents.on(
    "did-fail-load",
    (_event, code, description, url, isMainFrame) => {
      if (
        isMainFrame &&
        code !== -3 &&
        isTrustedAppUrl(url, MDC_APP_ORIGIN)
      ) {
        navigationFailure = { errorDescription: description };
        if (!connecting) void showRecovery("workspace", navigationFailure);
      }
    },
  );
  window.webContents.on("render-process-gone", () => {
    commands.reset();
    void showRecovery("renderer", { code: "RENDERER_EXITED" });
  });
  wireBridge();
  createTray();
  refreshApplicationMenu();
  await connect();
  void updates.checkForUpdates();
  const updateTimer = setInterval(() => { void updates.checkForUpdates(); }, UPDATE_CHECK_INTERVAL_MS);
  updateTimer.unref();
  if (
    !shouldStartHidden(
      process.platform,
      process.argv,
      app.getLoginItemSettings().wasOpenedAtLogin,
    )
  )
    show();
}
function checkForUpdates(): void {
  show();
  if (updates) void updates.checkForUpdates();
}
async function showRecovery(stage: ConnectionStage, error: unknown): Promise<void> {
  await diagnostics.record(stage, error);
  if (window && !window.isDestroyed()) await window.loadURL(recovery);
}
function connect(): Promise<void> {
  if (connecting) return connecting;
  connecting = (async () => {
    let stage: ConnectionStage = "configuration";
    navigationFailure = undefined;
    try {
      const response = await desktopFetch(`${MDC_APP_ORIGIN}/api/config`, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new ConnectionFailure("HTTP_ERROR", response.status);
      let payload: unknown;
      try { payload = await response.json(); }
      catch (error) {
        if (error instanceof SyntaxError) throw new ConnectionFailure("CONFIGURATION_INVALID");
        throw error;
      }
      const parsed = RuntimeConfigSchema.safeParse(payload);
      if (!parsed.success) throw new ConnectionFailure("CONFIGURATION_INVALID");
      const config = parsed.data;
      if (new URL(config.appOrigin).origin !== MDC_APP_ORIGIN)
        throw new ConnectionFailure("ORIGIN_MISMATCH");
      if (!auth)
        auth = new AuthManager(config.auth0, {
          readSession: () => store.readSession(),
          writeSession: (value) => store.writeSession(value),
          clearSession: () => store.clearSession(),
          openBrowser: (url) => shell.openExternal(url),
          fetch: desktopFetch,
        });
      for (const callback of callbacks.splice(0)) auth.handleCallback(callback);
      stage = "workspace";
      await window!.loadURL(MDC_APP_ORIGIN);
      if (!isTrustedAppUrl(window!.webContents.getURL(), MDC_APP_ORIGIN))
        throw new ConnectionFailure("ORIGIN_MISMATCH");
      diagnostics.clear();
    } catch (error) {
      await showRecovery(stage, stage === "workspace" ? navigationFailure ?? error : error);
    }
  })().finally(() => {
    connecting = undefined;
  });
  return connecting;
}
async function readClipboard() {
  return captureClipboard(await clipboard.read(), process.platform);
}
const clipboardCaptures = new Set<Promise<PendingClipboardShare>>();
let signOutInProgress = false;
async function shareClipboard(): Promise<void> {
  if (signOutInProgress) return;
  const generation = store.accountGeneration();
  const capture = readClipboard().then(snapshot => store.enqueue(snapshot, generation));
  clipboardCaptures.add(capture);
  try {
    await capture;
    show();
    if (isTrustedAppUrl(window!.webContents.getURL(), MDC_APP_ORIGIN))
      window!.webContents.send("mdc:shareClipboard");
    else await connect();
  } catch (error) {
    report(error);
  } finally {
    clipboardCaptures.delete(capture);
  }
}
function createTray(): void {
  const icon = nativeImage.createFromPath(
    join(
      __dirname,
      "resources",
      process.platform === "darwin" ? "trayTemplate.png" : "tray.png",
    ),
  );
  if (process.platform === "darwin") icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("Multi Device Context");
  tray.on("click", openNew);
  refreshTray();
}
function refreshTray(): void {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open contexts", click: openNew },
      {
        label: "Share clipboard",
        enabled: !signOutInProgress,
        click: () => {
          void shareClipboard();
        },
      },
      { type: "separator" },
      {
        label: "Launch at login",
        type: "checkbox",
        checked: launch.enabled(),
        click: (item) => {
          void launch.set(item.checked).then(refreshTray).catch(report);
        },
      },
      { label: "Check for updates…", click: checkForUpdates },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ]),
  );
}
async function pruneCopiedFiles(): Promise<void> {
  // If the OS clipboard cannot be read, keep exports rather than invalidating a pending paste.
  try {
    const current = new Set<string>();
    for (const item of await clipboard.read()) {
      if (!item.types.includes("text/uri-list")) continue;
      const value = await item.getType("text/uri-list");
      for (const uri of (await value.text()).split(/\r?\n/u)) {
        try {
          current.add(nativeFilePath(uri, process.platform));
        } catch {}
      }
    }
    await copies.prune(current);
  } catch {
    /* A later explicit copy/startup retries bounded app-only pruning. */
  }
}
let transferGeneration = 0;
let installationExchange: Promise<unknown> | undefined;
async function copyFile(file: NativeFile): Promise<void> {
  const generation = transferGeneration;
  await pruneCopiedFiles();
  const path = await copies.write(file);
  if (generation !== transferGeneration) { await copies.clear(); throw new Error("Access changed."); }
  await clipboard.write([
    new ClipboardItem(fileClipboardRepresentations(file, path, process.platform)),
  ]);
}
function wireBridge(): void {
  const handle = (
    method: string,
    count: number,
    action: (...args: unknown[]) => unknown,
  ) =>
    registerTrustedIpcHandler(ipcMain, {
      method,
      count,
      action,
      getWindow: () => window,
      origin: MDC_APP_ORIGIN,
      errorMessage,
    });
  handle("commandSubscription", 2, (id, ready) => {
    const registration = IdSchema.parse(id);
    if (typeof ready !== "boolean") throw new Error("Invalid application command subscription.");
    if (ready) commands.subscribe(registration); else commands.unsubscribe(registration);
  });
  handle("completeCommand", 3, completeCommandAction(commands));
  handle("exchangeInstallationSession", 1, async (token) => {
    if (typeof token !== "string") throw new Error("Invalid sign-in token.");
    if (installationExchange) throw new Error("Session exchange already running.");
    installationExchange = exchangeInstallationSession(store, MDC_APP_ORIGIN, token, desktopFetch);
    try { return await installationExchange; } finally { installationExchange = undefined; }
  });
  handle("openAccessPanel", 1, id => shell.openExternal(accessPanelUrl(MDC_APP_ORIGIN, IdSchema.parse(id))));
  handle("invalidateTransfers", 0, async () => { transferGeneration++; await copies.clear(); });
  handle("takeNavigation", 0, () => { const value = pendingNavigation; pendingNavigation = undefined; return value; });
  handle("getDevice", 0, () => store.device());
  handle("getAccountProfile", 0, () => {
    if (!auth) throw new Error("Sign-in is unavailable. Reconnect and retry.");
    return auth.getAccountProfile();
  });
  handle("getAccountAvatar", 0, () => {
    if (!auth) throw new Error("Sign-in is unavailable. Reconnect and retry.");
    return auth.getAccountAvatar();
  });
  handle("getAccessToken", 1, (interactive) => {
    if (typeof interactive !== "boolean")
      throw new Error("Invalid sign-in request.");
    if (!auth) throw new Error("Sign-in is unavailable. Reconnect and retry.");
    return auth.getAccessToken(interactive);
  });
  handle("signOut", 1, async (reviewed): Promise<DesktopSignOutResult> => {
    if (!Array.isArray(reviewed) || reviewed.length > 256) throw new Error("Invalid sign-out review.");
    const reviewedIds = reviewed.map(id => IdSchema.parse(id));
    if (signOutInProgress) throw new Error("Sign-out is already in progress.");
    signOutInProgress = true;
    try {
      refreshTray();
      // Finish captures admitted before confirmation and keep the inbox closed through revocation.
      await Promise.allSettled(clipboardCaptures);
      if (store.hasUnreviewedShares(reviewedIds)) return { status: "changed" };
      store.invalidateInstallationSessions();
      transferGeneration++;
      await auth?.signOut();
      await store.clearAccount(reviewedIds);
      transferGeneration++;
      await copies.clear();
      return { status: "complete" };
    } finally {
      signOutInProgress = false;
      refreshTray();
    }
  });
  handle("readClipboard", 0, readClipboard);
  handle("getPendingClipboardShares", 0, () => store.pendingShares());
  handle("acknowledgeClipboardShare", 1, (id) =>
    store.acknowledge(IdSchema.parse(id)),
  );
  handle("copyText", 1, async (text) => {
    const content = ContentSchema.parse({ kind: "text", text });
    if (content.kind === "attachment") throw new Error();
    await clipboard.write([new ClipboardItem({ "text/plain": content.text })]);
  });
  handle("copyFile", 1, (value) => copyFile(validateNativeFile(value)));
  handle("saveFile", 1, async (value) => {
    const file = validateNativeFile(value);
    const generation = transferGeneration;
    const result = await dialog.showSaveDialog(window!, {
      defaultPath: safeFilename(file.name),
      title: "Save shared file",
    });
    if (result.canceled || !result.filePath || generation !== transferGeneration) return false;
    await writeFile(result.filePath, file.bytes);
    return true;
  });
  handle("getLaunchAtLogin", 0, () => launch.enabled());
  handle("setLaunchAtLogin", 1, async (enabled) => {
    if (typeof enabled !== "boolean")
      throw new Error("Invalid startup setting.");
    await launch.set(enabled);
    refreshTray();
  });
  handle("getUpdateState", 0, () => updates.getUpdateState());
  handle("checkForUpdates", 0, () => updates.checkForUpdates());
  handle("startUpdate", 0, () => updates.startUpdate());
  handle("installUpdate", 0, () => installDesktopUpdate(process.platform as "darwin" | "win32", commands, updates));
  const recoveryHandlers = {
    getConnectionDiagnostic: () => diagnostics.current(),
    retry: async () => {
      await connect();
      const failure = diagnostics.current();
      if (failure) throw new Error(failure.message);
    },
  };
  for (const [method, action] of Object.entries(recoveryHandlers))
    registerRecoveryIpcHandler(ipcMain, { method, getWindow: () => window, recoveryUrl: recovery, action, errorMessage });
}
