import { WorkerEntrypoint } from "cloudflare:workers";

const READYZ_TIMEOUT_MS = 2500;

function plainResponse(body, status, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed() {
  return plainResponse("Method Not Allowed", 405, { Allow: "GET, HEAD" });
}

async function checkReadiness(env) {
  const signal = AbortSignal.timeout(READYZ_TIMEOUT_MS);
  try {
    // /api/version exercises router -> workshop-backend + frontend assets (/assets-build-id),
    // and URL_IDS.get exercises platform-services + PlatformStorage SQLite persistence.
    const [versionRes] = await Promise.all([
      env.ROUTER.fetch("http://readyz.internal/api/version", { signal }),
      env.URL_IDS.get("__readyz__"),
    ]);
    if (!versionRes.ok) {
      return plainResponse(`backend version check failed (${versionRes.status})`, 503);
    }
    const payload = await versionRes.json();
    if (!payload || typeof payload.version !== "string" || !payload.version
        || typeof payload.assets !== "string" || !payload.assets) {
      return plainResponse("backend version metadata incomplete", 503);
    }
    return plainResponse("ok", 200);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return plainResponse(`not ready: ${detail}`, 503);
  }
}

/**
 * Standalone workerd HTTP ingress wrapper. Serves Kubernetes liveness (/healthz) and readiness
 * (/readyz) without modifying upstream packages/router, and forwards all other traffic to ROUTER.
 */
export default class StandaloneIngress extends WorkerEntrypoint {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();
      return plainResponse(request.method === "HEAD" ? null : "ok", 200);
    }
    if (pathname === "/readyz") {
      if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();
      const res = await checkReadiness(this.env);
      return request.method === "HEAD"
        ? new Response(null, { status: res.status, headers: res.headers })
        : res;
    }
    return this.env.ROUTER.fetch(request);
  }
}
