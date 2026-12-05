import { isTrustedAppUrl } from "@mdc/contracts";

type Frame = { isMainFrame: boolean; requestingUrl?: string; securityOrigin?: string };
export function trustedMicrophoneOrigin(value: string, origin: string): boolean {
  // Electron serializes some Chromium origins as URLs with a trailing slash.
  return value === origin || value === origin + "/";
}

export function trustedMicrophoneFrame(frame: Frame, origin: string): boolean {
  return frame.isMainFrame && typeof frame.requestingUrl === "string" &&
    isTrustedAppUrl(frame.requestingUrl, origin) &&
    (frame.securityOrigin === undefined || trustedMicrophoneOrigin(frame.securityOrigin, origin));
}

export function onlyAudio(types?: readonly string[]): boolean {
  return types?.length === 1 && types[0] === "audio";
}
