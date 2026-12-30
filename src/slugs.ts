export const SITE_DOMAIN = "sites.heywegner.com";
export const MCP_HOST = `mcp.${SITE_DOMAIN}`;

/** Agreed reserved slugs (docs/define.md §2). Also: anything starting with "_". */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "mcp",
  "api",
  "gate",
  "www",
  "admin",
]);

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const LIMITS = {
  maxLiveSites: 20,
  maxFilesPerSite: 500,
  maxSiteBytes: 25 * 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024,
  maxCallBytes: 2 * 1024 * 1024,
  maxFilesPerCall: 50,
  lifetimeDays: 14,
  /** Backstop for a looping agent: at most this many sites may be permanent. */
  maxPermanentSites: 10,
} as const;

export function validateSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length < 1 || value.length > 63) return null;
  if (!SLUG_RE.test(value)) return null;
  if (RESERVED_SLUGS.has(value)) return null;
  return value;
}

export function siteHost(slug: string): string {
  return `${slug}.${SITE_DOMAIN}`;
}

export function siteUrl(slug: string): string {
  return `https://${siteHost(slug)}/`;
}

export const PUBLIC_URL_PREFIX = "https://";

/**
 * Validates a site-relative file path. Allowed: RFC 3986 pchar per segment plus "/".
 * Rejected: empty, absolute, "." / ".." segments, "//" (empty segments), backslashes,
 * control characters, and segments starting "__" (reserved for platform paths such as
 * `/__gate` and compute internals).
 */
export function validateFilePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length < 1 || value.length > 512) return null;
  if (value.startsWith("/")) return null;
  if (value.includes("\\")) return null;
  if (value.includes("//")) return null;
  const segments = value.split("/");
  const allowed = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
    if (segment.startsWith("__")) return null;
    if (!allowed.test(segment)) return null;
  }
  return value;
}

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
};

export function contentTypeForPath(path: string): string {
  const base = path.toLowerCase();
  const index = base.lastIndexOf(".");
  if (index === -1) return "application/octet-stream";
  return CONTENT_TYPES[base.slice(index + 1)] ?? "application/octet-stream";
}

export function validContentType(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;[\x20-\x7E]{1,120})?$/.test(
    value,
  )
    ? value
    : null;
}
