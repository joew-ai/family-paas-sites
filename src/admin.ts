import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { siteUrl } from "./slugs.js";
import { decidePermanent, previewApproval, SiteError, type PublicApproval, type SiteDeps } from "./sites.js";

export interface AdminConfig {
  deps: SiteDeps;
  /** Name recorded as the approver (the human operator, never an agent). */
  approver: string;
}

const MAX_FORM_BYTES = 4096;
const PATH = "/__admin/approve";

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
    "<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}",
    "dt{font-weight:600;margin-top:.75rem}dd{margin:.2rem 0 0}",
    "button{margin:1.25rem .5rem 0 0;padding:.5rem 1rem;font-size:1rem}</style>",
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
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...extra,
    },
    body: page(title, inner),
  };
}

function decodeBody(event: APIGatewayProxyEventV2): string {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "";
  return raw.slice(0, MAX_FORM_BYTES + 1);
}

function confirmPage(approval: PublicApproval, token: string): string {
  const url = siteUrl(approval.slug);
  return (
    `<h1>Make "${escapeHtml(approval.slug)}" permanent?</h1>` +
    `<p>An agent asked for this site to be exempt from the 14-day expiry. ` +
    `Approving keeps it until the site is deleted by hand; denying leaves the expiry in place.</p>` +
    `<dl>` +
    `<dt>Site</dt><dd>${escapeHtml(url)}</dd>` +
    `<dt>Agent reason</dt><dd>${escapeHtml(approval.reason)}</dd>` +
    `<dt>Requested</dt><dd>${escapeHtml(approval.requested_at)}</dd>` +
    `<dt>Decide by</dt><dd>${escapeHtml(approval.expires_at)}</dd>` +
    `</dl>` +
    `<form method="post" action="${PATH}">` +
    `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
    `<button type="submit" name="decision" value="approve">Approve — make permanent</button>` +
    `<button type="submit" name="decision" value="deny">Deny</button>` +
    `</form>`
  );
}

const ERROR_STATUS: Record<string, number> = {
  approval_not_found: 404,
  approval_decided: 409,
  approval_expired: 410,
  site_not_found: 404,
  invalid_approver: 400,
};

function failure(error: unknown): APIGatewayProxyStructuredResultV2 {
  if (error instanceof SiteError) {
    const status = ERROR_STATUS[error.code] ?? 400;
    const headings: Record<string, string> = {
      approval_not_found: "Request not found",
      approval_decided: "Already decided",
      approval_expired: "Request expired",
      site_not_found: "Site no longer exists",
    };
    const heading = headings[error.code] ?? "Request failed";
    return html(status, heading, `<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(error.message)}</p>`);
  }
  return html(500, "Something went wrong", "<h1>Something went wrong</h1>");
}

export function createAdminHandler(config: AdminConfig) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    if (event.rawPath !== PATH) return html(404, "Not found", "<h1>Not found</h1>");
    const method = event.requestContext.http.method;

    if (method === "GET") {
      const token = new URLSearchParams(event.rawQueryString ?? "").get("token") ?? "";
      try {
        const approval = await previewApproval(config.deps, token);
        if (approval.status !== "pending") {
          const by = approval.decided_by ? ` by ${escapeHtml(approval.decided_by)}` : "";
          return html(
            409,
            "Already decided",
            `<h1>Already decided</h1><p>This request was ${escapeHtml(approval.status)}${by}.</p>`,
          );
        }
        return html(200, "Approve permanent site", confirmPage(approval, token));
      } catch (error) {
        return failure(error);
      }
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
    const token = params.get("token") ?? "";
    const decision = params.get("decision");
    if (decision !== "approve" && decision !== "deny") {
      return html(400, "Invalid request", "<h1>Invalid request</h1><p>Unknown decision.</p>");
    }

    try {
      const result = await decidePermanent(config.deps, {
        token,
        approve: decision === "approve",
        approver: config.approver,
      });
      if (result.status === "approved") {
        return html(
          200,
          "Approved",
          `<h1>"${escapeHtml(result.slug)}" is now permanent</h1>` +
            `<p>Approved by ${escapeHtml(result.decided_by ?? config.approver)}. ` +
            `It will not be removed by the expiry sweep.</p>`,
        );
      }
      return html(
        200,
        "Denied",
        `<h1>Denied</h1><p>"${escapeHtml(result.slug)}" keeps its 14-day expiry.</p>`,
      );
    } catch (error) {
      return failure(error);
    }
  };
}
