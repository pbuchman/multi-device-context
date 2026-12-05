import type { Content, Device, Id, NativeFile } from "@mdc/contracts";

export type SyncState = "cached" | "pending" | "synced" | "failed" | "paused";

export type ContextRecord = {
  id: Id;
  title: string;
  createdAt: number;
  updatedAt: number;
  pinnedAt?: number | null;
  syncState: SyncState;
  unread?: boolean;
  originDeviceId?: string;
  ready?: boolean;
};

export type Transcription = { sourceItemId: Id; state: "processing" | "completed" | "failed"; retryable: boolean };

export type ItemRecord = {
  id: Id;
  contextId: Id;
  content: Content;
  device: Device;
  createdAt: number;
  ready: boolean;
  syncState: SyncState;
  voiceNote?: true;
  transcription?: Transcription;
};

export type ItemIdentity = { contextId: Id; itemId: Id };

export function itemKey(contextId: Id, itemId: Id): string {
  return `${contextId}:${itemId}`;
}

export type ShareDraft = {
  contextId: Id;
  itemId: Id;
  title: string;
  content: Content;
  device: Device;
  createsContext: boolean;
  manualTitle?: boolean;
  bytes?: Uint8Array;
  nativeRequestId?: Id;
  voiceNote?: true;
  capturedAt?: number;
};

export type Viewer = { uid: string; name: string; email?: string; avatarUrl?: string };

export type ClipboardContent = { text?: string; files: NativeFile[] };
