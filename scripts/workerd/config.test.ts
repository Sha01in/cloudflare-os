import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { readDeployablePackages } from "../release/manifest-lib.ts";
import { GATEKEEPER_NAMES } from "./serve.ts";

const CONFIG = readFileSync("workerd/config.capnp", "utf8");
const PACKAGES = readDeployablePackages("packages");

// Pre-existing live PVC Durable Object uniqueKeys (from fg3697-b08d5830f363). Changing or
// dropping any of these orphans persisted customer SQLite state on the mounted EBS volume.
const HISTORICAL_UNIQUE_KEYS = [
  "cloudflare-os--gatekeeper-cloudflare--CloudflareObservabilityGatekeeper--v1",
  "cloudflare-os--gatekeeper-cloudflare--UserAccount--v1",
  "cloudflare-os--gatekeeper-confluence--ConfluenceContentGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-confluence--ConfluenceSiteGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-confluence--ConfluenceSpaceGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-confluence--UserAccount--v1",
  "cloudflare-os--gatekeeper-context--ContextCollectionDurableObject--v1",
  "cloudflare-os--gatekeeper-context--ContextGatekeeper--v1",
  "cloudflare-os--gatekeeper-context--LibraryRegistryDurableObject--v1",
  "cloudflare-os--gatekeeper-context--UserLibraryDurableObject--v1",
  "cloudflare-os--gatekeeper-email--EmailAddress--v1",
  "cloudflare-os--gatekeeper-email--EmailGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-email--UserAccount--v1",
  "cloudflare-os--gatekeeper-github--GitHubGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-github--UserAccount--v1",
  "cloudflare-os--gatekeeper-google--BigQueryGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-google--GmailGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-google--GoogleCalendarGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-google--GoogleDocGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-google--GoogleDriveGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-google--GoogleSheetsGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-google--UserAccount--v1",
  "cloudflare-os--gatekeeper-homeassistant--HomeAssistantGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-homeassistant--UserAccount--v1",
  "cloudflare-os--gatekeeper-linear--LinearGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-linear--UserAccount--v1",
  "cloudflare-os--gatekeeper-mcp--McpAccount--v1",
  "cloudflare-os--gatekeeper-mcp--McpGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-mcp-portal--McpAccount--v1",
  "cloudflare-os--gatekeeper-mcp-portal--McpGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-notion--NotionItemGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-notion--NotionWorkspaceGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-notion--UserAccount--v1",
  "cloudflare-os--gatekeeper-scheduler--ScheduleDriver--v1",
  "cloudflare-os--gatekeeper-scheduler--SchedulerGatekeeper--v1",
  "cloudflare-os--gatekeeper-slack--SlackConversationGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-slack--SlackThreadGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-slack--SlackWorkspaceGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-slack--UserAccount--v1",
  "cloudflare-os--gatekeeper-spotify--SpotifyGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-spotify--UserAccount--v1",
  "cloudflare-os--gatekeeper-supabase--SupabaseGatekeeperImpl--v1",
  "cloudflare-os--gatekeeper-supabase--UserAccount--v1",
  "cloudflare-os--gatekeeper-zoominfo--UserAccount--v1",
  "cloudflare-os--gatekeeper-zoominfo--ZoomInfoGatekeeperImpl--v1",
  "cloudflare-os--platform-services--PlatformStorage--v1",
  "cloudflare-os--workshop-backend--AdminSettings--v1",
  "cloudflare-os--workshop-backend--OverseerDurableObject--v1",
  "cloudflare-os--workshop-backend--PendingLogin--v1",
  "cloudflare-os--workshop-backend--UserDirectoryDurableObject--v1",
  "cloudflare-os--workshop-backend--UserDurableObject--v1",
];

// Hosted-only upstream bindings intentionally omitted in standalone workerd.
const OMITTED_HOSTED_BINDINGS: Record<string, Set<string>> = {
  "gatekeeper-google": new Set(["AI"]),
  "gatekeeper-microsoft": new Set(["AI"]),
  "pdf-renderer": new Set(["BROWSER"]),
  "workshop-backend": new Set(["BROWSER"]),
};

function capnpConstantName(packageName: string): string {
  return packageName.replace(/-([a-z0-9])/g, (_match, character: string) =>
    character.toUpperCase()) + "Modules";
}

function serviceBlock(serviceName: string): string {
  const marker = `    (name = "${serviceName}",`;
  const start = CONFIG.indexOf(marker);
  assert.notEqual(start, -1, `missing service ${serviceName}`);
  const nextService = CONFIG.indexOf("\n    (name = \"", start + marker.length);
  const end = nextService < 0 ? CONFIG.indexOf("\n  ],", start) : nextService;
  assert.notEqual(end, -1, `unterminated service ${serviceName}`);
  return CONFIG.slice(start, end);
}

function bindingName(packageName: string): string {
  return `GATEKEEPER_${packageName.slice("gatekeeper-".length).toUpperCase().replaceAll("-", "_")}`;
}

test("the raw config includes every deployable Worker bundle", () => {
  for (const pkg of PACKAGES) {
    assert.match(
      serviceBlock(pkg.name),
      new RegExp(`modules = Bundles\\.${capnpConstantName(pkg.name)}`),
      pkg.name,
    );
  }
});

test("the raw config preserves every Worker's compatibility settings", () => {
  for (const pkg of PACKAGES) {
    const block = serviceBlock(pkg.name);
    assert.ok(
      block.includes(`compatibilityDate = "${pkg.config.compatibility_date}"`),
      `${pkg.name} compatibility date`,
    );
    const rawFlags = block.match(/compatibilityFlags = \[([\s\S]*?)\]/)?.[1] ?? "";
    const flags = [...rawFlags.matchAll(/"([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(flags, pkg.config.compatibility_flags ?? [], `${pkg.name} compatibility flags`);
  }
});

test("every migrated SQLite Durable Object has stable local storage", () => {
  const uniqueKeys: string[] = [];
  for (const pkg of PACKAGES) {
    const block = serviceBlock(pkg.name);
    const expectedClasses = (pkg.config.migrations ?? [])
      .flatMap(migration => migration.new_sqlite_classes ?? []);
    const declarations = [...block.matchAll(
      /\(className = "([^"]+)",[\s\S]*?uniqueKey = "([^"]+)",\s*enableSql = true\)/g,
    )];
    assert.deepEqual(
      declarations.map(match => match[1]),
      expectedClasses,
      `${pkg.name} Durable Object classes`,
    );
    for (const match of declarations) {
      const expectedKey = `cloudflare-os--${pkg.name}--${match[1]}--v1`;
      assert.equal(match[2], expectedKey, `${pkg.name}.${match[1]} stable uniqueKey`);
    }
    uniqueKeys.push(...declarations.map(match => match[2]));
    if (expectedClasses.length > 0) {
      assert.match(block, /durableObjectStorage = \(localDisk = "durable-object-storage"\)/);
    }
  }

  const platform = serviceBlock("platform-services");
  const platformKey = platform.match(/uniqueKey = "([^"]+)"/)?.[1];
  assert.equal(
    platformKey,
    "cloudflare-os--platform-services--PlatformStorage--v1",
    "platform metadata Durable Object has a stable unique key",
  );
  uniqueKeys.push(platformKey);
  const keySet = new Set(uniqueKeys);
  assert.equal(keySet.size, uniqueKeys.length, "Durable Object keys are unique");
  for (const key of uniqueKeys) {
    assert.match(key, /^[A-Za-z0-9._-]+$/, `portable uniqueKey: ${key}`);
  }
  for (const historicalKey of HISTORICAL_UNIQUE_KEYS) {
    assert.ok(keySet.has(historicalKey), `historical live PVC uniqueKey preserved: ${historicalKey}`);
  }
});

test("every upstream package binding is represented in workerd/config.capnp", () => {
  for (const pkg of PACKAGES) {
    const block = serviceBlock(pkg.name);
    const omitted = OMITTED_HOSTED_BINDINGS[pkg.name] ?? new Set<string>();
    const cfg = pkg.config as Record<string, unknown>;
    const expectedNames: string[] = [];

    for (const kv of (cfg.kv_namespaces as Array<{ binding: string }> | undefined) ?? []) {
      expectedNames.push(kv.binding);
    }
    for (const r2 of (cfg.r2_buckets as Array<{ binding: string }> | undefined) ?? []) {
      expectedNames.push(r2.binding);
    }
    for (const svc of (cfg.services as Array<{ binding: string }> | undefined) ?? []) {
      expectedNames.push(svc.binding);
    }
    for (const loader of (cfg.worker_loaders as Array<{ binding: string }> | undefined) ?? []) {
      expectedNames.push(loader.binding);
    }
    if (cfg.version_metadata && typeof (cfg.version_metadata as { binding?: string }).binding === "string") {
      expectedNames.push((cfg.version_metadata as { binding: string }).binding);
    }
    if (cfg.ai && typeof (cfg.ai as { binding?: string }).binding === "string") {
      expectedNames.push((cfg.ai as { binding: string }).binding);
    }
    if (cfg.browser && typeof (cfg.browser as { binding?: string }).binding === "string") {
      expectedNames.push((cfg.browser as { binding: string }).binding);
    }
    const doBindings = ((cfg.durable_objects as { bindings?: Array<{ name: string }> } | undefined)?.bindings) ?? [];
    for (const dob of doBindings) {
      expectedNames.push(dob.name);
    }

    for (const name of expectedNames) {
      if (omitted.has(name)) continue;
      assert.match(
        block,
        new RegExp(`name = "${name}"`),
        `${pkg.name} missing standalone binding "${name}"`,
      );
    }
  }
});

test("serve.ts GATEKEEPER_NAMES matches deployable gatekeeper packages 1:1", () => {
  const expected = PACKAGES
    .filter(pkg => pkg.name.startsWith("gatekeeper-"))
    .map(pkg => pkg.name.slice("gatekeeper-".length))
    .toSorted();
  assert.deepEqual(GATEKEEPER_NAMES.toSorted(), expected);
});

test("standalone ingress fronts HTTP socket without patching upstream router", () => {
  assert.match(CONFIG, /sockets = \[\s*\(name = "http", address = "\*:8787", http = \(\), service = "ingress"\)/);
  const ingress = serviceBlock("ingress");
  assert.match(ingress, /esModule = embed "ingress\.js"/);
  assert.match(ingress, /\(name = "ROUTER", service = "router"\)/);
  assert.match(ingress, /name = "URL_IDS"/);
  const routerSource = readFileSync("packages/router/src/index.ts", "utf8");
  assert.doesNotMatch(routerSource, /\/healthz/);
});

test("Dockerfile and pnpm-workspace.yaml pin the same workerd version", () => {
  const workspaceYaml = readFileSync("pnpm-workspace.yaml", "utf8");
  const dockerfile = readFileSync("deploy/k8s/Dockerfile", "utf8");
  const workspacePin = workspaceYaml.match(/workerd:\s*([0-9]+\.[0-9]+\.[0-9]+)/)?.[1];
  const dockerPin = dockerfile.match(/workerd@([0-9]+\.[0-9]+\.[0-9]+)/)?.[1];
  assert.ok(workspacePin, "pnpm-workspace.yaml pins workerd");
  assert.ok(dockerPin, "deploy/k8s/Dockerfile pins workerd");
  assert.equal(dockerPin, workspacePin, "Dockerfile workerd version matches pnpm-workspace.yaml");
});

test("router and backend both receive every gatekeeper", () => {
  const router = serviceBlock("router");
  const backend = serviceBlock("workshop-backend");
  for (const pkg of PACKAGES.filter(candidate => candidate.name.startsWith("gatekeeper-"))) {
    const name = bindingName(pkg.name);
    assert.ok(
      router.includes(`(name = "${name}", service = "${pkg.name}")`),
      `router binding for ${pkg.name}`,
    );
    assert.match(
      backend,
      new RegExp(
        `name = "${name}"[\\s\\S]*?name = "${pkg.name}", entrypoint = "GatekeeperVendor"`,
      ),
      `backend vendor binding for ${pkg.name}`,
    );
  }
});

test("hosted platform bindings are local JSRPC services", () => {
  const backend = serviceBlock("workshop-backend");
  for (const [binding, entrypoint] of [
    ["BLUEPRINTS", "KvNamespace"],
    ["AVATARS", "KvNamespace"],
    ["URL_IDS", "KvNamespace"],
    ["BLUEPRINT_CONTENT", "R2Bucket"],
    ["FEEDBACK_IMAGES", "R2Bucket"],
    ["WORKERS_AI", "WorkersAi"],
  ]) {
    assert.match(
      backend,
      new RegExp(
        `name = "${binding}"[\\s\\S]*?name = "platform-services", entrypoint = "${entrypoint}"`,
      ),
    );
  }
  assert.match(
    serviceBlock("gatekeeper-context"),
    /name = "CONTEXT_COLLECTIONS"[\s\S]*?entrypoint = "KvNamespace"/,
  );
  assert.match(
    serviceBlock("gatekeeper-google"),
    /name = "PDF_RENDERER"[\s\S]*?name = "pdf-renderer", entrypoint = "PdfRenderer"/,
  );
  assert.doesNotMatch(CONFIG, /\b(?:kvNamespace|r2Bucket)\s*=/);
});

test("workshop-backend declares configurable PUBLIC_BASE_URL, auth, and shared provider bindings", () => {
  const backend = serviceBlock("workshop-backend");
  assert.match(backend, /\(name = "PUBLIC_BASE_URL", fromEnvironment = "PUBLIC_BASE_URL"\)/);
  assert.match(backend, /\(name = "AUTH_GATEKEEPERS", fromEnvironment = "AUTH_GATEKEEPERS"\)/);
  assert.match(backend, /\(name = "DISABLE_PASSWORD_AUTH", fromEnvironment = "DISABLE_PASSWORD_AUTH"\)/);
  assert.match(backend, /\(name = "ADMINS", fromEnvironment = "ADMINS"\)/);
  assert.match(backend, /\(name = "SUPER_ADMINS", fromEnvironment = "SUPER_ADMINS"\)/);
  assert.match(backend, /\(name = "CF_AI_GATEWAY", fromEnvironment = "CF_AI_GATEWAY"\)/);
  assert.match(backend, /\(name = "CF_AI_GATEWAY_PROVIDERS", fromEnvironment = "CF_AI_GATEWAY_PROVIDERS"\)/);
  assert.match(backend, /\(name = "CF_AI_GATEWAY_ACCOUNT_ID", fromEnvironment = "CF_AI_GATEWAY_ACCOUNT_ID"\)/);
  assert.match(backend, /\(name = "CF_AI_GATEWAY_API_TOKEN", fromEnvironment = "CF_AI_GATEWAY_API_TOKEN"\)/);
  assert.match(backend, /\(name = "CF_AI_GATEWAY_USE_BINDING", fromEnvironment = "CF_AI_GATEWAY_USE_BINDING"\)/);
  assert.match(backend, /\(name = "CF_VERSION_METADATA", json = /);
  assert.match(backend, /\(name = "LOADER", workerLoader = \(id = "cloudflare-os-gadgets"\)\)/);
});

test("gatekeepers configure credentials and base URLs via environment variables", () => {
  const google = serviceBlock("gatekeeper-google");
  assert.match(google, /\(name = "BASE_URL", fromEnvironment = "GATEKEEPER_GOOGLE_BASE_URL"\)/);
  assert.match(google, /\(name = "CLIENT_ID", fromEnvironment = "GOOGLE_CLIENT_ID"\)/);
  assert.match(google, /\(name = "CLIENT_SECRET", fromEnvironment = "GOOGLE_CLIENT_SECRET"\)/);

  const github = serviceBlock("gatekeeper-github");
  assert.match(github, /\(name = "BASE_URL", fromEnvironment = "GATEKEEPER_GITHUB_BASE_URL"\)/);
  assert.match(github, /\(name = "CLIENT_ID", fromEnvironment = "GITHUB_CLIENT_ID"\)/);
  assert.match(github, /\(name = "CLIENT_SECRET", fromEnvironment = "GITHUB_CLIENT_SECRET"\)/);
});

test("serve script enables the Worker Loader and configures directories", () => {
  const rootPackage = JSON.parse(readFileSync(join("package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.match(rootPackage.scripts["workerd:serve"], /node scripts\/workerd\/serve\.ts/);
  const serveScript = readFileSync("scripts/workerd/serve.ts", "utf8");
  assert.match(serveScript, /--experimental/);
  assert.match(serveScript, /durable-object-storage=/);
  assert.match(serveScript, /object-storage=/);
  assert.match(serveScript, /WORKERD_BIN/);
});
