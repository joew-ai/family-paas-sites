import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { gateCookieHeader, verifyAccessCode } from "./access.js";
import { validateSlug } from "./slugs.js";
import type { Store } from "./store.js";

export interface GateConfig {
  store: Store;
}

const MAX_FORM_BYTES = 4096;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(title: string, inner: string): string {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\">",
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    "<style>body{font-family:system-ui,sans-serif;max-width:22rem;margin:4rem auto;padding:0 1rem}",
    "input{width:100%;padding:.5rem;font-size:1rem;box-sizing:border-box}",
    "button{margin-top:.75rem;padding:.5rem 1rem;font-size:1rem}</style>",
    `</head><body>${inner}</body></html>`,
  ].join("");
}

function html(
  statusCode: number,
  title: string,
  inner: string,
  extra: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
    body: page(title, inner),
  };
}

function form(site: string, note: string): string {
  return (
    `<h1>This site is protected</h1>` +
    (note ? `<p>${escapeHtml(note)}</p>` : "") +
    `<form method="post" action="/__gate">` +
    `<input type="hidden" name="site" value="${escapeHtml(site)}">` +
    `<label for="code">Access code</label>` +
    `<input id="code" name="code" type="password" autocomplete="off" required>` +
    `<button type="submit">Enter</button></form>`
  );
}

function decodeBody(event: APIGatewayProxyEventV2): string {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "";
  return raw.slice(0, MAX_FORM_BYTES + 1);
}

export function createGateHandler(config: GateConfig) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const method = event.requestContext.http.method;
    if (event.rawPath !== "/__gate") return html(404, "Not found", "<h1>Not found</h1>");

    if (method === "GET") {
      const query = new URLSearchParams(event.rawQueryString ?? "");
      const site = validateSlug(query.get("site"));
      if (!site) return html(404, "Not found", "<h1>Not found</h1>");
      const record = await config.store.getSite(site);
      if (!record?.gate) return html(404, "Not found", "<h1>Not found</h1>");
      return html(200, "Access code required", form(site, ""));
    }
    if (method !== "POST") {
      return html(405, "Method not allowed", "<h1>Method not allowed</h1>", {
        allow: "GET, POST",
      });
    }

    const contentType = (event.headers["content-type"] ?? event.headers["Content-Type"] ?? "")
      .toLowerCase();
    if (!contentType.startsWith("application/x-www-form-urlencoded")) {
      return html(415, "Unsupported", "<h1>Unsupported request</h1>");
    }
    const raw = decodeBody(event);
    if (raw.length > MAX_FORM_BYTES) return html(413, "Too large", "<h1>Request too large</h1>");
    const params = new URLSearchParams(raw);
    const site = validateSlug(params.get("site"));
    if (!site) return html(404, "Not found", "<h1>Not found</h1>");
    const record = await config.store.getSite(site);
    if (!record?.gate) return html(404, "Not found", "<h1>Not found</h1>");

    if (!verifyAccessCode(params.get("code"), record.gate)) {
      return html(401, "Incorrect code", form(site, "That code was not correct."));
    }
    return {
      statusCode: 303,
      headers: {
        location: "/",
        "set-cookie": gateCookieHeader(record.gate.token),
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
      },
      body: "Signed in.",
    };
  };
}
