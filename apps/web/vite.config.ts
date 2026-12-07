import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { execFileSync } from "node:child_process";

function sourceBuild(): string {
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    return /^[a-f0-9]{40}$/.test(commit) ? commit : "dev";
  } catch {
    return "dev";
  }
}

export default defineConfig(async ({ command }) => {
  const fixturePlugins: Plugin[] = [];
  if (command === "serve") {
    const { deviceFixtureMiddleware } = await import("./e2e-device-api.js");
    fixturePlugins.push({ name: "synthetic-device-fixture", configureServer(server) { server.middlewares.use(deviceFixtureMiddleware()); } });
  }
  const uiBuild = sourceBuild();
  return {
    define: { __MDC_UI_BUILD__: JSON.stringify(uiBuild) },
    plugins: [react(), ...fixturePlugins, {
      name: "mdc-build-metadata",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "version.json", source: `${JSON.stringify({ uiBuild })}\n` });
      },
    }],
    build: {
      target: "es2022",
      sourcemap: false,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: "vendor-react", test: /\/node_modules\/(react|react-dom)\// },
              { name: "vendor-auth", test: /\/node_modules\/@auth0\/auth0-spa-js\// },
              { name: "vendor-firebase", test: /\/node_modules\/(firebase|@firebase)\// },
            ],
          },
        },
      },
      chunkSizeWarningLimit: 900,
    },
  };
});
