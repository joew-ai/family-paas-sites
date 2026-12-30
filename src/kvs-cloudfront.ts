import {
  CloudFrontClient,
  DescribeKeyValueStoreCommand,
  UpdateKeyValueStoreCommand,
  type CloudFrontClientConfig,
} from "@aws-sdk/client-cloudfront";
import { assertKvsEntry, type KvsWriter } from "./kvs.js";

/**
 * Writes single key/value pairs into the CloudFront KeyValueStore used by the
 * viewer-request routing function. UpdateKeyValueStore is ETag-conditional; a
 * concurrent writer causes a retry with a fresh ETag.
 */
export class CloudFrontKvsWriter implements KvsWriter {
  private readonly client: CloudFrontClient;

  constructor(
    private readonly storeName: string,
    config: CloudFrontClientConfig = {},
  ) {
    this.client = new CloudFrontClient(config);
  }

  async put(key: string, value: string): Promise<void> {
    assertKvsEntry(key, value);
    await this.update({ Puts: [{ Key: key, Value: value }] });
  }

  async delete(key: string): Promise<void> {
    await this.update({ Deletes: [{ Key: key }] });
  }

  private async update(change: {
    Puts?: { Key: string; Value: string }[];
    Deletes?: { Key: string }[];
  }): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const described = await this.client.send(
        new DescribeKeyValueStoreCommand({ Name: this.storeName }),
      );
      if (!described.ETag) throw new Error("KeyValueStore has no ETag");
      try {
        await this.client.send(
          new UpdateKeyValueStoreCommand({
            Name: this.storeName,
            IfMatch: described.ETag,
            Comment: "family-paas-sites KVS update",
            ...(change.Puts ? { Puts: change.Puts } : {}),
            ...(change.Deletes ? { Deletes: change.Deletes } : {}),
          }),
        );
        return;
      } catch (error) {
        const name =
          typeof error === "object" && error !== null && "name" in error
            ? (error as { name?: string }).name
            : "";
        if (name !== "PreconditionFailed" || attempt === 2) throw error;
      }
    }
  }
}
