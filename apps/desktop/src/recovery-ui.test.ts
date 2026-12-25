// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

declare global {
  interface Window {
    contextRecovery: {
      retry(): Promise<void>;
      getConnectionDiagnostic?(): Promise<unknown>;
    };
  }
}

function readAsset(path: string) {
  return readFileSync(resolve(import.meta.dirname, path), "utf8");
}

function renderRecovery() {
  const page = new DOMParser().parseFromString(
    readAsset("../resources/recovery.html"),
    "text/html",
  );
  expect(Array.from(page.querySelectorAll("link[rel=stylesheet]"), link => link.getAttribute("href")))
    .toEqual(["recovery-theme.css", "recovery.css"]);
  expect(page.querySelector("script")?.getAttribute("src")).toBe("recovery.js");
  document.body.replaceChildren(...Array.from(page.body.children));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  document.body.innerHTML = "";
});

it("renders the bounded diagnostic with textContent and retains retry", async () => {
  renderRecovery();
  const diagnostic = {
    stage: "workspace",
    code: "ERR_CERT_AUTHORITY_INVALID",
    message: "Certificate <strong>details</strong> are unavailable.",
    occurredAt: "2026-10-06T10:00:00.000Z",
    appVersion: "0.5.5",
  };
  const retry = vi.fn().mockResolvedValue(undefined);
  window.contextRecovery = {
    retry,
    getConnectionDiagnostic: vi.fn().mockResolvedValue(diagnostic),
  };

  // @ts-expect-error The recovery asset is intentionally a browser-only script.
  await import("../resources/recovery.js");
  await vi.waitFor(() => expect(document.getElementById("diagnostic")!.hidden).toBe(false));
  expect(document.getElementById("diagnostic-message")!.textContent).toBe(
    diagnostic.message,
  );
  expect(document.querySelector("#diagnostic-message strong")).toBeNull();
  expect(document.getElementById("diagnostic-code")!.textContent).toBe(
    "ERR_CERT_AUTHORITY_INVALID",
  );

  document.getElementById("retry")!.click();
  await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
  expect(document.getElementById("status")!.textContent).toBe("Connecting…");
});

it("keeps generic recovery usable when no diagnostic is available", async () => {
  renderRecovery();
  window.contextRecovery = {
    retry: vi.fn().mockRejectedValue(new Error("still offline")),
    getConnectionDiagnostic: vi.fn().mockRejectedValue(new Error("unavailable")),
  };

  // @ts-expect-error The recovery asset is intentionally a browser-only script.
  await import("../resources/recovery.js");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.getElementById("diagnostic")!.hidden).toBe(true);

  document.getElementById("retry")!.click();
  await vi.waitFor(() =>
    expect(document.getElementById("status")!.textContent).toBe(
      "Still unavailable. Please try again shortly.",
    ),
  );
  expect((document.getElementById("retry") as HTMLButtonElement).disabled).toBe(false);
});

it("keeps a single retry in flight and restores keyboard focus after failure", async () => {
  renderRecovery();
  const retry = vi.fn().mockRejectedValue(new Error("still offline"));
  window.contextRecovery = { retry };
  // @ts-expect-error The recovery asset is intentionally a browser-only script.
  await import("../resources/recovery.js");

  expect(document.querySelectorAll("main button")).toHaveLength(1);
  const button = document.querySelector<HTMLButtonElement>("#retry")!;
  expect(button.type).toBe("button");
  expect(button.textContent).toBe("Try again");
  const status = document.querySelector("[role=status]")!;
  button.focus();
  button.click();
  button.click();
  expect(retry).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  expect(status.textContent).toBe("Connecting…");
  button.blur();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(document.activeElement).toBe(button);
  expect(status.textContent).toMatch(/Still unavailable/);
});

it("ships the canonical Material roles offline without a second theme source", async () => {
  // Native A→B test installations build from desktop and contracts alone.
  // Generate at review time so that packaged recovery has no web dependency.
  const source = readAsset("../../web/src/material.css");
  const styles = readAsset("../resources/recovery.css");
  expect(source + styles).not.toMatch(/@import|url\(/i);
  expect(styles).not.toMatch(/#[a-f0-9]{3,8}\b|--[\w-]+\s*:/i);
  const roles = new Set(Array.from(source.matchAll(/(--[\w-]+)\s*:/g), match => match[1]));
  for (const [, role] of styles.matchAll(/var\((--[\w-]+)/g)) {
    expect(roles, role).toContain(role);
  }
  expect(readAsset("../resources/recovery.html")).toContain('data-theme="system"');
  await expect(source).toMatchFileSnapshot("../resources/recovery-theme.css");
});
