import { isTrustedAppUrl } from "@mdc/contracts";

type Frame = { isMainFrame: boolean; requestingUrl?: string; securityOrigin?: string };
export function trustedMicrophoneFrame(frame: Frame, origin: string): boolean {
  return frame.isMainFrame && typeof frame.requestingUrl === "string" &&
    isTrustedAppUrl(frame.requestingUrl, origin) &&
    (frame.securityOrigin === undefined || frame.securityOrigin === origin);
}

export function onlyAudio(types?: readonly string[]): boolean {
  return types?.length === 1 && types[0] === "audio";
}
