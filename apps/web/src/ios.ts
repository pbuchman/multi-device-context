import { Capacitor, registerPlugin } from "@capacitor/core";
import type { PlatformAdapter } from "./platform.js";

type Bootstrap = { protocolVersion: 1; authentication: "unavailable" };
export type IosBootstrapPlugin = { bootstrap(): Promise<unknown> };

export async function readIosBootstrap(plugin: IosBootstrapPlugin): Promise<Bootstrap> {
  let response: unknown;
  try { response = await plugin.bootstrap(); }
  catch { throw new Error("The iPad app bridge is unavailable."); }
  if (!response || typeof response !== "object" || Object.keys(response).length !== 2
    || !("protocolVersion" in response) || response.protocolVersion !== 1
    || !("authentication" in response) || response.authentication !== "unavailable") {
    throw new Error("The iPad app bridge is incompatible.");
  }
  return { protocolVersion: 1, authentication: "unavailable" };
}

export async function createIosPlatform(options: { isNative: boolean; platform: string; plugin: IosBootstrapPlugin } = {
  isNative: Capacitor.isNativePlatform(),
  platform: Capacitor.getPlatform(),
  plugin: registerPlugin<IosBootstrapPlugin>("MdcIosBootstrap"),
}): Promise<PlatformAdapter> {
  if (!options.isNative || options.platform !== "ios") throw new Error("Open this build in the iPad app");
  await readIosBootstrap(options.plugin);
  // No identity provider is provisioned. Do not use browser enrollment or a
  // synthetic success response even in a simulator.
  throw new Error("The iPad app is not ready to sign in.");
}
