import type { SiteRecord } from "./store.js";

/** CloudFront KeyValueStore limits (docs/define.md §3). */
export const KVS_LIMITS = {
  maxKeyBytes: 512,
  maxValueBytes: 1024,
  maxStoreBytes: 5 * 1024 * 1024,
} as const;

export interface KvsWriter {
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryKvsWriter implements KvsWriter {
  readonly entries = new Map<string, string>();
  async put(key: string, value: string): Promise<void> {
    this.entries.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }
}

export function assertKvsEntry(key: string, value: string): void {
  if (Buffer.byteLength(key) > KVS_LIMITS.maxKeyBytes) {
    throw new Error("KVS key too long");
  }
  if (Buffer.byteLength(value) > KVS_LIMITS.maxValueBytes) {
    throw new Error("KVS value too long");
  }
}

/**
 * The per-site routing record read by the viewer-request CloudFront Function.
 * Shape kept tiny: `{"g":1,"t":"<gate token>"}` for gated sites, `{"g":0}` otherwise.
 */
export function siteKvsValue(site: SiteRecord): string {
  const value = site.gate
    ? JSON.stringify({ g: 1, t: site.gate.token })
    : JSON.stringify({ g: 0 });
  assertKvsEntry(site.slug, value);
  return value;
}
