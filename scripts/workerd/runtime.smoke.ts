import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function pollUntilReady(url: string, maxAttempts = 30, intervalMs = 200): Promise<Response> {
  let lastError: unknown;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return res;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Server at ${url} failed to become ready: ${lastError}`);
}

async function stopProcess(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, 4000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve(child.exitCode);
    });
    try {
      child.kill(signal);
    } catch {
      clearTimeout(timer);
      resolve(child.exitCode);
    }
  });
}

test("standalone workerd boots, answers /healthz and /api/version, serves frontend, and performs restart smoke", async (t) => {
  const PORT = await allocatePort();
  const TEST_ORIGIN = `http://127.0.0.1:${PORT}`;
  const stateDir = mkdtempSync(join(tmpdir(), "workerd-test-state-"));
  const activeProcesses: ChildProcess[] = [];

  t.after(async () => {
    for (const proc of activeProcesses) {
      if (proc.exitCode === null) {
        await stopProcess(proc, "SIGTERM");
      }
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  function startServer(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
    const proc = spawn(process.execPath, args, { stdio: "pipe", env });
    activeProcesses.push(proc);
    return proc;
  }

  // 1. Initial Boot
  const child = startServer(
    [
      "scripts/workerd/serve.ts",
      `--port=${PORT}`,
      "--host=127.0.0.1",
      `--state-dir=${stateDir}`,
      `--public-base-url=${TEST_ORIGIN}`,
    ],
    {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      WORKERD_STATE_DIR: stateDir,
      PUBLIC_BASE_URL: TEST_ORIGIN,
    },
  );

  // 2. Liveness (/healthz) and readiness (/readyz) served by standalone ingress
  const healthRes = await pollUntilReady(`${TEST_ORIGIN}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("cache-control"), "no-store");
  assert.equal(await healthRes.text(), "ok");

  const healthPostRes = await fetch(`${TEST_ORIGIN}/healthz`, { method: "POST" });
  assert.equal(healthPostRes.status, 405);
  assert.equal(healthPostRes.headers.get("allow"), "GET, HEAD");

  const readyRes = await fetch(`${TEST_ORIGIN}/readyz`);
  assert.equal(readyRes.status, 200);
  assert.equal(readyRes.headers.get("cache-control"), "no-store");
  assert.equal(await readyRes.text(), "ok");

  // 3. Version endpoint (exercises CF_VERSION_METADATA + /assets-build-id)
  const versionRes = await fetch(`${TEST_ORIGIN}/api/version`);
  assert.equal(versionRes.status, 200);
  const versionBody = (await versionRes.json()) as { version: string | null; assets: string | null };
  assert.equal(versionBody.version, "standalone");
  assert.match(versionBody.assets ?? "", /^[0-9a-f]+$/);

  // 4. Frontend assets, MIME types, caching, and 404 vs SPA fallback
  const frontendRes = await fetch(`${TEST_ORIGIN}/`);
  assert.equal(frontendRes.status, 200);
  assert.equal(frontendRes.headers.get("cache-control"), "no-cache");
  const frontendHtml = await frontendRes.text();
  assert.match(frontendHtml, /<html|<!doctype html>/i);

  const swRes = await fetch(`${TEST_ORIGIN}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("cache-control"), "no-cache");
  assert.match(swRes.headers.get("content-type") ?? "", /text\/javascript/);

  const assetFiles = readdirSync("packages/workshop-frontend/dist/assets");
  const mjsFile = assetFiles.find((f) => f.endsWith(".mjs"));
  assert.ok(mjsFile, "built frontend contains a .mjs worker bundle");
  const mjsRes = await fetch(`${TEST_ORIGIN}/assets/${mjsFile}`);
  assert.equal(mjsRes.status, 200);
  assert.match(mjsRes.headers.get("content-type") ?? "", /text\/javascript/);
  assert.equal(mjsRes.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const missingAssetRes = await fetch(`${TEST_ORIGIN}/assets/does-not-exist.js`);
  assert.equal(missingAssetRes.status, 404);
  assert.equal(missingAssetRes.headers.get("cache-control"), "no-store");

  // 5. Frontend SPA fallback on unknown navigation route
  const spaRes = await fetch(`${TEST_ORIGIN}/some-random-spa-route`);
  assert.equal(spaRes.status, 200);
  const spaHtml = await spaRes.text();
  assert.match(spaHtml, /<html|<!doctype html>/i);

  // 6. Trigger initial API request (provisions blueprints in KV and R2)
  try {
    await fetch(`${TEST_ORIGIN}/api`);
  } catch {}

  await new Promise((r) => setTimeout(r, 1000));

  const doDir = join(stateDir, "durable-objects");
  const objDir = join(stateDir, "objects");
  assert.ok(existsSync(doDir), "durable-objects directory exists");
  assert.ok(existsSync(objDir), "objects directory exists");

  // 7. Verify clean signal forwarding and graceful shutdown
  const exitCode = await stopProcess(child, "SIGTERM");
  assert.ok(exitCode === 0 || exitCode === 143, `expected clean exit code on SIGTERM, got ${exitCode}`);

  // 8. Test Restart with SAME state directory
  const restartChild = startServer(
    [
      "scripts/workerd/serve.ts",
      `--port=${PORT}`,
      "--host=127.0.0.1",
      `--state-dir=${stateDir}`,
      `--public-base-url=${TEST_ORIGIN}`,
    ],
    {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      WORKERD_STATE_DIR: stateDir,
      PUBLIC_BASE_URL: TEST_ORIGIN,
    },
  );

  const restartHealth = await pollUntilReady(`${TEST_ORIGIN}/healthz`);
  assert.equal(restartHealth.status, 200);
  await stopProcess(restartChild, "SIGINT");

  // 9. Test Restore into a NEW state directory
  const restoredStateDir = mkdtempSync(join(tmpdir(), "workerd-restored-state-"));
  t.after(() => rmSync(restoredStateDir, { recursive: true, force: true }));

  cpSync(stateDir, restoredStateDir, { recursive: true });

  const restoredChild = startServer(
    [
      "scripts/workerd/serve.ts",
      `--port=${PORT}`,
      "--host=127.0.0.1",
      `--state-dir=${restoredStateDir}`,
      `--public-base-url=${TEST_ORIGIN}`,
    ],
    {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      WORKERD_STATE_DIR: restoredStateDir,
      PUBLIC_BASE_URL: TEST_ORIGIN,
    },
  );

  const restoredHealth = await pollUntilReady(`${TEST_ORIGIN}/healthz`);
  assert.equal(restoredHealth.status, 200);
  await stopProcess(restoredChild, "SIGTERM");
});
