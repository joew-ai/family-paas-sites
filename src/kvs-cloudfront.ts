// Registers the pure-JS SigV4a signer. The cloudfront-keyvaluestore data-plane
// API only advertises the sigv4a auth scheme, and the SDK does not bundle a
// signer by default; without this import the first KVS call throws "Neither
// CRT nor JS SigV4a implementation is available". (The CRT variant ships a
// native module, so the WASM/JS package is the one that bundles cleanly.)
import "@aws-sdk/signature-v4a";
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  UpdateKeysCommand,
  type CloudFrontKeyValueStoreClientConfig,
  type DeleteKeyRequestListItem,
  type PutKeyRequestListItem,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import { assertKvsEntry, type KvsWriter } from "./kvs.js";

/**
 * Writes single key/value pairs into the CloudFront KeyValueStore used by the
 * viewer-request routing function.
 *
 * Keys are modified through the CloudFront KeyValueStore data-plane API
 * (cloudfront-keyvaluestore `UpdateKeys`), NOT the CloudFront management
 * `UpdateKeyValueStore` call - that one only edits the store's comment and
 * silently ignores Puts/Deletes. `UpdateKeys` is ETag-conditional; a
 * ConflictException means another writer won the race, so re-read the ETag and
 * retry.
 */

export interface KvsKeyClient {
  send(
    command: DescribeKeyValueStoreCommand | GetKeyCommand | UpdateKeysCommand,
  ): Promise<unknown>;
}

const MAX_ATTEMPTS = 5;

function errorName(error: unknown): string {
  return typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: string }).name)
    : "";
}

function isConflict(error: unknown): boolean {
  return errorName(error) === "ConflictException";
}

/** The bulk API rejects a Deletes entry for a key that isn't there. */
function isMissingKey(error: unknown): boolean {
  const name = errorName(error);
  return name === "ValidationException" || name === "ResourceNotFoundException";
}

function isNotFound(error: unknown): boolean {
  return errorName(error) === "ResourceNotFoundException";
}

export class CloudFrontKvsWriter implements KvsWriter {
  private readonly client: KvsKeyClient;

  constructor(
    private readonly kvsArn: string,
    client?: KvsKeyClient,
    config: CloudFrontKeyValueStoreClientConfig = {},
  ) {
    this.client = client ?? new CloudFrontKeyValueStoreClient(config);
  }

  async put(key: string, value: string): Promise<void> {
    assertKvsEntry(key, value);
    await this.update({ Puts: [{ Key: key, Value: value }] });
  }

  async delete(key: string): Promise<void> {
    try {
      await this.update({ Deletes: [{ Key: key }] });
    } catch (error) {
      // Deleting a key that is already gone should be a no-op (e.g. retrying a
      // delete_site whose first attempt failed before the KVS write landed).
      if (!isMissingKey(error)) throw error;
      if (await this.keyExists(key)) throw error;
    }
  }

  private async keyExists(key: string): Promise<boolean> {
    try {
      await this.client.send(new GetKeyCommand({ KvsARN: this.kvsArn, Key: key }));
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  private async update(change: {
    Puts?: PutKeyRequestListItem[];
    Deletes?: DeleteKeyRequestListItem[];
  }): Promise<void> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const described = (await this.client.send(
        new DescribeKeyValueStoreCommand({ KvsARN: this.kvsArn }),
      )) as { ETag?: string };
      if (!described.ETag) throw new Error("KeyValueStore has no ETag");
      try {
        await this.client.send(
          new UpdateKeysCommand({
            KvsARN: this.kvsArn,
            IfMatch: described.ETag,
            ...(change.Puts ? { Puts: change.Puts } : {}),
            ...(change.Deletes ? { Deletes: change.Deletes } : {}),
          }),
        );
        return;
      } catch (error) {
        if (!isConflict(error) || attempt === MAX_ATTEMPTS - 1) throw error;
      }
    }
  }
}
