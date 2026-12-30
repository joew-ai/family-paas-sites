import { siteUrl } from "./slugs.js";
import type { PublicApproval } from "./sites.js";

export interface ApprovalRequest {
  approval: PublicApproval;
  approval_token: string;
}

/**
 * Payload POSTed to the operator's notification webhook (Open WebUI-side
 * receiver). Kept deliberately small and provider-neutral: everything the
 * human needs is title + preview + link.
 */
export interface ApprovalMessage {
  kind: "sites.permanent_request";
  title: string;
  body: string;
  link: string;
  request_id: string;
  slug: string;
  url: string;
  requested_at: string;
  expires_at: string;
}

export function approvalLink(issuer: string, token: string): string {
  return `${issuer}/__admin/approve?token=${encodeURIComponent(token)}`;
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function buildApprovalMessage(
  issuer: string,
  request: ApprovalRequest,
): ApprovalMessage {
  const { approval, approval_token } = request;
  return {
    kind: "sites.permanent_request",
    title: clip(`Site "${approval.slug}" wants to be permanent`, 80),
    body: clip(
      `"${approval.reason}" — decide by ${approval.expires_at.slice(0, 10)} or it stays auto-expiring.`,
      240,
    ),
    link: approvalLink(issuer, approval_token),
    request_id: approval.request_id,
    slug: approval.slug,
    url: siteUrl(approval.slug),
    requested_at: approval.requested_at,
    expires_at: approval.expires_at,
  };
}

export interface NotifierOptions {
  webhookUrl: string;
  webhookToken?: string;
  issuer: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type ApprovalNotifier = (request: ApprovalRequest) => Promise<void>;

/**
 * Delivers a permanent-site request to the operator's notification webhook.
 * Delivery logic is intentionally a single HTTP POST so the receiving side
 * (Open WebUI / PWA push) can change without touching this service. The
 * approval token travels in the link; it is never logged or returned to agents.
 */
export function createApprovalNotifier(options: NotifierOptions): ApprovalNotifier {
  return async (request) => {
    const fetchImpl = options.fetchImpl ?? fetch;
    const message = buildApprovalMessage(options.issuer, request);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.webhookToken) headers.authorization = `Bearer ${options.webhookToken}`;
    const response = await fetchImpl(options.webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!response.ok) throw new Error(`approval webhook returned ${response.status}`);
  };
}
