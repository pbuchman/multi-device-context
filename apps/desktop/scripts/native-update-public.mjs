import assert from "node:assert/strict";
import { compareUpdateVersions, selectUpdateArtifact } from "@mdc/contracts";
import { downloadVerifiedArtifact, fetchUpdateCatalog } from "../src/update-files.ts";

export function assertPublicUpgradeJob(env) {
  assert.equal(env.GITHUB_REPOSITORY, "pbuchman/multi-device-context");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(env.MDC_REQUIRE_HOSTED_UI, "true", "Public upgrades require the hosted UI check");
  assert.equal(compareUpdateVersions(env.MDC_PREVIOUS_PREVIEW_VERSION, env.MDC_NATIVE_UPDATE_B_VERSION), -1,
    "The public Preview must be older than B");
}

// Reuse the production catalog, redirect, size and digest checks. No operator-
// supplied URL or local installer can substitute for the live Preview.
export async function downloadPublicPreview(version, platform, directory, fetcher = fetch) {
  assert(["darwin", "win32"].includes(platform));
  const anonymous = (url, options) => fetcher(url, { ...options, credentials: "omit" });
  const catalog = await fetchUpdateCatalog(anonymous);
  assert.equal(catalog.version, version, "The public Preview differs from the requested predecessor");
  const artifact = selectUpdateArtifact(catalog, platform);
  const { path } = await downloadVerifiedArtifact(artifact, directory, anonymous);
  return { path, artifact, commit: catalog.commit };
}
