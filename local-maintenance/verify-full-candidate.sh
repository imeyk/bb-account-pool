#!/bin/bash
set -euo pipefail
export HOME=/tmp/candidate-home
export COREPACK_HOME=/tmp/corepack
export VITEST_MAX_WORKERS=2
export npm_config_jobs=2
mkdir -p "$HOME" /tmp/bb-candidate
cd /tmp/bb-candidate
tar xf -
corepack enable pnpm
pnpm --filter bb-app... --filter bb-plugin-account-pool... --filter bb-plugin-provider-codex... install --frozen-lockfile --child-concurrency=2
pnpm exec turbo run build --filter=bb-app --concurrency=2
pnpm exec turbo run typecheck --filter=@bb/server --filter=@bb/host-daemon --filter=@bb/agent-runtime --filter=bb-plugin-account-pool --filter=bb-plugin-provider-codex --concurrency=2
pnpm exec turbo run test --only --filter=@bb/server --concurrency=2 -- test/system/general-settings.test.ts test/providers/provider-model-catalog-store.test.ts src/services/hosts/host-environment-sync.test.ts --maxWorkers=2
pnpm exec turbo run test --only --filter=@bb/agent-runtime --concurrency=2 -- src/provider-registry.test.ts --maxWorkers=2
pnpm exec turbo run test --only --filter=bb-plugin-provider-codex --concurrency=2 -- src/ai-service.test.ts src/ai-service-deadline.test.ts src/ai/chatgpt-client.test.ts src/bridge/bridge.model-list.test.ts --maxWorkers=2
pnpm exec turbo run test --only --filter=bb-plugin-account-pool --concurrency=2 -- --maxWorkers=2 --reporter=json --outputFile=/tmp/pool-tests.json
node --input-type=module -e '
import fs from "node:fs";
const r = JSON.parse(fs.readFileSync("/tmp/pool-tests.json", "utf8"));
if (r.success !== true || r.numTotalTests < 489 || r.numFailedTests !== 0 || r.numPendingTests !== 0)
  throw Error("Incomplete pool test run");
'
mkdir /tmp/standalone
cp packages/bb-app/package.json /tmp/standalone/
cp -a packages/bb-app/server packages/bb-app/host-daemon packages/bb-app/app packages/bb-app/dist /tmp/standalone/
mkdir /tmp/standalone/scripts
cp packages/bb-app/scripts/smoke-boot.mjs /tmp/standalone/scripts/
cd /tmp/standalone
npm install --omit=dev --no-audit --no-fund
tar -czf /output/bb-app.tar.gz -C /tmp/standalone .
mkdir /tmp/unpacked
tar -xzf /output/bb-app.tar.gz -C /tmp/unpacked
cd /tmp/unpacked
node --input-type=module -e '
import { createRequire } from "node:module";
const require = createRequire(process.cwd() + "/package.json");
const Database = require("better-sqlite3");
const db = new Database(":memory:");
if (db.prepare("SELECT 1 AS n").get().n !== 1) throw Error("SQLite");
db.close();
const pty = require("node-pty").spawn("/bin/sh", ["-c", "printf native-ok"], {env:process.env});
await new Promise((resolve, reject) => {
  let output = "";
  const timer = setTimeout(() => { pty.kill(); reject(Error("pty timeout")); }, 5000);
  pty.onData(data => output += data);
  pty.onExit(({exitCode}) => { clearTimeout(timer); exitCode === 0 && output.includes("native-ok") ? resolve() : reject(Error("pty failed")); });
});
const watcher = require("@parcel/watcher");
const sub = await watcher.subscribe(process.cwd(), () => {});
await sub.unsubscribe();
const native = require("fs-native-extensions");
if (typeof native !== "object") throw Error("fs-native-extensions");
'
node scripts/smoke-boot.mjs
node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
const read = p => JSON.parse(fs.readFileSync(p, "utf8"));
const pkg = read("package.json");
if (pkg.version !== process.env.BB_RELEASE_VERSION) throw Error("BB package version mismatch");
const pool = "server/dist/builtin-plugins/account-pool";
const plugin = read(pool + "/package.json");
if (plugin.version !== "0.1.5" || plugin.bb.name !== "Account Pooler (Fork)") throw Error("Pool version/name mismatch");
for (const entry of ["server", "app"]) {
  const meta = read(pool + "/dist/" + entry + ".meta.json");
  if (meta.pluginId !== "account-pool" || meta.builtWith.bbVersion !== pkg.version || !fs.statSync(path.join(pool, plugin.bb[entry])).isFile()) throw Error("Pool artifact metadata mismatch");
}
function files(dir) {
  return fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : [p];
  });
}
function contains(dir, word) {
  return files(dir).some(p => /\.(m?js)$/.test(p) && fs.readFileSync(p, "utf8").includes(word));
}
if (!fs.readFileSync("server/dist/start-server.js", "utf8").includes("omitProviderClientBranding") || !contains("server/dist/builtin-plugins/provider-codex", "omitProviderClientBranding") || !contains("host-daemon/dist", "omitProviderClientBranding")) throw Error("Branding missing from core/provider artifacts");
function digest(dir) {
  const h = crypto.createHash("sha256");
  for (const p of files(dir).sort()) {
    h.update(path.relative(dir, p)); h.update(Buffer.from([0]));
    h.update(crypto.createHash("sha256").update(fs.readFileSync(p)).digest());
  }
  return h.digest("hex");
}
const runtimeSha256 = Object.fromEntries(["server", "host-daemon", "app", "dist"].map(d => [d, digest(d)]));
const poolResults = read("/tmp/pool-tests.json");
fs.writeFileSync("/output/build-result.json", JSON.stringify({bbVersion:pkg.version, pluginVersion:plugin.version, runtimeSha256, checks:{build:true, typecheck:true, tests:true, fullBuild:true, coreTests:true, poolTests:true, poolTestCount:poolResults.numTotalTests, bootSmoke:true, nativeDependencies:true, brandingArtifacts:true, artifactVerified:true}}));
'
sha256sum /output/bb-app.tar.gz > /output/bb-app.tar.gz.sha256
