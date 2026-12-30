import { CloudFrontKvsWriter } from "../../src/kvs-cloudfront.js";
import { S3ObjectStore } from "../../src/objects.js";
import { DynamoStore } from "../../src/store.js";
import { createSweepHandler } from "../../src/sweep.js";

let run: ReturnType<typeof createSweepHandler> | undefined;

function build() {
  const table = process.env.SITES_TABLE;
  const bucket = process.env.SITES_BUCKET;
  const kvsName = process.env.SITES_KVS_NAME;
  if (!table || !bucket || !kvsName) throw new Error("Missing configuration");
  const deps = {
    store: new DynamoStore({ tableName: table }),
    objects: new S3ObjectStore(bucket),
    kvs: new CloudFrontKvsWriter(kvsName),
  };
  return createSweepHandler(deps, (entry) => console.log(JSON.stringify(entry)));
}

export const handler = async () => {
  if (!run) run = build();
  return run();
};
