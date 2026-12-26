// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { ContextWorkspace, type WorkspaceServices } from "./App.js";
import type { CloudSnapshot } from "./cloud.js";
import type { ContextRecord, ItemRecord } from "./model.js";

const alpha = "00000000-0000-4000-8000-000000000001";
const beta = "00000000-0000-4000-8000-000000000002";
const contexts: ContextRecord[] = [
  { id: alpha, title: "Alpha", createdAt: 1, updatedAt: 20, syncState: "synced" },
  { id: beta, title: "Beta", createdAt: 2, updatedAt: 10, syncState: "synced" },
];

afterEach(() => { cleanup(); localStorage.clear(); history.replaceState({}, "", "/"); });

function services(initialContexts = contexts) {
  let contextListener: ((snapshot: CloudSnapshot<ContextRecord>) => void) | undefined;
  let contextSnapshot: CloudSnapshot<ContextRecord> = {
    records: initialContexts,
    fromCache: initialContexts.some((context) => context.syncState === "cached"),
    hasPendingWrites: initialContexts.some((context) => context.syncState === "pending"),
  };
  const items = new Map<string, (snapshot: CloudSnapshot<ItemRecord>) => void>();
  const value: WorkspaceServices = {
    viewer: { uid: "user", name: "Alex", email: "alex@example.com" },
    device: { id: "00000000-0000-4000-8000-000000000010", name: "Dell Pro" },
    cloud: {
      subscribeContexts: vi.fn((emit) => {
        contextListener = emit;
        emit(contextSnapshot);
        return () => undefined;
      }),
      subscribeItems: vi.fn((contextId, emit) => {
        items.set(contextId, emit);
        emit({ records: [], fromCache: false, hasPendingWrites: false });
        return () => undefined;
      }),
      renameContext: vi.fn(async () => undefined),
      deleteContext: vi.fn(async () => undefined),
      deleteItem: vi.fn(async () => undefined),
      attachmentBytes: vi.fn(async () => new Uint8Array()),
    },
    outbox: {
      namespace: `project:user:${crypto.randomUUID()}`,
      enqueue: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      clear: vi.fn(async () => undefined),
      retry: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
    },
    drain: vi.fn(async () => undefined),
    copyText: vi.fn(async () => undefined),
    copyFile: vi.fn(async () => undefined),
    saveFile: vi.fn(async () => true),
    signOut: vi.fn(async () => undefined),
  };
  return { value, items, emitContexts: (records: ContextRecord[], metadata = { fromCache: false, hasPendingWrites: false }) => {
    contextSnapshot = { records, ...metadata };
    contextListener?.(contextSnapshot);
  } };
}


const snap = (records = contexts) => ({ records, fromCache:false, hasPendingWrites:false });
const deferred = <T,>() => { let resolve!: (value:T)=>void; const promise=new Promise<T>(r=>{resolve=r}); return {promise,resolve}; };
it("does not report Synced until account details are ready", async () => {
 const t=services();let state={status:"loading" as "loading"|"unavailable"|"ready",retryAt:0};let notify=()=>{};
 t.value.profile={getSnapshot:()=>t.value.viewer,subscribe:listener=>{notify=listener;return()=>{}},getState:()=>state};
 render(createElement(ContextWorkspace,{services:t.value}));
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
 expect(screen.getAllByText("Loading account details…").length).toBeGreaterThan(0);
 act(()=>{state={status:"unavailable",retryAt:0};notify()});
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
 expect(screen.getAllByText("Account details unavailable").length).toBeGreaterThan(0);
 act(()=>{state={status:"ready",retryAt:0};notify()});
 expect(screen.queryAllByText("Synced").length).toBeGreaterThan(0);
});
it.each([
 ["Offline history", (t: ReturnType<typeof services>) => t.emitContexts([{...contexts[0]!,syncState:"cached"}],{fromCache:true,hasPendingWrites:false})],
 ["Sync incomplete", (t: ReturnType<typeof services>) => {t.value.cloud.subscribeDeletedContexts=(_emit,fail)=>{fail(new Error("offline"));return()=>{}}}],
] as const)("keeps %s ahead of an unavailable account profile", async (expected, configure) => {
 const t=services();const state={status:"unavailable" as const,retryAt:0};
 t.value.profile={getSnapshot:()=>t.value.viewer,subscribe:()=>()=>{},getState:()=>state};configure(t);
 render(createElement(ContextWorkspace,{services:t.value}));
 await vi.waitFor(()=>expect(screen.getAllByText(expected).length).toBeGreaterThan(0));
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
});
it("manual refresh suppresses realtime new-context auto selection", async () => {
 const t=services(); const d=deferred<CloudSnapshot<ContextRecord>>();
 t.value.cloud.refreshContexts=()=>d.promise; t.value.cloud.refreshDeletedContexts=async()=>[];
 render(createElement(ContextWorkspace, {services:t.value}));
 await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));
 const incoming={id:"00000000-0000-4000-8000-000000000003",title:"Incoming",createdAt:30,updatedAt:30,syncState:"synced" as const,originDeviceId:"other"};
 act(()=>t.emitContexts([...contexts,incoming]));
 await act(async()=>d.resolve(snap([...contexts,incoming])));
 expect(screen.getByRole("heading",{name:"Alpha"})).toBeTruthy();
});
it("older refresh cannot overwrite a newer realtime snapshot", async()=>{
 const t=services(); const d=deferred<CloudSnapshot<ContextRecord>>();
 t.value.cloud.refreshContexts=()=>d.promise; t.value.cloud.refreshDeletedContexts=async()=>[];
 render(createElement(ContextWorkspace, {services:t.value}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));
 act(()=>t.emitContexts([{...contexts[0]!,title:"New title",updatedAt:50},contexts[1]!]));
 await act(async()=>d.resolve(snap()));
 expect(screen.getByRole("button",{name:"New title"})).toBeTruthy();
});
it("completed foreground catch-up must not resume a now-background app", async()=>{
 const t=services(); const d=deferred<CloudSnapshot<ContextRecord>>(); const tombstones=deferred<string[]>(); let activity!: (active:boolean)=>void;
 t.value.platformKind="android"; t.value.activity={initialActive:true,subscribe:l=>{activity=l;return ()=>{}}};
 t.value.cloud.setNetworkEnabled=async()=>{}; t.value.cloud.refreshContexts=()=>d.promise; t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.refreshDeletedContexts=()=>tombstones.promise;
 t.value.pause=vi.fn();t.value.resume=vi.fn();
 render(createElement(ContextWorkspace, {services:t.value}));
 await act(async()=>{});
 act(()=>activity(false));
 expect(t.value.pause).toHaveBeenCalled();
 await act(async()=>{d.resolve(snap());tombstones.resolve([]);});
 expect(t.value.resume).not.toHaveBeenCalled();
});
it("successful item refresh clears that stream's cache status", async()=>{
 const t=services();t.value.cloud.refreshContexts=async()=>snap(); t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.refreshItems=async()=>({records:[],fromCache:false,hasPendingWrites:false});
 render(createElement(ContextWorkspace, {services:t.value}));
 await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 act(()=>t.items.get(alpha)!({records:[],fromCache:true,hasPendingWrites:false}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));
 await act(async()=>{});
 expect(screen.queryAllByText("Synced").length).toBeGreaterThan(0);
});
it("one Android activation starts only one catch-up", async()=>{
 const t=services(); let reads=0;
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.setNetworkEnabled=async()=>{};
 t.value.cloud.refreshContexts=vi.fn(async()=>snap());
 t.value.cloud.refreshDeletedContexts=()=>++reads===1 ? Promise.resolve([]) : new Promise(()=>{});
 t.value.resume=vi.fn();render(createElement(ContextWorkspace,{services:t.value}));
 await act(async()=>{});
 expect(t.value.cloud.refreshContexts).toHaveBeenCalledTimes(1);
});
it("resume waits for durable tombstone removal when listener wins the read race", async()=>{
 const t=services(); const deletedRead=deferred<string[]>(); const durableDelete=deferred<void>(); let emitDeleted!: (ids:string[])=>void;
 t.value.platformKind="android"; t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.setNetworkEnabled=async()=>{};t.value.cloud.refreshContexts=async()=>snap();
 t.value.cloud.refreshDeletedContexts=()=>deletedRead.promise;
 t.value.cloud.subscribeDeletedContexts=emit=>{emitDeleted=emit;return ()=>{}};
 t.value.outbox.removeContext=vi.fn(()=>durableDelete.promise);t.value.resume=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value})); await act(async()=>{});
 act(()=>emitDeleted([alpha]));
 await act(async()=>deletedRead.resolve([alpha]));
 expect(t.value.outbox.removeContext).toHaveBeenCalledWith(alpha);
 expect(t.value.resume).not.toHaveBeenCalled();
 await act(async()=>durableDelete.resolve());
});
it("failed tombstone refresh cannot continue to report Synced", async()=>{
 const t=services();t.value.cloud.refreshContexts=async()=>snap();
 t.value.cloud.refreshDeletedContexts=async()=>{throw new Error("offline")};
 render(createElement(ContextWorkspace,{services:t.value}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));
 await act(async()=>{});
 expect(screen.getByRole("alert").textContent).toContain("could not be refreshed");
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
});
it("successful reconnect resumes publishing after failed activation catch-up", async()=>{
 const t=services();let fail=true;
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.setNetworkEnabled=async()=>{};t.value.cloud.refreshContexts=async()=>snap();
 t.value.cloud.refreshDeletedContexts=async()=>{if(fail)throw new Error("offline");return []};
 t.value.resume=vi.fn();render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 expect(t.value.resume).not.toHaveBeenCalled();
 fail=false;await act(async()=>window.dispatchEvent(new Event("online")));
 expect(t.value.resume).toHaveBeenCalledTimes(1);
});
it("tombstone arriving after its read settles is cleaned before final resume",async()=>{
 const t=services();const contextRead=deferred<CloudSnapshot<ContextRecord>>();const cleanup=deferred<void>();let emitDeleted!:(ids:string[])=>void;
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.setNetworkEnabled=async()=>{};t.value.cloud.refreshContexts=()=>contextRead.promise;t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.subscribeDeletedContexts=emit=>{emitDeleted=emit;return ()=>{}};
 t.value.outbox.removeContext=()=>cleanup.promise;t.value.resume=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 act(()=>emitDeleted([alpha]));await act(async()=>contextRead.resolve(snap()));
 expect(t.value.resume).not.toHaveBeenCalled();await act(async()=>cleanup.resolve());
});
it("manual recovery waits for cleanups added while the first cleanup is pending", async () => {
 const t=services(); let fail=true; let emitDeleted!: (ids:string[])=>void;
 const first=deferred<void>(); const second=deferred<void>();
 t.value.platformKind="android"; t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.setNetworkEnabled=async()=>{}; t.value.cloud.refreshContexts=async()=>snap();
 t.value.cloud.refreshDeletedContexts=async()=>{if(fail)throw new Error("offline");return []};
 t.value.cloud.subscribeDeletedContexts=emit=>{emitDeleted=emit;return ()=>{}};
 t.value.outbox.removeContext=id=>id===alpha?first.promise:second.promise;
 t.value.resume=vi.fn();render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 act(()=>emitDeleted([alpha])); fail=false;
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));
 act(()=>emitDeleted([alpha,beta])); await act(async()=>first.resolve());
 expect(t.value.resume).not.toHaveBeenCalled();
 await act(async()=>second.resolve());expect(t.value.resume).toHaveBeenCalledTimes(1);
 expect(t.value.outbox.retry).not.toHaveBeenCalled();
});
it("backgrounding while durable cleanup is pending cancels publishing recovery", async () => {
 const t=services();const removal=deferred<void>();let activity!:(active:boolean)=>void;
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:listener=>{activity=listener;return ()=>{}}};
 t.value.cloud.setNetworkEnabled=async()=>{};t.value.cloud.refreshContexts=async()=>snap();t.value.cloud.refreshDeletedContexts=async()=>[alpha];
 t.value.outbox.removeContext=()=>removal.promise;t.value.resume=vi.fn();t.value.pause=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 act(()=>activity(false));await act(async()=>removal.resolve());expect(t.value.resume).not.toHaveBeenCalled();
});

it("merged per-item tombstones wait for durable cleanup before Android publishing recovers", async () => {
 const t=services(); const removal=deferred<void>(); const itemId="00000000-0000-4000-8000-000000000003";
 t.value.platformKind="android"; t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.refreshContexts=async()=>snap(); t.value.cloud.refreshDeletedContexts=async()=>[];
 const refreshDeletedItems=vi.fn(async()=>[{contextId:alpha,itemId}]);
 Object.assign(t.value.cloud,{refreshDeletedItems});
 t.value.outbox.removeItem=vi.fn(()=>removal.promise); t.value.resume=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value})); await act(async()=>{});
 expect(refreshDeletedItems).toHaveBeenCalledTimes(1);
 expect(t.value.outbox.removeItem).toHaveBeenCalledWith(alpha,itemId);
 expect(t.value.resume).not.toHaveBeenCalled();
 await act(async()=>removal.resolve()); expect(t.value.resume).toHaveBeenCalledTimes(1);
});

it("merged item deletion listener joins cleanup barrier and stops while Android is backgrounded", async () => {
 const t=services(); const read=deferred<CloudSnapshot<ContextRecord>>(); const removal=deferred<void>();
 const itemId="00000000-0000-4000-8000-000000000003"; let emit!:(items:{contextId:string;itemId:string}[])=>void; let activity!:(active:boolean)=>void;
 const unsubscribe=vi.fn(); t.value.cloud.subscribeDeletedItems=listener=>{emit=listener;return unsubscribe;};
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:listener=>{activity=listener;return ()=>{};}};
 t.value.cloud.refreshContexts=()=>read.promise;t.value.cloud.refreshDeletedContexts=async()=>[];
 Object.assign(t.value.cloud,{refreshDeletedItems:async()=>[]});
 t.value.outbox.removeItem=vi.fn(()=>removal.promise);t.value.resume=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value})); await act(async()=>{});
 act(()=>emit([{contextId:alpha,itemId}]));await act(async()=>read.resolve(snap()));
 expect(t.value.resume).not.toHaveBeenCalled();
 act(()=>activity(false)); expect(unsubscribe).toHaveBeenCalledTimes(1);
 await act(async()=>removal.resolve()); expect(t.value.resume).not.toHaveBeenCalled();
});

it("a failed merged item tombstone refresh blocks publishing and the Synced label", async () => {
 const t=services();t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.refreshContexts=async()=>snap();t.value.cloud.refreshDeletedContexts=async()=>[];
 Object.assign(t.value.cloud,{refreshDeletedItems:async()=>{throw new Error("offline");}});t.value.resume=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 expect(t.value.resume).not.toHaveBeenCalled();expect(screen.queryAllByText("Synced")).toHaveLength(0);
});

it("reconciles the native inbox after subscribing on Android foreground without a new event", async () => {
 const t=services(); let activity!:(active:boolean)=>void; let listener:(()=>void)|undefined;
 t.value.platformKind="android";t.value.activity={initialActive:false,subscribe:emit=>{activity=emit;return ()=>{};}};
 t.value.subscribeNativeShares=emit=>{listener=emit;return ()=>{listener=undefined;};};
 t.value.drainNativeShares=vi.fn(async()=>{expect(listener).toBeDefined();return beta;});
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 expect(t.value.drainNativeShares).not.toHaveBeenCalled();
 await act(async()=>activity(true));
 expect(t.value.drainNativeShares).toHaveBeenCalledTimes(1);
 expect(screen.getByRole("heading",{name:"Beta"})).toBeTruthy();
});

it("serializes native foreground and event reads while preserving an existing draft", async () => {
 const t=services();const first=deferred<string|undefined>();let activity!:(active:boolean)=>void;let event!:()=>void;
 t.value.platformKind="android";t.value.activity={initialActive:false,subscribe:emit=>{activity=emit;return ()=>{};}};
 t.value.subscribeNativeShares=emit=>{event=emit;return ()=>{};};
 t.value.drainNativeShares=vi.fn().mockImplementationOnce(()=>first.promise).mockResolvedValue(beta);
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>activity(true));
 await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 const composer=screen.getByLabelText("Message to yourself");
 await userEvent.type(composer,"Keep my draft");
 act(()=>{event();event();});
 expect(t.value.drainNativeShares).toHaveBeenCalledTimes(1);
 await act(async()=>first.resolve(undefined));
 expect(t.value.drainNativeShares).toHaveBeenCalledTimes(2);
 expect(screen.getByRole("heading",{name:"Beta"})).toBeTruthy();
 await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 expect((composer as HTMLTextAreaElement).value).toBe("Keep my draft");
});

it.each(["background", "account replacement", "unmount"])("does not apply native inbox completion after %s", async transition => {
 const t=services();const first=deferred<string|undefined>();let activity!:(active:boolean)=>void;let event!:()=>void;
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:emit=>{activity=emit;return ()=>{};}};
 t.value.subscribeNativeShares=emit=>{event=emit;return ()=>{};};t.value.drainNativeShares=vi.fn(()=>first.promise);
 const view=render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 await userEvent.click(screen.getByRole("button",{name:"Alpha"}));act(()=>event());
 if(transition==="background") act(()=>activity(false));
 else if(transition==="unmount") view.unmount();
 else {
  const next=services();next.value.viewer={uid:"other",name:"Other"};
  view.rerender(createElement(ContextWorkspace,{services:next.value}));
 }
 await act(async()=>first.resolve(beta));expect(screen.queryByRole("heading",{name:"Beta"})).toBeNull();
 if(transition==="background") expect(screen.getByRole("heading",{name:"Alpha"})).toBeTruthy();
});

it("offers a retry after native inbox intake fails", async () => {
 const t=services();t.value.platformKind="android";t.value.subscribeNativeShares=()=>()=>{};
 t.value.drainNativeShares=vi.fn().mockRejectedValueOnce(new Error("Native intake failed")).mockResolvedValue(beta);
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 expect(screen.getByRole("alert").textContent).toContain("Native intake failed");
 await userEvent.click(screen.getByRole("button",{name:"Retry"}));await act(async()=>{});
 expect(t.value.drainNativeShares).toHaveBeenCalledTimes(2);expect(screen.getByRole("heading",{name:"Beta"})).toBeTruthy();
});

it("keeps a failed item refresh incomplete until that item stream recovers", async () => {
 const t=services();t.value.cloud.refreshContexts=async()=>snap();t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.refreshItems=async()=>{throw new Error("items offline");};
 render(createElement(ContextWorkspace,{services:t.value}));await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));await act(async()=>{});
 expect(screen.getByRole("alert").textContent).toContain("could not be refreshed");expect(screen.queryAllByText("Synced")).toHaveLength(0);
 act(()=>t.emitContexts(contexts));expect(screen.queryAllByText("Synced")).toHaveLength(0);
 act(()=>t.items.get(alpha)!({records:[],fromCache:true,hasPendingWrites:false}));
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
 act(()=>t.items.get(alpha)!({records:[],fromCache:false,hasPendingWrites:false}));
 expect(screen.queryAllByText("Synced").length).toBeGreaterThan(0);
});

it("keeps a failed context refresh incomplete when only the items recover", async () => {
 const t=services();t.value.cloud.refreshContexts=async()=>{throw new Error("contexts offline");};t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.refreshItems=async()=>({records:[],fromCache:false,hasPendingWrites:false});
 render(createElement(ContextWorkspace,{services:t.value}));await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));await act(async()=>{});
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
 act(()=>t.items.get(alpha)!({records:[],fromCache:false,hasPendingWrites:false}));expect(screen.queryAllByText("Synced")).toHaveLength(0);
 act(()=>t.emitContexts(contexts));expect(screen.queryAllByText("Synced").length).toBeGreaterThan(0);
});

it("resets item failure and cache metadata when selecting a different context", async () => {
 const t=services();t.value.cloud.refreshContexts=async()=>snap();t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.refreshItems=async()=>{throw new Error("items offline");};
 render(createElement(ContextWorkspace,{services:t.value}));await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));await act(async()=>{});
 expect(screen.queryAllByText("Synced")).toHaveLength(0);
 await userEvent.click(screen.getByRole("button",{name:"Beta"}));expect(screen.queryAllByText("Synced").length).toBeGreaterThan(0);
});

it("retries Android cloud catch-up from the banner before allowing queued publishing", async () => {
 const t=services();let fail=true;
 t.value.platformKind="android";t.value.activity={initialActive:true,subscribe:()=>()=>{}};
 t.value.cloud.refreshContexts=vi.fn(async()=>{if(fail)throw new Error("unavailable");return snap();});
 t.value.cloud.refreshDeletedContexts=async()=>{if(fail)throw new Error("unavailable");return [];};
 t.value.resume=vi.fn();
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 expect(t.value.resume).not.toHaveBeenCalled();fail=false;
 await userEvent.click(screen.getByRole("button",{name:"Retry"}));await act(async()=>{});
 expect(t.value.cloud.refreshContexts).toHaveBeenCalledTimes(2);
 expect(t.value.resume).toHaveBeenCalledTimes(1);
 expect(screen.queryByRole("alert")).toBeNull();
});

it("clears a stale refresh banner only after every refresh stream succeeds", async () => {
 const t=services();let fail=true;
 t.value.cloud.refreshContexts=async()=>snap();t.value.cloud.refreshDeletedContexts=async()=>[];
 t.value.cloud.refreshItems=async()=>{if(fail)throw new Error("items unavailable");return {records:[],fromCache:false,hasPendingWrites:false};};
 render(createElement(ContextWorkspace,{services:t.value}));await userEvent.click(screen.getByRole("button",{name:"Alpha"}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));await act(async()=>{});
 expect(screen.getByRole("alert").textContent).toContain("could not be refreshed");fail=false;
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));await act(async()=>{});
 expect(screen.queryByRole("alert")).toBeNull();expect(screen.getAllByText("Synced").length).toBeGreaterThan(0);
});

it("a successful refresh preserves an unrelated native intake error", async () => {
 const t=services();t.value.platformKind="android";t.value.subscribeNativeShares=()=>()=>{};
 t.value.drainNativeShares=async()=>{throw new Error("Native intake failed");};
 t.value.cloud.refreshContexts=async()=>snap();t.value.cloud.refreshDeletedContexts=async()=>[];
 render(createElement(ContextWorkspace,{services:t.value}));await act(async()=>{});
 expect(screen.getByRole("alert").textContent).toContain("Native intake failed");
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));await act(async()=>{});
 expect(screen.getByRole("alert").textContent).toContain("Native intake failed");
});

it("consumes native Back only while Settings is open and preserves the draft", async () => {
 const t=services();t.value.platformKind="android";
 render(createElement(ContextWorkspace,{services:t.value}));
 const composer=screen.getByLabelText("Message to yourself");await userEvent.type(composer,"Keep this draft");
 const plain=new Event("mdc:back",{cancelable:true});act(()=>window.dispatchEvent(plain));expect(plain.defaultPrevented).toBe(false);
 await userEvent.click(screen.getByRole("button",{name: /^Open settings /}));
 const open=new Event("mdc:back",{cancelable:true});act(()=>window.dispatchEvent(open));
 expect(open.defaultPrevented).toBe(true);expect(screen.queryByRole("dialog")).toBeNull();
 expect((composer as HTMLTextAreaElement).value).toBe("Keep this draft");
 const closed=new Event("mdc:back",{cancelable:true});act(()=>window.dispatchEvent(closed));expect(closed.defaultPrevented).toBe(false);
});

it("verifies installation access before a manual read and keeps publishing paused when verification fails", async () => {
 const t=services(); const check=deferred<void>(); t.value.checkAccess=vi.fn(()=>check.promise); t.value.pause=vi.fn(); t.value.resume=vi.fn();
 t.value.cloud.refreshContexts=vi.fn(async()=>snap()); t.value.cloud.refreshDeletedContexts=async()=>[];
 render(createElement(ContextWorkspace,{services:t.value}));
 await userEvent.click(screen.getByRole("button",{name:"Refresh"}));
 expect(t.value.pause).toHaveBeenCalled(); expect(t.value.checkAccess).toHaveBeenCalled(); expect(t.value.cloud.refreshContexts).not.toHaveBeenCalled();
 await act(async()=>check.resolve()); expect(t.value.cloud.refreshContexts).toHaveBeenCalled(); expect(t.value.resume).toHaveBeenCalled();
});
it("cannot resume or apply a late refresh after the installation policy was invalidated", async () => {
 const t=services(); let active=true; t.value.accessActive=()=>active; t.value.checkAccess=async()=>{}; t.value.resume=vi.fn(); t.value.pause=vi.fn();
 const read=deferred<CloudSnapshot<ContextRecord>>(); t.value.cloud.refreshContexts=()=>read.promise; t.value.cloud.refreshDeletedContexts=async()=>[];
 render(createElement(ContextWorkspace,{services:t.value})); await userEvent.click(screen.getByRole("button",{name:"Refresh"})); active=false;
 await act(async()=>read.resolve(snap([{...contexts[0]!,title:"Revoked content"}])));
 expect(screen.queryByRole("button",{name:"Revoked content"})).toBeNull(); expect(t.value.resume).not.toHaveBeenCalled();
});

it("shows refresh progress through access verification, coalesces repeats and reports completion", async () => {
  const t = services(); const access = deferred<void>(); const data = deferred<CloudSnapshot<ContextRecord>>();
  t.value.checkAccess = vi.fn(() => access.promise);
  t.value.cloud.refreshContexts = vi.fn(() => data.promise);
  t.value.cloud.refreshDeletedContexts = async () => [];
  render(createElement(ContextWorkspace, { services: t.value }));
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("true");
  expect(screen.getAllByText("Refreshing…").length).toBeGreaterThan(0);
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh chats and messages" }));
  expect(t.value.checkAccess).toHaveBeenCalledTimes(1);
  await act(async () => access.resolve());
  expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("true");
  await act(async () => data.resolve(snap()));
  expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("false");
  expect(screen.queryByText("Refreshing…")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByRole("status").textContent).toContain("Refresh complete");
});
it("finishes manual progress on error, selection changes and account changes", async () => {
  const t = services(); const data = deferred<CloudSnapshot<ContextRecord>>();
  t.value.cloud.refreshContexts = vi.fn(() => data.promise);
  t.value.cloud.refreshDeletedContexts = async () => { throw new Error("offline"); };
  const view = render(createElement(ContextWorkspace, { services: t.value }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await userEvent.click(screen.getByRole("button", { name: "Beta" }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh chats and messages" }));
  expect(t.value.cloud.refreshContexts).toHaveBeenCalledTimes(1);
  await act(async () => data.resolve(snap()));
  expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("false");
  expect(screen.getByRole("alert").textContent).toContain("Some data could not be refreshed");
  expect(screen.queryByText("Refresh complete")).toBeNull();
  const next = deferred<CloudSnapshot<ContextRecord>>(); t.value.cloud.refreshContexts = () => next.promise;
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  view.rerender(createElement(ContextWorkspace, { services: services().value }));
  expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("false");
  await act(async () => next.resolve(snap()));
  expect(screen.queryByText("Refresh complete")).toBeNull();
});
it("stops the indicator after an access-check failure", async () => {
  const t = services(); t.value.checkAccess = async () => { throw new Error("Device access could not be checked"); };
  t.value.cloud.refreshContexts = vi.fn(async () => snap()); t.value.cloud.refreshDeletedContexts = async () => [];
  render(createElement(ContextWorkspace, { services: t.value }));
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("false");
  expect(screen.getByRole("alert").textContent).toContain("Device access could not be checked");
  expect(t.value.cloud.refreshContexts).not.toHaveBeenCalled();
});
it("reports completion without falsely claiming cached or pending data is synced", async () => {
  const t = services();
  t.value.cloud.refreshContexts = async () => ({ ...snap(), fromCache: true, hasPendingWrites: true });
  t.value.cloud.refreshDeletedContexts = async () => [];
  render(createElement(ContextWorkspace, { services: t.value }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByText("Offline history")).toBeTruthy();
  expect(screen.queryByText("Synced")).toBeNull();
  expect(screen.getByText("Refresh complete")).toBeTruthy();
  t.value.cloud.refreshContexts = async () => ({ ...snap(), fromCache: true });
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByText("Offline history")).toBeTruthy();
  expect(screen.queryByText("Synced")).toBeNull();
});
