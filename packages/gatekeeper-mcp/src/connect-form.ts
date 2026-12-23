// The one page this gatekeeper serves that asks the user something: which MCP server to connect.
// Lives here rather than in `@gadgets/mcp-shared/html` because the gateway connector, whose endpoint
// is a deployment setting, has no equivalent page.

import { escapeHtml, PAGE_STYLE } from "@gadgets/mcp-shared/html";

// Form controls, on top of the palette and page frame every connect page shares.
const FORM_STYLE = `
  label { display: block; font-size: 14px; font-weight: 600; color: var(--strong); margin: 0 0 6px; }
  p.hint { margin: 6px 0 0; font-size: 13px; color: var(--subtle); }

  input[type=url] { width: 100%; box-sizing: border-box; padding: 9px 11px; font: inherit;
                    background: var(--control); color: var(--text);
                    border: 1px solid var(--line); border-radius: 8px; }
  input[type=url]::placeholder { color: var(--subtle); }
  input[type=url]:focus { outline: 0; border-color: var(--brand);
                          box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand) 22%, transparent); }

  button { width: 100%; margin-top: 20px; padding: 10px; border: 0; border-radius: 8px;
           background: var(--contrast); color: var(--on-contrast); font: inherit; font-weight: 600;
           cursor: pointer; }
  button:hover { opacity: .9; }

  .curated-list { display: flex; flex-direction: column; gap: 10px; margin: 18px 0 20px; }
  .curated-heading { font-size: 12px; font-weight: 600; letter-spacing: .04em;
                     text-transform: uppercase; color: var(--subtle); margin: 0 0 8px; }
  .curated-form { margin: 0; }
  button.curated { margin-top: 0; padding: 12px 14px; text-align: left;
                   display: flex; flex-direction: column; gap: 3px;
                   background: var(--control); color: var(--strong);
                   border: 1px solid var(--line); }
  button.curated:hover { border-color: var(--brand); opacity: 1; }
  .curated-name { font-size: 14px; font-weight: 600; color: var(--strong); }
  .curated-desc { font-size: 12px; font-weight: 400; color: var(--subtle); }
  .divider { display: flex; align-items: center; gap: 10px; margin: 18px 0 14px;
             font-size: 12px; color: var(--subtle); }
  .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--line); }
`;

export interface CuratedMcpServer {
  name: string;
  url: string;
  description?: string;
}

const MAX_CURATED_SERVERS = 10;

/**
 * Parses `MCP_CURATED_SERVERS` JSON into validated 1-click entries.
 * Malformed JSON or endpoints rejected by `validateUrl` are skipped fail-closed.
 */
export function parseCuratedMcpServers(
  raw: string | undefined,
  validateUrl: (url: string) => { ok: true; url: string } | { ok: false; reason: string },
): CuratedMcpServer[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const result: CuratedMcpServer[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (result.length >= MAX_CURATED_SERVERS) break;
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 80) : "";
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!name || !rawUrl) continue;
    const validated = validateUrl(rawUrl);
    if (!validated.ok || seen.has(validated.url)) continue;
    seen.add(validated.url);
    const description = typeof rec.description === "string" ? rec.description.trim().slice(0, 160) : "";
    result.push(description ? { name, url: validated.url, description } : { name, url: validated.url });
  }
  return result;
}

/** Renders the endpoint prompt shown when the user starts connecting. */
export function connectFormHtml(
  path: string,
  error?: string,
  curated: readonly CuratedMcpServer[] = [],
): string {
  const safePath = escapeHtml(path);
  const curatedHtml = curated.length > 0
    ? `<p class="curated-heading">Recommended</p>
  <div class="curated-list">
    ${curated.map(item => `<form class="curated-form" method="POST" action="${safePath}">
      <input type="hidden" name="url" value="${escapeHtml(item.url)}">
      <button type="submit" class="curated">
        <span class="curated-name">${escapeHtml(item.name)}</span>
        <span class="curated-desc">${escapeHtml(item.description ?? item.url)}</span>
      </button>
    </form>`).join("\n    ")}
  </div>
  <div class="divider">or connect another MCP server</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect an MCP server</title><style>${PAGE_STYLE}${FORM_STYLE}</style></head>
<body><main>
  <h1>Connect an MCP server</h1>
  <p class="sub">We will discover the server's tools and, if it requires authorization, take you
  through its sign-in.</p>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
  ${curatedHtml}
  <form method="POST" action="${safePath}">
    <label for="url">Server URL</label>
    <input id="url" type="url" name="url" placeholder="https://example.com/mcp" required${curated.length === 0 ? " autofocus" : ""}>
    <p class="hint">Only connect a server you trust. Its own annotations decide which of its tools
    run without asking you and which wait for your approval, and an annotation is only as
    trustworthy as the server that sent it.</p>
    <button type="submit">Continue</button>
  </form>
</main></body></html>`;
}
