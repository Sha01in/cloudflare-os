import { describe, expect, it } from "vitest";
import { validateCustomEndpoint } from "@gadgets/mcp-shared/endpoint";
import { connectFormHtml, parseCuratedMcpServers } from "../src/connect-form.js";

const validate = (url: string) => validateCustomEndpoint({ MCP_ALLOW_INSECURE: "false" }, url);

describe("curated MCP servers", () => {

  it("returns empty list when unset, blank, or invalid JSON", () => {
    expect(parseCuratedMcpServers(undefined, validate)).toEqual([]);
    expect(parseCuratedMcpServers("   ", validate)).toEqual([]);
    expect(parseCuratedMcpServers("{not json", validate)).toEqual([]);
    expect(parseCuratedMcpServers('{"name":"Conduit Brain"}', validate)).toEqual([]);
  });

  it("keeps valid HTTPS entries, dedupes URLs, and rejects unsafe endpoints fail-closed", () => {
    const raw = JSON.stringify([
      {
        name: "Conduit Brain",
        url: "https://brain.conduit.inc/mcp",
        description: "Company docs, Slack, Linear & Tier-1 Ops",
      },
      {
        name: "Duplicate Brain",
        url: "https://brain.conduit.inc/mcp",
      },
      {
        name: "Localhost SSRF",
        url: "http://127.0.0.1:8080/mcp",
      },
      {
        name: "Private IP",
        url: "https://10.0.0.1/mcp",
      },
      {
        name: "Bad Scheme",
        url: "javascript:alert(1)",
      },
      {
        name: "",
        url: "https://valid.example.com/mcp",
      },
    ]);

    expect(parseCuratedMcpServers(raw, validate)).toEqual([
      {
        name: "Conduit Brain",
        url: "https://brain.conduit.inc/mcp",
        description: "Company docs, Slack, Linear & Tier-1 Ops",
      },
    ]);
  });

  it("renders 1-click HTML-escaped forms above the custom URL input", () => {
    const html = connectFormHtml("/gatekeeper/mcp/acct/nonce", undefined, [
      {
        name: "Conduit <Brain>",
        url: "https://brain.conduit.inc/mcp",
        description: 'Docs & "Tier-1" Ops',
      },
    ]);

    expect(html).toContain("Recommended");
    expect(html).toContain('value="https://brain.conduit.inc/mcp"');
    expect(html).toContain("Conduit &lt;Brain&gt;");
    expect(html).toContain("Docs &amp; &quot;Tier-1&quot; Ops");
    expect(html).toContain("or connect another MCP server");
    expect(html).not.toContain("<Brain>");
  });

  it("omits the recommended section when no curated servers are configured", () => {
    const html = connectFormHtml("/gatekeeper/mcp/acct/nonce");
    expect(html).not.toContain("Recommended");
    expect(html).toContain("autofocus");
  });
});
