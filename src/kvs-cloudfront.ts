import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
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
  send(command: DescribeKeyValueStoreCommand | UpdateKeysCommand): Promise<unknown>;
}

const MAX_ATTEMPTS = 5;

function isConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: string }).name === "ConflictException"
  );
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
    await this.update({ Deletes: [{ Key: key }] });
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
