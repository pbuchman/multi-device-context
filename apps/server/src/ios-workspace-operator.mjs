import { applicationDefault, deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { readPrivateJSON, checkPrivateDirectory } from "../../../scripts/runtime/config.mjs";
import { dirname } from "node:path";
import { isIosWorkspaceOwner, setIosWorkspaceApproval } from "./ios-workspace.ts";

async function main([action, approvalPath, ...extra]) {
  if (!["approve", "revoke", "status"].includes(action) || !approvalPath || extra.length) throw new Error();
  await checkPrivateDirectory(dirname(approvalPath));
  const approval = await readPrivateJSON(approvalPath, 1024);
  if (!approval || Object.keys(approval).length !== 3) throw new Error();
  const { project, uid, deviceId } = approval;
  if (typeof project !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
      !isIosWorkspaceOwner(uid) ||
      typeof deviceId !== "string" || project.startsWith("demo-") ||
      process.env.MDC_IOS_OPERATOR_PROJECT !== project || process.env.FIRESTORE_EMULATOR_HOST !== undefined ||
      ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"].some(name => process.env[name] !== undefined && process.env[name] !== project)) {
    throw new Error();
  }
  const app = initializeApp({ projectId: project, credential: applicationDefault() }, "mdc-ipad-workspace-operator");
  try {
    const status = await setIosWorkspaceApproval(getFirestore(app), { uid, deviceId }, action);
    console.log(JSON.stringify({ status }));
  } finally { await deleteApp(app); }
}

if (import.meta.main) {
  void main(process.argv.slice(2)).catch(() => {
    console.error('{"status":"refused"}');
    process.exitCode = 1;
  });
}
