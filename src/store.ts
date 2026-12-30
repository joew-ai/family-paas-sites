import {
  DynamoDBClient,
  type DynamoDBClientConfig,
} from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import type { GateSecret } from "./access.js";

export interface SiteRecord {
  slug: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  permanent: boolean;
  permanentAt?: string;
  gate?: GateSecret;
  compute: boolean;
  fileCount: number;
  byteCount: number;
  /** path -> byte length, used to keep fileCount/byteCount exact across overwrites. */
  files?: Record<string, number>;
}

export type RecordKind =
  | "AUTH_CODE"
  | "ACCESS_TOKEN"
  | "REFRESH_TOKEN"
  | "DEVICE_CODE"
  | "DEVICE_USER";

export interface StoreRecord<T> {
  id: string;
  value: T;
}

export interface Store {
  listSites(): Promise<SiteRecord[]>;
  getSite(slug: string): Promise<SiteRecord | null>;
  /** Conditional create; false when a site with that slug already exists. */
  createSite(site: SiteRecord): Promise<boolean>;
  /** Conditional update; false when the site no longer exists. */
  putSite(site: SiteRecord): Promise<boolean>;
  deleteSite(slug: string): Promise<boolean>;

  /** Generic records (OAuth codes, device flow, access/refresh tokens). */
  put<T>(
    kind: RecordKind,
    id: string,
    value: T,
    opts?: { ifNotExists?: boolean; expiresAt?: number },
  ): Promise<boolean>;
  get<T>(kind: RecordKind, id: string): Promise<T | null>;
  /**
   * Atomically reads and deletes a record (DynamoDB DeleteItem with
   * ReturnValues=ALL_OLD). Returns null when the record is missing or was
   * already taken by someone else. Used so single-use codes and refresh
   * tokens can only be redeemed once.
   */
  take<T>(kind: RecordKind, id: string): Promise<T | null>;
  delete(kind: RecordKind, id: string): Promise<void>;
  list<T>(kind: RecordKind): Promise<StoreRecord<T>[]>;
  /** IDs in `kind` whose expiresAt has passed and are still physically stored. */
  listExpired(kind: RecordKind): Promise<string[]>;
}

interface Entry {
  value: unknown;
  expiresAt?: number;
}

const SITE_KIND = "SITE";

export class MemoryStore implements Store {
  private readonly items = new Map<string, Map<string, Entry>>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  private bucket(kind: string): Map<string, Entry> {
    let map = this.items.get(kind);
    if (!map) {
      map = new Map();
      this.items.set(kind, map);
    }
    return map;
  }

  private read<T>(kind: string, id: string): T | null {
    const entry = this.bucket(kind).get(id);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Math.floor(this.now() / 1000)) {
      this.bucket(kind).delete(id);
      return null;
    }
    return structuredClone(entry.value) as T;
  }

  async listSites(): Promise<SiteRecord[]> {
    return [...this.bucket(SITE_KIND).keys()]
      .map((slug) => this.read<SiteRecord>(SITE_KIND, slug))
      .filter((site): site is SiteRecord => site !== null)
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async getSite(slug: string): Promise<SiteRecord | null> {
    return this.read<SiteRecord>(SITE_KIND, slug);
  }

  async createSite(site: SiteRecord): Promise<boolean> {
    if (this.bucket(SITE_KIND).has(site.slug)) return false;
    this.bucket(SITE_KIND).set(site.slug, { value: structuredClone(site) });
    return true;
  }

  async putSite(site: SiteRecord): Promise<boolean> {
    if (!this.bucket(SITE_KIND).has(site.slug)) return false;
    this.bucket(SITE_KIND).set(site.slug, { value: structuredClone(site) });
    return true;
  }

  async deleteSite(slug: string): Promise<boolean> {
    return this.bucket(SITE_KIND).delete(slug);
  }

  async put<T>(
    kind: RecordKind,
    id: string,
    value: T,
    opts: { ifNotExists?: boolean; expiresAt?: number } = {},
  ): Promise<boolean> {
    const bucket = this.bucket(kind);
    const existing = this.read<unknown>(kind, id);
    if (opts.ifNotExists && existing !== null) return false;
    bucket.set(id, {
      value: structuredClone(value),
      ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
    });
    return true;
  }

  async get<T>(kind: RecordKind, id: string): Promise<T | null> {
    return this.read<T>(kind, id);
  }

  async take<T>(kind: RecordKind, id: string): Promise<T | null> {
    const value = this.read<T>(kind, id);
    this.bucket(kind).delete(id);
    return value;
  }

  async delete(kind: RecordKind, id: string): Promise<void> {
    this.bucket(kind).delete(id);
  }

  async list<T>(kind: RecordKind): Promise<StoreRecord<T>[]> {
    const out: StoreRecord<T>[] = [];
    for (const id of [...this.bucket(kind).keys()]) {
      const value = this.read<T>(kind, id);
      if (value !== null) out.push({ id, value });
    }
    return out;
  }

  async listExpired(kind: RecordKind): Promise<string[]> {
    const nowSeconds = Math.floor(this.now() / 1000);
    const out: string[] = [];
    for (const [id, entry] of this.bucket(kind)) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= nowSeconds) out.push(id);
    }
    return out;
  }
}

export interface DynamoStoreOptions {
  tableName: string;
  client?: DynamoDBClientConfig;
}

export class DynamoStore implements Store {
  private readonly doc: DynamoDBDocumentClient;
  private readonly table: string;

  constructor(options: DynamoStoreOptions) {
    this.table = options.tableName;
    this.doc = DynamoDBDocumentClient.from(new DynamoDBClient(options.client ?? {}), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  private async queryKind<T>(kind: string): Promise<StoreRecord<T>[]> {
    const out: StoreRecord<T>[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": kind },
          ExclusiveStartKey: cursor,
        }),
      );
      for (const item of page.Items ?? []) {
        const value = this.decode<T>(item);
        if (value !== null) out.push({ id: String(item.sk), value });
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return out;
  }

  private decode<T>(item: Record<string, unknown> | undefined): T | null {
    if (!item || typeof item.data !== "string") return null;
    const expiresAt = typeof item.expiresAt === "number" ? item.expiresAt : undefined;
    if (expiresAt !== undefined && expiresAt <= Math.floor(Date.now() / 1000)) return null;
    try {
      return JSON.parse(item.data) as T;
    } catch {
      return null;
    }
  }

  async listSites(): Promise<SiteRecord[]> {
    return (await this.queryKind<SiteRecord>(SITE_KIND)).map((r) => r.value);
  }

  async getSite(slug: string): Promise<SiteRecord | null> {
    return this.getRaw<SiteRecord>(SITE_KIND, slug);
  }

  async createSite(site: SiteRecord): Promise<boolean> {
    return this.write(SITE_KIND, site.slug, site, "attribute_not_exists(pk)");
  }

  async putSite(site: SiteRecord): Promise<boolean> {
    return this.write(SITE_KIND, site.slug, site, "attribute_exists(pk)");
  }

  async deleteSite(slug: string): Promise<boolean> {
    const existing = await this.getSite(slug);
    await this.deleteRaw(SITE_KIND, slug);
    return existing !== null;
  }

  private async write(
    kind: string,
    id: string,
    value: unknown,
    condition?: string,
    expiresAt?: number,
  ): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: {
            pk: kind,
            sk: id,
            data: JSON.stringify(value),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          },
          ...(condition ? { ConditionExpression: condition } : {}),
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  async put<T>(
    kind: RecordKind,
    id: string,
    value: T,
    opts: { ifNotExists?: boolean; expiresAt?: number } = {},
  ): Promise<boolean> {
    return this.write(
      kind,
      id,
      value,
      opts.ifNotExists ? "attribute_not_exists(pk)" : undefined,
      opts.expiresAt,
    );
  }

  async get<T>(kind: RecordKind, id: string): Promise<T | null> {
    return this.getRaw<T>(kind, id);
  }

  async take<T>(kind: RecordKind, id: string): Promise<T | null> {
    try {
      const result = await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: kind, sk: id },
          ConditionExpression: "attribute_exists(pk)",
          ReturnValues: "ALL_OLD",
        }),
      );
      return this.decode<T>(result.Attributes as Record<string, unknown> | undefined);
    } catch (error) {
      if (isConditionalFailure(error)) return null;
      throw error;
    }
  }

  private async getRaw<T>(kind: string, id: string): Promise<T | null> {
    const result = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: { pk: kind, sk: id } }),
    );
    return this.decode<T>(result.Item);
  }

  async delete(kind: RecordKind, id: string): Promise<void> {
    await this.deleteRaw(kind, id);
  }

  private async deleteRaw(kind: string, id: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: kind, sk: id } }));
  }

  list<T>(kind: RecordKind): Promise<StoreRecord<T>[]> {
    return this.queryKind<T>(kind);
  }

  async listExpired(kind: RecordKind): Promise<string[]> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const out: string[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": kind },
          ProjectionExpression: "sk, expiresAt",
          ExclusiveStartKey: cursor,
        }),
      );
      for (const item of page.Items ?? []) {
        if (typeof item.expiresAt === "number" && item.expiresAt <= nowSeconds) {
          out.push(String(item.sk));
        }
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return out;
  }
}

function isConditionalFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: string }).name === "ConditionalCheckFailedException"
  );
}
