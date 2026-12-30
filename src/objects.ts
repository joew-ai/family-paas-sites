import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";

export interface ObjectStore {
  putObject(
    key: string,
    body: Uint8Array,
    contentType: string,
    cacheControl: string,
  ): Promise<void>;
  deleteObjects(keys: string[]): Promise<void>;
  /** Deletes every object under `prefix`; returns the number removed. */
  deletePrefix(prefix: string): Promise<number>;
}

export function siteObjectPrefix(slug: string): string {
  return `sites/${slug}/`;
}

export function siteObjectKey(slug: string, path: string): string {
  return `${siteObjectPrefix(slug)}${path}`;
}

interface StoredObject {
  body: Uint8Array;
  contentType: string;
  cacheControl: string;
}

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();

  async putObject(
    key: string,
    body: Uint8Array,
    contentType: string,
    cacheControl: string,
  ): Promise<void> {
    this.objects.set(key, { body: new Uint8Array(body), contentType, cacheControl });
  }

  async deleteObjects(keys: string[]): Promise<void> {
    for (const key of keys) this.objects.delete(key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    let removed = 0;
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) {
        this.objects.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  keys(slug: string): string[] {
    const prefix = siteObjectPrefix(slug);
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  constructor(
    private readonly bucket: string,
    config: S3ClientConfig = {},
  ) {
    this.client = new S3Client(config);
  }

  async putObject(
    key: string,
    body: Uint8Array,
    contentType: string,
    cacheControl: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl,
      }),
    );
  }

  async deleteObjects(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      if (!batch.length) continue;
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    let removed = 0;
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k);
      await this.deleteObjects(keys);
      removed += keys.length;
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return removed;
  }
}
