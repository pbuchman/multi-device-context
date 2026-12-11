import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { applicationDefault, deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { type Firestore, getFirestore } from "firebase-admin/firestore";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { DeviceAccessStore } from "./device-access.js";
import { iosPilotMarkerPath, iosPilotSlotPath } from "./ios-pilot.js";

const MAX_APPROVAL = 1024;
const HEADER = "mdc-ipad-pilot-operator-v1";
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const OWNER = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/; // SHA-256 issuer/subject UID, not email or provider subject.
const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const REFUSED = '{"status":"refused"}';
const PLATFORMS = ["browser", "desktop", "android", "ios"] as const;

type ExactEnrollment = { deviceId: string; epoch: string; operationDigest: string };
type Approval = { environment: "emulator" | "operator"; project: string; uid: string; target?: ExactEnrollment };
const requireSafe: (value: unknown) => asserts value = value => {
  if (!value) throw new Error("Unsafe or unapproved iPad operator input");
};

// A fixed-size, closed and ordered approval format cannot silently accept extra
// fields, duplicate ownership, alternate path syntax or a raw enrollment proof.
function parseApproval(data: string): Approval {
  requireSafe(data.endsWith("\n") && !/[\r\u0000]/u.test(data));
  const lines = data.slice(0, -1).split("\n");
  requireSafe((lines.length === 4 || lines.length === 7) && lines[0] === HEADER);
  const field = (index: number, prefix: string, pattern: RegExp): string => {
    const line = lines[index];
    requireSafe(line !== undefined && line.startsWith(prefix));
    const value = line.slice(prefix.length);
    requireSafe(pattern.test(value));
    return value;
  };
  const environment = field(1, "environment=", /^(emulator|operator)$/) as Approval["environment"];
  const project = field(2, "project=", PROJECT);
  const uid = field(3, "owner=", OWNER);
  return { environment, project, uid, ...(lines.length === 7 ? { target: {
    deviceId: field(4, "device=", SESSION_ID), epoch: field(5, "epoch=", SESSION_ID), operationDigest: field(6, "enrollmentDigest=", HASH),
  } } : {}) };
}

function requireNoGrantingAcl(path: string) {
  // Linux POSIX ACL effective group/named permissions are reflected in the
  // checked group mask bits. Darwin extended ACLs are independent of mode.
  requireSafe(process.platform === "linux" || process.platform === "darwin");
  if (process.platform !== "darwin") return;
  const probe = spawnSync("/bin/ls", ["-bdle", path], { encoding: "utf8", env: { LC_ALL: "C" }, maxBuffer: 8192, timeout: 2000 });
  requireSafe(!probe.error && probe.status === 0 && !probe.stderr && probe.stdout.endsWith("\n"));
  const [mode, ...entries] = probe.stdout.slice(0, -1).split("\n");
  requireSafe(mode && /^[d-][rwxstST-]{9}/.test(mode));
  // Permit ordinary system deny entries; reject all grants or unknown forms.
  requireSafe(entries.every(entry => /^[ ]+\d+: (?:user|group):\S+(?: inherited)? deny [a-z_,]+$/.test(entry)));
}

async function readApproval(path: string) {
  const uid = process.getuid?.();
  requireSafe(uid !== undefined && isAbsolute(path) && !/\p{Cc}/u.test(path) && resolve(path) === path && await realpath(path) === path);
  const parent = dirname(path);
  for (let directory = parent;; directory = dirname(directory)) {
    const info = await lstat(directory);
    requireSafe(info.isDirectory() && !info.isSymbolicLink() && (info.uid === 0 || info.uid === uid));
    // Only the normal root-owned sticky temp root may be shared. The actual
    // approval must be in a separate private, current-operator-owned directory.
    const stickyTemp = (directory === "/tmp" || directory === "/private/tmp") && info.uid === 0 && (info.mode & 0o7777) === 0o1777;
    requireSafe((info.mode & 0o022) === 0 || stickyTemp);
    if (directory === parent) requireSafe(info.uid === uid && (info.mode & 0o7777) === 0o700);
    requireNoGrantingAcl(directory);
    const marker = await lstat(resolve(directory, ".git")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    requireSafe(!marker);
    if (directory === dirname(directory)) break;
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    requireSafe(before.isFile() && before.uid === BigInt(uid) && before.nlink === 1n && (before.mode & 0o7777n) === 0o600n
      && before.size > 0n && before.size <= BigInt(MAX_APPROVAL));
    requireNoGrantingAcl(path);
    const data = Buffer.alloc(MAX_APPROVAL + 1);
    let read = 0;
    while (read < data.length) {
      const { bytesRead } = await file.read(data, read, data.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    const named = await lstat(path, { bigint: true });
    for (const prop of ["dev", "ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs"] as const) {
      requireSafe(before[prop] === after[prop] && after[prop] === named[prop]);
    }
    requireSafe(BigInt(read) === before.size);
    return parseApproval(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, read)));
  } finally { await file.close(); }
}

async function preflight(db: Firestore, uid: string) {
  // Count scoped records without returning device documents or identifiers.
  // The slot read is one point in the same snapshot, and returns only existence.
  const counts = await db.runTransaction(async tx => {
    const devices = db.collection(`users/${uid}/devices`);
    const totals = await tx.get(devices.count());
    const byPlatform = await Promise.all(PLATFORMS.map(platform => tx.get(devices.where("platform", "==", platform).count())));
    const history = await tx.get(db.collection("internalIosPilotInstallations").where("uid", "==", uid).count());
    const slot = await tx.get(db.doc(iosPilotSlotPath(uid)));
    const total = totals.data().count;
    const [browser = -1, desktop = -1, android = -1, ios = -1] = byPlatform.map(value => value.data().count);
    const unknown = total - browser - desktop - android - ios;
    const counts = { total, browser, desktop, android, ios, unknown, markers: history.data().count, slots: Number(slot.exists) };
    requireSafe(Object.values(counts).every(value => Number.isSafeInteger(value) && value >= 0));
    return counts;
  });
  const eligible = counts.total > 0 && counts.ios === 0 && counts.unknown === 0 && counts.markers === 0 && counts.slots === 0;
  return { status: eligible ? "eligible" as const : "blocked" as const, counts };
}

// Read exactly the current approved owner's one slot, exact marker and grant,
// and at most two projected operation witnesses. Firestore is never mutated.
async function captureExact(db: Firestore, uid: string): Promise<ExactEnrollment> {
  return db.runTransaction(async tx => {
    const slot = (await tx.get(db.doc(iosPilotSlotPath(uid)))).data();
    const deviceId: unknown = slot?.deviceId, epoch: unknown = slot?.epoch;
    requireSafe(slot && Object.keys(slot).length === 2 &&
      typeof deviceId === "string" && SESSION_ID.test(deviceId) &&
      typeof epoch === "string" && SESSION_ID.test(epoch));
    const marker = (await tx.get(db.doc(iosPilotMarkerPath(deviceId)))).data();
    requireSafe(marker && Object.keys(marker).length === 4 && marker.uid === uid &&
      marker.deviceId === deviceId && marker.epoch === epoch && marker.state === "active");
    const [grantDoc] = await tx.getAll(db.doc(`users/${uid}/devices/${deviceId}`), { fieldMask: ["platform", "mode"] });
    const grant = grantDoc?.data();
    requireSafe(grant?.platform === "ios" && grant.mode === "own");
    const matches = await tx.get(db.collection("internalIosEnrollments").where("deviceId", "==", deviceId)
      .limit(2).select("uid", "platform", "deviceId", "iosPilotEpoch"));
    requireSafe(matches.size === 1);
    const operation = matches.docs[0];
    const value = operation?.data();
    requireSafe(operation && HASH.test(operation.id) && value?.uid === uid && value.platform === "ios" &&
      value.deviceId === deviceId && value.iosPilotEpoch === epoch);
    return { deviceId, epoch, operationDigest: operation.id };
  }, { readOnly: true });
}

function formatApproval(approval: Approval): string {
  const { environment, project, uid, target } = approval;
  return `${HEADER}\nenvironment=${environment}\nproject=${project}\nowner=${uid}\n` +
    (target ? `device=${target.deviceId}\nepoch=${target.epoch}\nenrollmentDigest=${target.operationDigest}\n` : "");
}

// Publish only complete bytes, without replacing an earlier result or a link.
// An interrupted process can leave a hidden staging file: it is not approval.
async function publishCapture(path: string, initial: Approval, target: ExactEnrollment): Promise<void> {
  requireSafe(formatApproval(await readApproval(path)) === formatApproval(initial));
  const staging = await mkdtemp(join(dirname(path), ".pilot-handoff-"));
  const candidate = join(staging, "handoff");
  try {
    const file = await open(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(formatApproval({ ...initial, target }));
      await file.sync();
    } finally { await file.close(); }
    const captured = await readApproval(candidate);
    requireSafe(formatApproval(captured) === formatApproval({ ...initial, target }));
    requireSafe(formatApproval(await readApproval(path)) === formatApproval(initial));
    await link(candidate, `${path}.retirement`); // Atomic exclusive publish; EEXIST fails closed.
  } finally { await rm(staging, { recursive: true, force: true }); }
  requireSafe(formatApproval(await readApproval(`${path}.retirement`)) === formatApproval({ ...initial, target }));
}

async function main(args: string[]) {
  const path = args[0];
  requireSafe(path && (args.length === 1 || (args.length === 2 && ["--retire-exact", "--capture-exact"].includes(args[1] ?? ""))));
  const retire = args[1] === "--retire-exact";
  const capture = args[1] === "--capture-exact";
  const approval = await readApproval(path);
  const { environment, project, uid, target } = approval;
  const emulator = environment === "emulator";
  if (emulator) {
    requireSafe(project === "demo-mdc" && process.env.MDC_IOS_OPERATOR_PROJECT === undefined);
    emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
  } else {
    requireSafe(!project.startsWith("demo-") && process.env.FIRESTORE_EMULATOR_HOST === undefined && process.env.MDC_IOS_OPERATOR_PROJECT === project);
    for (const variable of ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"] as const) {
      requireSafe(process.env[variable] === undefined || process.env[variable] === project);
    }
  }
  requireSafe((!retire || target) && (!capture || !target));
  let result: Awaited<ReturnType<typeof preflight>> | { status: "retired" | "captured" };
  const isolatedHome = emulator ? await mkdtemp(join(dirname(path), ".emulator-home-")) : undefined;
  try {
    if (isolatedHome) {
      // Some Admin SDK dependencies probe ADC/universe metadata even for the
      // insecure emulator. Isolate that discovery from the actual home and
      // strictly confine even a fallback metadata request to the same loopback.
      Object.assign(process.env, { HOME: isolatedHome, CLOUDSDK_CONFIG: isolatedHome,
        GOOGLE_CLOUD_PROJECT: project, GCLOUD_PROJECT: project, METADATA_SERVER_DETECTION: "none",
        GCE_METADATA_HOST: process.env.FIRESTORE_EMULATOR_HOST, GCE_METADATA_IP: process.env.FIRESTORE_EMULATOR_HOST });
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.FIREBASE_CONFIG;
    }
    const app = initializeApp({ projectId: project, ...(emulator ? {} : { credential: applicationDefault() }) }, "mdc-ipad-pilot-operator");
    try {
      const db = getFirestore(app);
      if (retire && target) {
        // Await Firestore's exact transaction and return only a terminal status.
        // This CLI never invokes the Auth dependency or the legacy recovery path.
        const store = new DeviceAccessStore(db, getAuth(app), { run: (_operation, action) => action() });
        await store.retireIosPilot(uid, target.deviceId, target.epoch, target.operationDigest);
        result = { status: "retired" };
      } else if (capture) {
        await publishCapture(path, approval, await captureExact(db, uid));
        result = { status: "captured" };
      } else result = await preflight(db, uid);
    } finally { await deleteApp(app); }
  } finally { if (isolatedHome) await rm(isolatedHome, { recursive: true, force: true }); }
  console.log(JSON.stringify(result));
  return result.status === "blocked" ? 2 : 0;
}

if (import.meta.main) {
  void main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => {
    console.error(REFUSED);
    process.exitCode = 1;
  });
}
