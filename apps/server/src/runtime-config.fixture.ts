import type { RuntimeConfig } from "@mdc/contracts";

export const publicConfig: RuntimeConfig = {
  appOrigin: "https://app.example.test",
  auth0: {
    domain: "login.example.test",
    audience: "https://api.example.test",
    webClientId: "web-client",
    nativeClientId: "native-client",
    connection: "google-oauth2",
  },
  firebase: {
    apiKey: "public-api-key",
    authDomain: "demo-mdc.firebaseapp.com",
    projectId: "demo-mdc",
    storageBucket: "demo-mdc.firebasestorage.app",
  },
  limits: { maxTextBytes: 262_144, maxAttachmentBytes: 104_857_600 },
  bridgeVersion: 1,
};
