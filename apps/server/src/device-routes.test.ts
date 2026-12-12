import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer, type Backend } from "./server.js";
import { DependencyUnavailable } from "./io-watchdog.js";
import type { DeviceAccessPort } from "./device-access.js";
import type { RuntimeConfig } from "@mdc/contracts";
import { Readable } from "node:stream";
const id = "00000000-0000-4000-8000-000000000010";
const config: RuntimeConfig = { appOrigin: "https://app.example.test", auth0: { domain: "login.example.test", audience: "api", webClientId: "web", nativeClientId: "native", connection: "google-oauth2" }, firebase: { apiKey: "public", authDomain: "demo.firebaseapp.com", projectId: "demo", storageBucket: "demo" }, limits: { maxTextBytes: 262144, maxAttachmentBytes: 104857600 }, bridgeVersion: 1 };
const servers: ReturnType<typeof buildServer>[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.close())); });
function fixture() {
  const device = { id, name: "Phone", platform: "android" as const, mode: "own" as "own" | "all", version: 1, createdAt: 1, updatedAt: 1 };
  const devices: DeviceAccessPort = {
    rename: vi.fn(async (_identity, input) => ({ ...device, name: input.name, updatedAt: 2 })),
    enroll: vi.fn(async (_uid, input) => ({ device: { ...device, ...input }, credential: "a".repeat(43) })),
    exchange: vi.fn(async (_uid, deviceId, credential) => { if (deviceId !== id || credential !== "a".repeat(43)) throw new Error(); return device; }),
    authenticate: vi.fn(async token => { if (token !== "firebase") throw new Error(); return { uid: "owner", device }; }),
  };
  const backend: Backend = { createCustomToken: vi.fn(async () => "custom"), completeUpload: vi.fn(async () => {}), deleteContext: vi.fn(async () => {}), deleteItem: vi.fn(async () => {}), checkReady: async () => {}, close: async () => {} };
  const settings = { get: vi.fn(async () => ({ aiTitlesEnabled: false })), set: vi.fn(async (_uid: string, value: { aiTitlesEnabled: boolean }) => value) };
  const attachments = { download: vi.fn(async () => ({ stream: Readable.from([Buffer.from([0, 255, 1])]), size: 3, name: "note.bin", contentType: "application/octet-stream" })), upload: vi.fn(async (_uid: string, _cid: string, _iid: string, stream: Readable) => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 255, 1])); }) };
  const app = buildServer({ publicConfig: config, devices, backend, settings, attachments, verifier: async token => { if (token !== "google") throw new Error(); return { uid: "owner", subject: "google-oauth2|owner" }; } });
  servers.push(app); return { app, devices, backend, settings, device, attachments };
}
const google = { authorization: "Bearer google" };
describe("device session boundaries", () => {
  it("allows only Firebase-bound devices to rename themselves with strict metadata", async () => {
    const { app, devices } = fixture();
    const headers = { authorization: "Bearer firebase" };
    for (const authorization of [undefined, "Bearer google", "Bearer wrong"]) {
      expect((await app.inject({ method: "PATCH", url: "/api/device", headers: authorization ? { authorization } : {}, payload: { name: "Radio" } })).statusCode).toBe(401);
    }
    for (const payload of [{ name: " " }, { name: "x".repeat(81) }, { name: "Radio", id }, { name: "Radio", mode: "all" }, { name: "Radio", version: 4 }, { name: 12 }, {}]) {
      expect((await app.inject({ method: "PATCH", url: "/api/device", headers, payload })).statusCode).toBe(400);
    }
    expect(devices.rename).not.toHaveBeenCalled();
    const response = await app.inject({ method: "PATCH", url: "/api/device", headers, payload: { name: "  Radio  " } });
    expect(response.statusCode).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({ id, name: "Radio", mode: "own", version: 1 });
    expect(devices.rename).toHaveBeenCalledWith({ uid: "owner", deviceId: id }, { name: "Radio" });
  });
  it("will not mint a user-only token; new installs cannot request full access or another ID", async () => {
    const { app, backend, devices } = fixture();
    expect((await app.inject({ method: "POST", url: "/api/session", headers: google })).statusCode).toBe(428);
    expect(backend.createCustomToken).not.toHaveBeenCalled();
    for (const extra of [{ mode: "all" }, { id }]) expect((await app.inject({ method: "POST", url: "/api/devices/enroll", headers: google, payload: { name: "Radio", platform: "android", ...extra } })).statusCode).toBe(400);
    expect(devices.enroll).not.toHaveBeenCalled();
    const enrolled = await app.inject({ method: "POST", url: "/api/devices/enroll", headers: google, payload: { name: "Radio", platform: "android" } });
    expect(enrolled.statusCode).toBe(201); expect(enrolled.json().device.mode).toBe("own");
    const session = await app.inject({ method: "POST", url: "/api/session", headers: google, payload: { deviceId: id, credential: enrolled.json().credential } });
    expect(session.statusCode).toBe(200); expect(backend.createCustomToken).toHaveBeenCalledWith("owner", id);
    expect((await app.inject({ method: "POST", url: "/api/session", headers: google, payload: { deviceId: id, credential: "b".repeat(43) } })).statusCode).toBe(403);
  });
  it("keeps browser credential HttpOnly, requires Auth0 in addition to cookie, and never accepts it from a native origin", async () => {
    const { app } = fixture();
    const enrolled = await app.inject({ method: "POST", url: "/api/devices/enroll", headers: { ...google, origin: config.appOrigin }, payload: { name: "Browser", platform: "browser" } });
    expect(enrolled.statusCode).toBe(201); expect(enrolled.json()).not.toHaveProperty("credential");
    const cookie = String(enrolled.headers["set-cookie"]); expect(cookie).toContain("HttpOnly"); expect(cookie).toContain("Secure"); expect(cookie).toContain("SameSite=Strict");
    const cookies = cookie.split(";", 1)[0]!;
    expect((await app.inject({ method: "POST", url: "/api/session", headers: { cookie: cookies } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/session", headers: { ...google, cookie: cookies, origin: config.appOrigin } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/session", headers: { ...google, cookie: cookies, origin: "https://localhost" } })).statusCode).toBe(428);
  });
  it("uses only installation-bound Firebase tokens for app data and blocks account setting mutation in own mode", async () => {
    const { app, device, settings } = fixture();
    expect((await app.inject({ url: "/api/device", headers: google })).statusCode).toBe(401);
    const headers = { authorization: "Bearer firebase" };
    expect((await app.inject({ url: "/api/device", headers })).json()).toMatchObject({ id, mode: "own" });
    expect((await app.inject({ url: "/api/settings", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: "/api/settings", headers, payload: { aiTitlesEnabled: true } })).statusCode).toBe(403);
    expect(settings.set).not.toHaveBeenCalled(); device.mode = "all";
    expect((await app.inject({ method: "PATCH", url: "/api/settings", headers, payload: { aiTitlesEnabled: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/agent-keys", headers: google, payload: { name: "bypass" } })).statusCode).toBe(404);
  });
  it("streams application attachments through bound sessions with no Auth0-only fallback", async () => {
    const { app, attachments } = fixture(); const url = `/api/contexts/${id}/items/${id}/content`;
    expect((await app.inject({ url, headers: google })).statusCode).toBe(401);
    const headers = { authorization: "Bearer firebase" };
    const response = await app.inject({ url, headers }); expect(response.statusCode).toBe(200); expect(response.rawPayload).toEqual(Buffer.from([0, 255, 1]));
    expect(attachments.download).toHaveBeenCalledWith("owner", id, id, { uid: "owner", deviceId: id });
    expect((await app.inject({ url, method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, payload: Buffer.from([0, 255, 1]) })).statusCode).toBe(204);
    expect(attachments.upload).toHaveBeenCalledTimes(1);
    expect((await app.inject({ url, method: "PUT", headers: { ...headers, "content-type": "text/plain" }, payload: "file" })).statusCode).toBe(415);
  });
});

it("isolates iPad OAuth bearer, exact enrollment and proof exchange from all legacy flows", async () => {
  const { backend, devices, device } = fixture();
  const iosDevice = {...device, platform:"ios" as const};
  const enrollIos = vi.fn(async () => ({device:iosDevice, credential:"a".repeat(43)}));
  const options = {publicConfig:config, backend, devices:{...devices,enrollIos},
    verifier:async(token:string)=>{if(token!=="google")throw Error();return {uid:"owner",subject:"google-oauth2|owner"};},
    iosAuth:{publicConfig:{auth0:{domain:config.auth0.domain,audience:"api",clientId:"ios",connection:"google-oauth2" as const},redirectUri:"com.example.ipad://callback/native"},allowedOwners:new Set(["owner"])},
    iosVerifier:async(token:string)=>{if(token!=="ipad"&&token!=="foreign")throw Error();return {uid:token==="ipad"?"owner":"foreign",subject:"google-oauth2|synthetic",azp:"ios"};}
  };
  vi.mocked(devices.exchange).mockResolvedValue(iosDevice);
  vi.mocked(devices.authenticate).mockResolvedValue({uid:"owner",device:iosDevice});
  const app=buildServer(options); servers.push(app);
  const {iosAuth:_disabledAuth,...disabledOptions}=options;
  const disabled=buildServer(disabledOptions); servers.push(disabled);
  const ipad={authorization:"Bearer ipad"}, foreign={authorization:"Bearer foreign"};
  const op=Buffer.alloc(32,7).toString("base64url");
  const input={name:"iPad",platform:"ios",operationId:op};
  const enroll=(headers:Record<string,string>,payload:object=input)=>app.inject({method:"POST",url:"/api/devices/enroll",headers,payload});
  expect((await app.inject("/api/config")).json()).toEqual(config);
  expect((await app.inject("/api/config/ios")).json()).toEqual(options.iosAuth.publicConfig);
  expect((await disabled.inject("/api/config/ios")).statusCode).toBe(404);
  expect((await app.inject("/api/ios/workspace-version")).statusCode).toBe(404);
  const disabledWorkspace = buildServer({ ...disabledOptions,
    devices: { ...disabledOptions.devices, exchangeIosWorkspace: async () => ({ device: iosDevice }) } });
  servers.push(disabledWorkspace);
  expect((await disabledWorkspace.inject("/api/ios/workspace-version")).statusCode).toBe(404);
  expect((await enroll(google)).statusCode).toBe(403);
  expect((await enroll(foreign)).statusCode).toBe(403);
  expect((await enroll({...ipad,cookie:"forged=1"})).statusCode).toBe(403);
  expect((await enroll({...ipad,origin:config.appOrigin})).statusCode).toBe(403);
  expect((await enroll(ipad,{...input,operationId:"a".repeat(43)})).statusCode).toBe(400);
  expect((await enroll(ipad,{name:"Radio",platform:"android"})).statusCode).toBe(403);
  expect((await app.inject({url:"/api/profile",headers:ipad})).statusCode).toBe(401);
  expect((await enroll(ipad)).statusCode).toBe(201);
  expect(enrollIos).toHaveBeenCalledOnce();
  const session=(headers:Record<string,string>,payload?:object)=>app.inject({method:"POST",url:"/api/session",headers,...(payload?{payload}:{})});
  const proof={deviceId:id,credential:"a".repeat(43)};
  expect((await session(ipad)).statusCode).toBe(428);
  expect((await session({...ipad,origin:config.appOrigin,cookie:"synthetic=1"},proof)).statusCode).toBe(403);
  expect((await session(google,proof)).statusCode).toBe(403);
  expect((await session(ipad,proof)).json()).toMatchObject({uid:"owner",customToken:"custom",device:{id,platform:"ios",mode:"own"}});
  vi.mocked(devices.exchange).mockRejectedValueOnce(new DependencyUnavailable());
  expect((await session(ipad,proof)).statusCode).toBe(503);
  vi.mocked(devices.exchange).mockRejectedValueOnce(new DependencyUnavailable());
  expect((await session(google,proof)).statusCode).toBe(403);
  vi.mocked(devices.exchange).mockRejectedValueOnce(new Error("Revoked proof"));
  expect((await session(ipad,proof)).statusCode).toBe(403);
  enrollIos.mockRejectedValueOnce(new DependencyUnavailable());
  expect((await enroll(ipad)).statusCode).toBe(503);
  expect((await app.inject({url:"/api/device",headers:{authorization:"Bearer firebase"}})).json()).toEqual(iosDevice);
  expect((await disabled.inject({url:"/api/device",headers:{authorization:"Bearer firebase"}})).statusCode).toBe(401);
});

it.each(["own", "all"] as const)("keeps every iPad Firebase mutation read-only in %s scope", async mode => {
  const { backend, devices, device, attachments, settings } = fixture();
  vi.mocked(devices.authenticate).mockResolvedValue({ uid: "owner", device: { ...device, platform: "ios", mode } });
  const voice = { put: vi.fn(async () => true), retry: vi.fn(async () => {}), getDictionary: vi.fn(async () => ({ revision: 0, entries: [] })),
    putDictionary: vi.fn<import("./voice-routes.js").VoicePort["putDictionary"]>(async (_identity, dictionary) => dictionary) };
  const getOrigins = vi.fn(async () => ({ records: [] }));
  const app = buildServer({ publicConfig: config, backend, devices, attachments, settings, voice,
    verifier: async () => { throw Error(); }, contextOrigins: { get: getOrigins },
    iosAuth: { publicConfig: { auth0: { domain: config.auth0.domain, audience: "api", clientId: "ios", connection: "google-oauth2" },
      redirectUri: "com.example.ipad://callback/native" }, allowedOwners: new Set(["owner"]) }, iosVerifier: async () => ({ uid: "owner", subject: "google-oauth2|synthetic", azp: "ios" }) });
  servers.push(app);
  const headers = { authorization: "Bearer firebase" };
  const path = `/api/contexts/${id}/items/${id}`;
  const voicePath = `/api/contexts/${id}/voice-notes/${id}`;
  const cases = [
    { method: "PATCH", url: "/api/device", payload: { name: "New" } },
    { method: "PATCH", url: "/api/settings", payload: { aiTitlesEnabled: true } },
    { method: "POST", url: path + "/complete" },
    { method: "DELETE", url: `/api/contexts/${id}` },
    { method: "DELETE", url: path },
    { method: "PUT", url: path + "/content", headers: { "content-type": "application/octet-stream" }, payload: Buffer.from([0, 255, 1]) },
    { method: "PUT", url: voicePath + "?new=1", headers: { "content-type": "audio/mp4" }, payload: Buffer.from([0, 1]) },
    { method: "POST", url: voicePath + "/retry", payload: {} },
    { method: "PUT", url: "/api/voice/dictionary", payload: { revision: 0, entries: [] } },
  ] as const;
  const outcomes = [];
  for (const { headers: extraHeaders, ...request } of cases.map(entry => ({ headers: undefined, ...entry }))) {
    outcomes.push((await app.inject({ ...request, headers: { ...headers, ...extraHeaders } })).statusCode);
  }
  expect(outcomes).toEqual(cases.map(() => 403));
  for (const method of [devices.rename, backend.completeUpload, backend.deleteContext, backend.deleteItem,
    attachments.upload, settings.set, voice.put, voice.retry, voice.putDictionary]) expect(method).not.toHaveBeenCalled();
  expect((await app.inject({ url: "/api/device", headers })).statusCode).toBe(200);
  expect((await app.inject({ url: path + "/content", headers })).statusCode).toBe(200);
  expect((await app.inject({ method: "POST", url: "/api/context-origins", headers, payload: { contextIds: [id] } })).statusCode).toBe(403);
  expect(getOrigins).not.toHaveBeenCalled();
  if (mode === "all") expect((await app.inject({ url: "/api/voice/dictionary", headers })).statusCode).toBe(200);
});

it("exposes first-write admission only to the independently enabled iPad test cohort", async () => {
  const { backend, devices, device } = fixture();
  const validID = "abcdef00-0000-4000-8000-000000000010";
  const admissionID = "00000000-0000-4000-8000-000000000020";
  const credential = Buffer.alloc(32,18).toString("base64url");
  const normalEnroll = { device:{...device,id:validID,platform:"ios" as const},credential };
  const enrollIos = vi.fn(async (_uid: string, _input: object, _negotiated?: true):
    Promise<typeof normalEnroll & { freshWriteAdmission?: true }> => normalEnroll);
  const admitIosWrite = vi.fn(async () => ({ protocolVersion: 1 as const, admissionId: admissionID }));
  const statusIosWrite = vi.fn(async () => ({ protocolVersion: 1 as const, grantVersion: 1 as const }));
  const iosAuth = {publicConfig:{auth0:{domain:config.auth0.domain,audience:"api",
    clientId:"ios",connection:"google-oauth2" as const},redirectUri:"com.example.ipad://callback/native"},
    allowedOwners:new Set(["owner","another"])};
  const options = {publicConfig:config, backend, devices:{...devices,enrollIos,admitIosWrite,statusIosWrite}, iosAuth,
    verifier:async(token:string)=>{if(token!=="google")throw Error();return {uid:"owner",subject:"google-oauth2|synthetic",azp:"native"};},
    iosVerifier:async(token:string)=>{
      if(!["ipad","non-cohort","native-azp"].includes(token))throw Error();
      return {uid:token==="non-cohort"?"another":"owner",subject:"google-oauth2|synthetic",azp:token==="native-azp"?"native":"ios"};
    }
  };
  const enabled=buildServer({...options,iosWriteAdmissionTestOwners:new Set(["owner"])});
  const disabled=buildServer(options);
  const {iosAuth:_noIosAuth,...optionsWithoutIosAuth}=options;
  const flagOnly=buildServer({...optionsWithoutIosAuth,iosWriteAdmissionTestOwners:new Set(["owner"])});
  servers.push(enabled,disabled,flagOnly);
  const ipad={authorization:"Bearer ipad"}, nonCohort={authorization:"Bearer non-cohort"};
  const op=Buffer.alloc(32,19).toString("base64url");
  const input={deviceId:validID,credential,operationId:op};
  const enrollInput={name:"Fixture iPad",platform:"ios",operationId:op};
  const url="/api/device/ios-write-admission";
  const admit=(app:typeof enabled, headers:Record<string,string>,payload:object=input)=>app.inject({method:"POST",url,headers,payload});
  expect(disabled.hasRoute({ method: "POST", url })).toBe(false);
  expect(flagOnly.hasRoute({ method: "POST", url })).toBe(false);
  expect(enabled.hasRoute({ method: "POST", url })).toBe(true);
  expect((await admit(disabled,ipad)).statusCode).toBe(404);
  expect((await admit(flagOnly,ipad)).statusCode).toBe(404);
  for (const headers of [{},{authorization:"Bearer firebase"},google,{authorization:"Bearer native-azp"},nonCohort,
    {...ipad,cookie:"forged=1"},{...ipad,origin:config.appOrigin},{...ipad,origin:"null"}]) {
    expect((await admit(enabled,headers)).statusCode).toBe(403);
  }
  for (const payload of [{...input,uid:"owner"}, {...input,deviceId:validID.toUpperCase()}, {...input,credential:"a".repeat(43)},
                         {...input,operationId:"a".repeat(43)}, {...input,proof:credential}]) {
    expect((await admit(enabled,ipad,payload)).statusCode).toBe(400);
  }
  expect(admitIosWrite).not.toHaveBeenCalled();
  const protocolHeader="x-mdc-ios-write-protocol", removedFreshHeader="x-mdc-ios-write-fresh";
  const negotiate = {...ipad,[protocolHeader]:"3"};
  const enroll = (app:typeof enabled, headers:Record<string,string|string[]>) =>
    app.inject({method:"POST",url:"/api/devices/enroll",headers,payload:enrollInput});
  const ordinaryEnrolls: [typeof enabled,Record<string,string|string[]>,string][] = [
    [disabled,negotiate,"owner"], [enabled,{...nonCohort,[protocolHeader]:"3"},"another"], [enabled,ipad,"owner"],
    [enabled,{...ipad,[protocolHeader]:"2"},"owner"], [enabled,{...ipad,[protocolHeader]:["3","3"]},"owner"],
  ];
  for (const [app,headers,uid] of ordinaryEnrolls) {
    const ordinary = await enroll(app,headers);
    expect(ordinary.statusCode).toBe(201);
    expect(ordinary.json()).toEqual(normalEnroll);
    expect(ordinary.headers[removedFreshHeader]).toBeUndefined();
    expect(enrollIos).toHaveBeenLastCalledWith(uid,enrollInput);
  }
  enrollIos.mockResolvedValueOnce({...normalEnroll,freshWriteAdmission:true});
  const first = await enroll(enabled,negotiate);
  expect(first.statusCode).toBe(201);
  expect(first.json()).toEqual({protocolVersion:3,...normalEnroll,freshEnrollment:true});
  expect(first.headers[removedFreshHeader]).toBeUndefined();
  expect(first.headers["cache-control"]).toBe("no-store");
  expect(enrollIos).toHaveBeenLastCalledWith("owner",enrollInput,true);
  // Treat the first 201 as lost; a replay cannot recreate the hint.
  const replay = await enroll(enabled,negotiate);
  expect(replay.statusCode).toBe(201);
  expect(replay.json()).toEqual({protocolVersion:3,...normalEnroll,freshEnrollment:false});
  expect(replay.headers[removedFreshHeader]).toBeUndefined();

  const statusURL="/api/device/ios-write-status";
  const statusInput={deviceId:validID,credential,admissionId:admissionID};
  const status=(app:typeof enabled,headers:Record<string,string>,payload:object=statusInput)=>
    app.inject({method:"POST",url:statusURL,headers,payload});
  for (const app of [disabled,flagOnly]) {
    expect(app.hasRoute({method:"POST",url:statusURL})).toBe(false);
    const off = await status(app,ipad);
    expect(off.statusCode).toBe(404);
    expect(off.headers["cache-control"]).toBe("no-store");
  }
  expect(enabled.hasRoute({method:"POST",url:statusURL})).toBe(true);
  for (const headers of [{},{authorization:"Bearer firebase"},google,{authorization:"Bearer native-azp"},nonCohort,
    {...ipad,cookie:"forged=1"},{...ipad,origin:"null"}]) {
    const denied=await status(enabled,headers);
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["cache-control"]).toBe("no-store");
  }
  for (const payload of [{...statusInput,uid:"owner"}, {...statusInput,deviceId:validID.toUpperCase()},
    {...statusInput,credential:"a".repeat(43)}, {...statusInput,admissionId:"missing"}, {...statusInput,operationId:op},
    {deviceId:validID,credential}]) {
    const rejected=await status(enabled,ipad,payload);
    expect(rejected.statusCode).toBe(400);
    expect(rejected.headers["cache-control"]).toBe("no-store");
  }
  const malformed=await enabled.inject({method:"POST",url:statusURL,
    headers:{...ipad,"content-type":"application/json"},payload:"{"});
  expect(malformed.statusCode).toBe(400);
  expect(malformed.headers["cache-control"]).toBe("no-store");
  expect(statusIosWrite).not.toHaveBeenCalled();
  iosAuth.allowedOwners.delete("owner");
  expect((await status(enabled,ipad)).statusCode).toBe(403);
  expect(statusIosWrite).not.toHaveBeenCalled();
  iosAuth.allowedOwners.add("owner");
  const live=await status(enabled,ipad);
  expect(live.statusCode).toBe(200);
  expect(live.headers["cache-control"]).toBe("no-store");
  expect(live.json()).toEqual({protocolVersion:1,grantVersion:1});
  expect(statusIosWrite).toHaveBeenCalledExactlyOnceWith("owner",statusInput);
  statusIosWrite.mockRejectedValueOnce(new DependencyUnavailable());
  const unavailable=await status(enabled,ipad);
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.headers["cache-control"]).toBe("no-store");

  const response=await admit(enabled,ipad);
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toEqual({protocolVersion:1,admissionId:admissionID});
  expect(admitIosWrite).toHaveBeenCalledExactlyOnceWith("owner",input);
  expect(backend.createCustomToken).not.toHaveBeenCalled();
  expect((await enabled.inject("/api/config")).json()).toEqual(config);
  expect((await enabled.inject("/api/config/ios")).json()).toEqual(iosAuth.publicConfig);
});
