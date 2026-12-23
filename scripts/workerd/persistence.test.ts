import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findWorkerdBinary } from "./serve.ts";

const WORKERD_BIN = findWorkerdBinary();
const PORT = 8797;
const TEST_URL = `http://127.0.0.1:${PORT}`;

const HARNESS_JS = `
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/kv-put') {
      const body = await req.text();
      await env.KV.put('test-key', body);
      return new Response('kv-ok');
    }
    if (url.pathname === '/kv-get') {
      const val = await env.KV.get('test-key');
      return new Response(val ?? 'null');
    }
    if (url.pathname === '/r2-put') {
      const key = url.searchParams.get('key') || 'test-doc';
      const body = await req.text();
      await env.R2.put(key, body, { httpMetadata: { contentType: 'text/plain' } });
      return new Response('r2-ok');
    }
    if (url.pathname === '/r2-get') {
      const obj = await env.R2.get('test-doc');
      if (!obj) return new Response('null');
      const text = await new Response(obj.body).text();
      const bufText = new TextDecoder().decode(await obj.arrayBuffer());
      const helperText = await obj.text();
      const shaHex = obj.checksums?.sha256
        ? [...new Uint8Array(obj.checksums.sha256)].map(b => b.toString(16).padStart(2, '0')).join('')
        : null;
      return Response.json({
        text,
        bufText,
        helperText,
        shaHex,
        etag: obj.etag,
        contentType: obj.httpMetadata?.contentType,
      });
    }
    if (url.pathname === '/r2-head') {
      const obj = await env.R2.head('test-doc');
      const shaHex = obj?.checksums?.sha256
        ? [...new Uint8Array(obj.checksums.sha256)].map(b => b.toString(16).padStart(2, '0')).join('')
        : null;
      return Response.json(obj ? {
        key: obj.key,
        size: obj.size,
        shaHex,
        etag: obj.etag,
        contentType: obj.httpMetadata?.contentType,
      } : null);
    }
    if (url.pathname === '/r2-list') {
      const prefix = url.searchParams.get('prefix') || undefined;
      const page = await env.R2.list({ prefix });
      return Response.json({ keys: page.objects.map(o => o.key), truncated: page.truncated });
    }
    if (url.pathname === '/ai-fetch') {
      const res = await env.AI.fetch('http://ai.invalid');
      return new Response(await res.text(), { status: res.status });
    }
    if (url.pathname === '/ai-websearch') {
      try {
        await env.AI.websearch({ query: 'test' });
        return new Response('unexpected-success');
      } catch (err) {
        return new Response(err.message, { status: 501 });
      }
    }
    if (url.pathname === '/ai-markdown-array') {
      const out = await env.AI.toMarkdown([
        { name: 'a.html', blob: new Blob(['<p>hi</p>'], { type: 'text/html' }) },
        { name: 'b.bin', blob: new Blob(['x'], { type: 'application/octet-stream' }) },
      ]);
      return Response.json(out);
    }
    if (url.pathname === '/ai-gateway-log') {
      try {
        await env.AI.gateway().getLog('test');
        return new Response('unexpected-success');
      } catch (err) {
        return new Response(err.message, { status: 500 });
      }
    }
    return new Response('not found', { status: 404 });
  }
};
`;

function writeTestConfig(targetDir: string, stateDir: string): string {
  const capnpPath = join(targetDir, "test.capnp");
  copyFileSync(join(process.cwd(), "workerd", "platform-services.js"), join(targetDir, "platform-services.js"));
  writeFileSync(join(targetDir, "harness.js"), HARNESS_JS);

  const capnpContent = `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "durable-object-storage",
      disk = (path = "${join(stateDir, "durable-objects")}", writable = true)),
    (name = "object-storage",
      disk = (path = "${join(stateDir, "objects")}", writable = true)),

    (name = "platform-services",
      worker = (
        modules = [
          (name = "platform-services.js", esModule = embed "platform-services.js")
        ],
        compatibilityDate = "2026-09-04",
        compatibilityFlags = ["allow_irrevocable_stub_storage"],
        bindings = [
          (name = "DATA", service = "object-storage")
        ],
        durableObjectNamespaces = [
          (className = "PlatformStorage",
            uniqueKey = "test--platform-services--PlatformStorage--v1",
            enableSql = true)
        ],
        durableObjectStorage = (localDisk = "durable-object-storage")
      )),

    (name = "test-harness",
      worker = (
        modules = [
          (name = "harness.js", esModule = embed "harness.js")
        ],
        compatibilityDate = "2026-09-04",
        bindings = [
          (name = "KV",
            service = (name = "platform-services", entrypoint = "KvNamespace",
              props = (json = "{\\"namespace\\":\\"test-ns\\"}"))),
          (name = "R2",
            service = (name = "platform-services", entrypoint = "R2Bucket",
              props = (json = "{\\"namespace\\":\\"test-bucket\\"}"))),
          (name = "AI",
            service = (name = "platform-services", entrypoint = "WorkersAi"))
        ]
      ))
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${PORT}", http = (), service = "test-harness")
  ]
);
`;

  writeFileSync(capnpPath, capnpContent);
  return capnpPath;
}

async function pollUntilReady(url: string, maxAttempts = 30, intervalMs = 150): Promise<Response> {
  let lastError: unknown;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(url);
      if (res.status !== 502 && res.status !== 503) return res;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Server at ${url} failed to become ready: ${lastError}`);
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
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
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

test("platform-services KV/R2 persistence, head/list, restart preservation, restore, and unsupported operation handling", async (t) => {
  const testDir = mkdtempSync(join(tmpdir(), "workerd-persistence-test-"));
  const stateDir = join(testDir, "state");
  const doDir = join(stateDir, "durable-objects");
  const objDir = join(stateDir, "objects");

  mkdirSync(doDir, { recursive: true });
  mkdirSync(objDir, { recursive: true });

  const configPath = writeTestConfig(testDir, stateDir);

  const activeProcesses: ChildProcess[] = [];
  t.after(async () => {
    for (const proc of activeProcesses) {
      if (proc.exitCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  function startInstance(cfg: string): ChildProcess {
    const child = spawn(WORKERD_BIN, ["serve", "--experimental", cfg], {
      stdio: "pipe",
    });
    activeProcesses.push(child);
    return child;
  }

  let currentChild: ChildProcess | null = startInstance(configPath);
  await pollUntilReady(`${TEST_URL}/kv-get`);

  // KV put & get
  const kvPutRes = await fetch(`${TEST_URL}/kv-put`, { method: "POST", body: "hello-workerd-kv" });
  assert.equal(kvPutRes.status, 200);
  assert.equal(await kvPutRes.text(), "kv-ok");

  const kvGetRes = await fetch(`${TEST_URL}/kv-get`);
  assert.equal(await kvGetRes.text(), "hello-workerd-kv");

  // R2 put, get, head, and prefix list
  const r2PutRes = await fetch(`${TEST_URL}/r2-put`, { method: "POST", body: "hello-workerd-r2-document" });
  assert.equal(r2PutRes.status, 200);
  assert.equal(await r2PutRes.text(), "r2-ok");
  await fetch(`${TEST_URL}/r2-put?key=bp/v1`, { method: "POST", body: "archive-1" });
  await fetch(`${TEST_URL}/r2-put?key=bp/v2`, { method: "POST", body: "archive-2" });

  const r2GetRes = await fetch(`${TEST_URL}/r2-get`);
  assert.equal(r2GetRes.status, 200);
  const r2Data = (await r2GetRes.json()) as {
    text: string;
    bufText: string;
    helperText: string;
    shaHex: string | null;
    etag: string;
    contentType: string;
  };
  assert.equal(r2Data.text, "hello-workerd-r2-document");
  assert.equal(r2Data.bufText, "hello-workerd-r2-document");
  assert.equal(r2Data.helperText, "hello-workerd-r2-document");
  assert.equal(r2Data.shaHex, r2Data.etag);
  assert.match(r2Data.shaHex ?? "", /^[0-9a-f]{64}$/);
  assert.equal(r2Data.contentType, "text/plain");

  const r2HeadRes = await fetch(`${TEST_URL}/r2-head`);
  const r2Head = (await r2HeadRes.json()) as {
    key: string;
    size: number;
    shaHex: string | null;
    etag: string;
    contentType: string;
  };
  assert.deepEqual(r2Head, {
    key: "test-doc",
    size: "hello-workerd-r2-document".length,
    shaHex: r2Data.etag,
    etag: r2Data.etag,
    contentType: "text/plain",
  });

  const r2ListRes = await fetch(`${TEST_URL}/r2-list?prefix=bp/`);
  assert.deepEqual(await r2ListRes.json(), {
    keys: ["bp/v1", "bp/v2"],
    truncated: false,
  });

  // Unsupported Workers AI operations + array toMarkdown
  const aiFetchRes = await fetch(`${TEST_URL}/ai-fetch`, { method: "POST" });
  assert.equal(aiFetchRes.status, 501);
  const aiFetchText = await aiFetchRes.text();
  assert.match(aiFetchText, /Configure a BYOK model/);

  const aiWebsearchRes = await fetch(`${TEST_URL}/ai-websearch`, { method: "POST" });
  assert.equal(aiWebsearchRes.status, 501);
  assert.match(await aiWebsearchRes.text(), /unavailable in standalone workerd/);

  const aiMdRes = await fetch(`${TEST_URL}/ai-markdown-array`, { method: "POST" });
  assert.equal(aiMdRes.status, 200);
  const aiMd = (await aiMdRes.json()) as Array<{ name: string; format: string; data?: string }>;
  assert.equal(aiMd.length, 2);
  assert.equal(aiMd[0]?.format, "markdown");
  assert.equal(aiMd[0]?.data, "<p>hi</p>");
  assert.equal(aiMd[1]?.format, "error");

  const aiGatewayRes = await fetch(`${TEST_URL}/ai-gateway-log`, { method: "POST" });
  assert.equal(aiGatewayRes.status, 500);
  const aiGatewayText = await aiGatewayRes.text();
  assert.match(aiGatewayText, /AI Gateway accounting and cost logging are not supported/);

  // Verify files exist on disk in stateDir
  assert.ok(existsSync(doDir), "durable-objects storage dir exists");
  assert.ok(existsSync(objDir), "objects storage dir exists");
  assert.ok(readdirSync(doDir).length > 0, "Durable Object SQLite files written");
  assert.ok(readdirSync(objDir).length > 0, "Object storage files written");

  // Stop & restart with SAME state directory
  await stopProcess(currentChild);
  currentChild = null;

  currentChild = startInstance(configPath);
  await pollUntilReady(`${TEST_URL}/kv-get`);

  const restartedKvGet = await fetch(`${TEST_URL}/kv-get`);
  assert.equal(await restartedKvGet.text(), "hello-workerd-kv");

  const restartedR2Get = await fetch(`${TEST_URL}/r2-get`);
  const restartedR2Data = (await restartedR2Get.json()) as { text: string };
  assert.equal(restartedR2Data.text, "hello-workerd-r2-document");

  await stopProcess(currentChild);
  currentChild = null;

  // Restore into a fresh state directory
  const restoredStateDir = join(testDir, "restored-state");
  cpSync(stateDir, restoredStateDir, { recursive: true });

  const restoredConfigDir = join(testDir, "restored-config");
  mkdirSync(restoredConfigDir, { recursive: true });
  const restoredConfigPath = writeTestConfig(restoredConfigDir, restoredStateDir);

  currentChild = startInstance(restoredConfigPath);
  await pollUntilReady(`${TEST_URL}/kv-get`);

  const restoredKvGet = await fetch(`${TEST_URL}/kv-get`);
  assert.equal(await restoredKvGet.text(), "hello-workerd-kv");

  const restoredR2Get = await fetch(`${TEST_URL}/r2-get`);
  const restoredR2Data = (await restoredR2Get.json()) as { text: string };
  assert.equal(restoredR2Data.text, "hello-workerd-r2-document");

  await stopProcess(currentChild);
  currentChild = null;
});
