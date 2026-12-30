import { newGateSecret, validateAccessCode, type GateSecret } from "./access.js";
import { siteKvsValue, type KvsWriter } from "./kvs.js";
import { siteObjectKey, siteObjectPrefix, type ObjectStore } from "./objects.js";
import {
  contentTypeForPath,
  LIMITS,
  siteUrl,
  validateFilePath,
  validateSlug,
  validContentType,
} from "./slugs.js";
import type { SiteRecord, Store } from "./store.js";
import { randomToken, sha256Hex } from "./tokens.js";

export class SiteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SiteError";
  }
}

export interface SiteDeps {
  store: Store;
  objects: ObjectStore;
  kvs: KvsWriter;
  now?: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function nowOf(deps: SiteDeps): Date {
  return deps.now ? deps.now() : new Date();
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

function touch(record: SiteRecord, now: Date): void {
  record.updatedAt = now.toISOString();
  if (!record.permanent) {
    record.expiresAt = addDays(now, LIMITS.lifetimeDays).toISOString();
  }
}

async function requireSite(deps: SiteDeps, slug: string): Promise<SiteRecord> {
  if (validateSlug(slug) === null) {
    throw new SiteError("invalid_slug", "Slug is not valid for a site hostname.");
  }
  const site = await deps.store.getSite(slug);
  if (!site) throw new SiteError("site_not_found", `Site "${slug}" does not exist.`);
  return site;
}

export interface PublicSite {
  slug: string;
  url: string;
  title?: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  days_remaining: number | null;
  permanent: boolean;
  access_code_set: boolean;
  compute: boolean;
  file_count: number;
  byte_count: number;
  approved_by?: string;
  approved_at?: string;
}

export function publicSite(site: SiteRecord, now: Date): PublicSite {
  const remaining = Math.max(
    0,
    Math.ceil((Date.parse(site.expiresAt) - now.getTime()) / DAY_MS),
  );
  return {
    slug: site.slug,
    url: siteUrl(site.slug),
    ...(site.title ? { title: site.title } : {}),
    created_at: site.createdAt,
    updated_at: site.updatedAt,
    expires_at: site.expiresAt,
    days_remaining: site.permanent ? null : remaining,
    permanent: site.permanent,
    access_code_set: Boolean(site.gate),
    compute: site.compute,
    file_count: site.fileCount,
    byte_count: site.byteCount,
    ...(site.approvedBy ? { approved_by: site.approvedBy } : {}),
    ...(site.approvedAt ? { approved_at: site.approvedAt } : {}),
  };
}

export async function createSite(
  deps: SiteDeps,
  input: { slug: string; title?: string; access_code?: string; compute?: boolean },
): Promise<PublicSite> {
  const slug = validateSlug(input.slug);
  if (slug === null) {
    throw new SiteError(
      "invalid_slug",
      "Slug must be 1-63 lowercase letters, digits or hyphens (not starting or ending with a hyphen), and not one of the reserved names (mcp, api, gate, www, admin) or starting with '_'.",
    );
  }
  if (input.compute === true) {
    throw new SiteError("compute_unavailable", "Compute is not enabled for sites yet.");
  }
  const title = input.title === undefined ? undefined : String(input.title).trim().slice(0, 120);

  let gate: GateSecret | undefined;
  if (input.access_code !== undefined && input.access_code !== null) {
    const error = validateAccessCode(input.access_code);
    if (error) throw new SiteError("invalid_access_code", error);
    gate = newGateSecret(input.access_code, nowOf(deps).toISOString());
  }

  const existing = await deps.store.listSites();
  if (existing.length >= LIMITS.maxLiveSites) {
    throw new SiteError(
      "quota_sites",
      `Site limit reached (${LIMITS.maxLiveSites} live sites). Delete a site before creating another.`,
    );
  }

  const now = nowOf(deps);
  const record: SiteRecord = {
    slug,
    ...(title ? { title } : {}),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: addDays(now, LIMITS.lifetimeDays).toISOString(),
    permanent: false,
    ...(gate ? { gate } : {}),
    compute: false,
    fileCount: 0,
    byteCount: 0,
    files: {},
  };
  const created = await deps.store.createSite(record);
  if (!created) {
    throw new SiteError("slug_taken", `Site "${slug}" already exists.`);
  }
  await deps.kvs.put(slug, siteKvsValue(record));
  return publicSite(record, now);
}

export interface PutFileInput {
  path: string;
  content_text?: string;
  content_base64?: string;
  content_type?: string;
  immutable?: boolean;
}

export interface PutFilesResult {
  slug: string;
  files_written: number;
  file_count: number;
  byte_count: number;
  expires_at: string;
  url: string;
}

export async function putFiles(
  deps: SiteDeps,
  input: { slug: string; files: PutFileInput[] },
): Promise<PutFilesResult> {
  const site = await requireSite(deps, input.slug);
  if (!Array.isArray(input.files) || input.files.length < 1) {
    throw new SiteError("invalid_files", "Provide at least one file.");
  }
  if (input.files.length > LIMITS.maxFilesPerCall) {
    throw new SiteError(
      "quota_call",
      `Too many files in one call (max ${LIMITS.maxFilesPerCall}).`,
    );
  }

  const prepared: {
    path: string;
    body: Uint8Array;
    contentType: string;
    cacheControl: string;
  }[] = [];
  const seen = new Set<string>();
  let callBytes = 0;

  for (const file of input.files) {
    const path = validateFilePath(file.path);
    if (path === null) {
      throw new SiteError(
        "invalid_path",
        `Invalid file path. Use a relative path without leading "/", "..", "//" or "__" segments.`,
      );
    }
    if (seen.has(path)) throw new SiteError("invalid_files", `Duplicate file path in call: ${path}`);
    seen.add(path);

    const hasText = typeof file.content_text === "string";
    const hasBase64 = typeof file.content_base64 === "string";
    if (hasText === hasBase64) {
      throw new SiteError(
        "invalid_files",
        `File "${path}" must set exactly one of content_text or content_base64.`,
      );
    }
    let body: Buffer;
    if (hasText) {
      body = Buffer.from(file.content_text as string, "utf8");
    } else {
      const raw = file.content_base64 as string;
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) {
        throw new SiteError("invalid_files", `File "${path}" has invalid base64 content.`);
      }
      body = Buffer.from(raw, "base64");
    }
    if (body.byteLength > LIMITS.maxFileBytes) {
      throw new SiteError(
        "quota_file_size",
        `File "${path}" is too large (max ${LIMITS.maxFileBytes} bytes).`,
      );
    }
    callBytes += body.byteLength;
    if (callBytes > LIMITS.maxCallBytes) {
      throw new SiteError(
        "quota_call",
        `Upload too large for one call (max ${LIMITS.maxCallBytes} bytes decoded). Split into multiple calls.`,
      );
    }

    const contentType =
      file.content_type === undefined
        ? contentTypeForPath(path)
        : (validContentType(file.content_type) ??
          (() => {
            throw new SiteError("invalid_files", `File "${path}" has an invalid content_type.`);
          })());

    prepared.push({
      path,
      body: new Uint8Array(body),
      contentType,
      cacheControl: file.immutable === true ? "public, max-age=31536000, immutable" : "no-cache",
    });
  }

  const files = { ...(site.files ?? {}) };
  let fileCount = site.fileCount;
  let byteCount = site.byteCount;
  for (const file of prepared) {
    const previous = files[file.path] ?? 0;
    if (previous === 0) fileCount += 1;
    byteCount += file.body.byteLength - previous;
    files[file.path] = file.body.byteLength;
  }
  if (fileCount > LIMITS.maxFilesPerSite) {
    throw new SiteError(
      "quota_files",
      `Site would exceed the ${LIMITS.maxFilesPerSite}-file limit.`,
    );
  }
  if (byteCount > LIMITS.maxSiteBytes) {
    throw new SiteError(
      "quota_site_bytes",
      `Site would exceed the ${LIMITS.maxSiteBytes}-byte limit.`,
    );
  }

  for (const file of prepared) {
    await deps.objects.putObject(
      siteObjectKey(site.slug, file.path),
      file.body,
      file.contentType,
      file.cacheControl,
    );
  }

  const now = nowOf(deps);
  site.files = files;
  site.fileCount = fileCount;
  site.byteCount = byteCount;
  touch(site, now);
  if (!(await deps.store.putSite(site))) {
    throw new SiteError("site_not_found", `Site "${site.slug}" was deleted during the update.`);
  }

  return {
    slug: site.slug,
    files_written: prepared.length,
    file_count: site.fileCount,
    byte_count: site.byteCount,
    expires_at: site.expiresAt,
    url: siteUrl(site.slug),
  };
}

export async function deleteFiles(
  deps: SiteDeps,
  input: { slug: string; paths: string[] },
): Promise<{ slug: string; files_deleted: number; file_count: number; expires_at: string }> {
  const site = await requireSite(deps, input.slug);
  if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > 100) {
    throw new SiteError("invalid_files", "Provide between 1 and 100 file paths.");
  }
  const files = { ...(site.files ?? {}) };
  const keys: string[] = [];
  let removed = 0;
  for (const raw of input.paths) {
    const path = validateFilePath(raw);
    if (path === null) throw new SiteError("invalid_path", "Invalid file path.");
    if (files[path] !== undefined) {
      site.byteCount -= files[path];
      site.fileCount -= 1;
      delete files[path];
      removed += 1;
    }
    keys.push(siteObjectKey(site.slug, path));
  }
  await deps.objects.deleteObjects(keys);
  site.files = files;
  touch(site, nowOf(deps));
  if (!(await deps.store.putSite(site))) {
    throw new SiteError("site_not_found", `Site "${site.slug}" was deleted during the update.`);
  }
  return {
    slug: site.slug,
    files_deleted: removed,
    file_count: site.fileCount,
    expires_at: site.expiresAt,
  };
}

export async function setAccessCode(
  deps: SiteDeps,
  input: { slug: string; code: string | null },
): Promise<{ slug: string; access_code_set: boolean; expires_at: string }> {
  const site = await requireSite(deps, input.slug);
  const now = nowOf(deps);
  if (input.code === null || input.code === undefined) {
    delete site.gate;
  } else {
    const error = validateAccessCode(input.code);
    if (error) throw new SiteError("invalid_access_code", error);
    site.gate = newGateSecret(input.code, now.toISOString());
  }
  touch(site, now);
  if (!(await deps.store.putSite(site))) {
    throw new SiteError("site_not_found", `Site "${site.slug}" was deleted during the update.`);
  }
  await deps.kvs.put(site.slug, siteKvsValue(site));
  return {
    slug: site.slug,
    access_code_set: Boolean(site.gate),
    expires_at: site.expiresAt,
  };
}

export async function getSite(deps: SiteDeps, slug: string): Promise<PublicSite> {
  return publicSite(await requireSite(deps, slug), nowOf(deps));
}

export async function listSites(deps: SiteDeps): Promise<PublicSite[]> {
  const now = nowOf(deps);
  return (await deps.store.listSites()).map((site) => publicSite(site, now));
}

export async function deleteSite(
  deps: SiteDeps,
  slug: string,
): Promise<{ slug: string; deleted: true }> {
  const site = await requireSite(deps, slug);
  await deps.objects.deletePrefix(siteObjectPrefix(site.slug));
  await deps.store.deleteSite(site.slug);
  await deps.kvs.delete(site.slug);
  return { slug: site.slug, deleted: true };
}

// --- permanent-site approval -------------------------------------------------

export interface ApprovalRecord {
  id: string;
  slug: string;
  reason: string;
  status: "pending" | "approved" | "denied";
  requestedAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

export interface PublicApproval {
  request_id: string;
  slug: string;
  reason: string;
  status: ApprovalRecord["status"];
  requested_at: string;
  expires_at: string;
  decided_at?: string;
  decided_by?: string;
}

function publicApproval(record: ApprovalRecord): PublicApproval {
  return {
    request_id: record.id,
    slug: record.slug,
    reason: record.reason,
    status: record.status,
    requested_at: record.requestedAt,
    expires_at: record.expiresAt,
    ...(record.decidedAt ? { decided_at: record.decidedAt } : {}),
    ...(record.decidedBy ? { decided_by: record.decidedBy } : {}),
  };
}

export async function requestPermanent(
  deps: SiteDeps,
  input: { slug: string; reason: string },
): Promise<{ approval: PublicApproval; approval_token: string }> {
  const site = await requireSite(deps, input.slug);
  if (site.permanent) {
    throw new SiteError("already_permanent", `Site "${site.slug}" is already permanent.`);
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 1 || reason.length > 500) {
    throw new SiteError("invalid_reason", "Provide a reason between 1 and 500 characters.");
  }
  const now = nowOf(deps);
  const token = randomToken(32);
  const record: ApprovalRecord = {
    id: sha256Hex(token),
    slug: site.slug,
    reason,
    status: "pending",
    requestedAt: now.toISOString(),
    expiresAt: addDays(now, LIMITS.approvalTtlDays).toISOString(),
  };
  const created = await deps.store.put("APPROVAL", record.id, record, {
    ifNotExists: true,
    expiresAt: Math.floor(addDays(now, LIMITS.approvalTtlDays).getTime() / 1000),
  });
  if (!created) throw new SiteError("approval_conflict", "Approval request collided; try again.");
  return { approval: publicApproval(record), approval_token: token };
}

export async function getApproval(deps: SiteDeps, requestId: string): Promise<PublicApproval> {
  if (!/^[0-9a-f]{64}$/.test(requestId)) {
    throw new SiteError("approval_not_found", "Approval request not found.");
  }
  const record = await deps.store.get<ApprovalRecord>("APPROVAL", requestId);
  if (!record) throw new SiteError("approval_not_found", "Approval request not found.");
  return publicApproval(record);
}

/** Operator-side lookup of a pending approval from the human-held link token. */
export async function previewApproval(deps: SiteDeps, token: string): Promise<PublicApproval> {
  if (typeof token !== "string" || token.length < 16 || token.length > 256) {
    throw new SiteError("approval_not_found", "Approval request not found.");
  }
  const record = await deps.store.get<ApprovalRecord>("APPROVAL", sha256Hex(token));
  if (!record) throw new SiteError("approval_not_found", "Approval request not found.");
  return publicApproval(record);
}

export async function decidePermanent(
  deps: SiteDeps,
  input: { token: string; approve: boolean; approver: string },
): Promise<PublicApproval> {
  const approver = input.approver.trim().slice(0, 80);
  if (!approver) throw new SiteError("invalid_approver", "Approver is required.");
  const hashed = sha256Hex(input.token || "");
  const record = await deps.store.get<ApprovalRecord>("APPROVAL", hashed);
  if (!record) throw new SiteError("approval_not_found", "Approval request not found.");
  if (record.status !== "pending") {
    throw new SiteError("approval_decided", "This approval request was already decided.");
  }
  const now = nowOf(deps);
  if (Date.parse(record.expiresAt) <= now.getTime()) {
    throw new SiteError("approval_expired", "This approval request has expired.");
  }
  record.status = input.approve ? "approved" : "denied";
  record.decidedAt = now.toISOString();
  record.decidedBy = approver;
  if (input.approve) {
    const site = await deps.store.getSite(record.slug);
    if (!site) throw new SiteError("site_not_found", "The site no longer exists.");
    site.permanent = true;
    site.approvedBy = approver;
    site.approvedAt = now.toISOString();
    site.approvalReason = record.reason;
    site.updatedAt = now.toISOString();
    await deps.store.putSite(site);
  }
  await deps.store.put("APPROVAL", record.id, record, {
    expiresAt: Math.floor(addDays(now, LIMITS.approvalTtlDays).getTime() / 1000),
  });
  return publicApproval(record);
}

// --- expiry sweep ------------------------------------------------------------

export interface SweepResult {
  deleted_sites: string[];
  deleted_objects: number;
  deleted_approvals: number;
  deleted_records: number;
  failed: string[];
}

const PRUNABLE_RECORD_KINDS = [
  "AUTH_CODE",
  "ACCESS_TOKEN",
  "REFRESH_TOKEN",
  "DEVICE_CODE",
  "DEVICE_USER",
] as const;

export async function sweepExpired(deps: SiteDeps): Promise<SweepResult> {
  const now = nowOf(deps);
  const result: SweepResult = {
    deleted_sites: [],
    deleted_objects: 0,
    deleted_approvals: 0,
    deleted_records: 0,
    failed: [],
  };
  for (const site of await deps.store.listSites()) {
    if (site.permanent) continue;
    if (Date.parse(site.expiresAt) > now.getTime()) continue;
    try {
      result.deleted_objects += await deps.objects.deletePrefix(siteObjectPrefix(site.slug));
      await deps.store.deleteSite(site.slug);
      await deps.kvs.delete(site.slug);
      result.deleted_sites.push(site.slug);
    } catch {
      result.failed.push(site.slug);
    }
  }
  for (const approval of await deps.store.list<ApprovalRecord>("APPROVAL")) {
    const expired = Date.parse(approval.value.expiresAt) <= now.getTime();
    const stale = approval.value.status !== "pending";
    if (!expired && !stale) continue;
    await deps.store.delete("APPROVAL", approval.id);
    result.deleted_approvals += 1;
  }
  // OAuth auth codes, access/refresh tokens and device-flow records are stored
  // with an expiresAt; the table has no DynamoDB TTL, so prune them here.
  for (const kind of PRUNABLE_RECORD_KINDS) {
    for (const id of await deps.store.listExpired(kind)) {
      await deps.store.delete(kind, id);
      result.deleted_records += 1;
    }
  }
  return result;
}
