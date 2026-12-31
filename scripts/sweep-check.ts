/**
 * Live check for the expiry sweep and its EventBridge Scheduler target.
 * Run with an operator session in joe-workload (AWS CLI credentials available).
 *
 * It writes an already-expired site row straight into the metadata table plus
 * a probe object under its S3 prefix, invokes the sweep Lambda through the
 * published `live` alias, and confirms the row, the objects and the KVS entry
 * handling clean up. Everything it creates is deleted; if the check fails the
 * leftover slug is printed so it can be removed by hand.
 *
 * Usage:
 *   SITES_BUCKET=$(terraform -chdir=terraform output -raw content_bucket) \
 *   npm run sweep:check
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TABLE = process.env.SITES_TABLE ?? "sites-data-prod";
const BUCKET = process.env.SITES_BUCKET ?? "";
const FUNCTION = process.env.SITES_SWEEP_FUNCTION ?? "sites-sweep-prod";
const SCHEDULE = process.env.SITES_SWEEP_SCHEDULE ?? "sites-sweep-prod";
const KVS_NAME = process.env.SITES_KVS_NAME ?? "sites-routing-prod";

if (!BUCKET) {
  console.error("Set SITES_BUCKET (terraform output content_bucket)");
  process.exit(2);
}

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${name}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function aws(args: string[]): string {
  return execFileSync("aws", args, { encoding: "utf8" });
}

function awsJson<T>(args: string[]): T {
  const out = aws([...args, "--output", "json"]);
  return JSON.parse(out) as T;
}

function awsFails(args: string[]): boolean {
  try {
    execFileSync("aws", args, { encoding: "utf8", stdio: "pipe" });
    return false;
  } catch {
    return true;
  }
}

const slug = `sweep-check-${Date.now().toString(36)}`;
const now = new Date().toISOString();
const record = {
  slug,
  createdAt: now,
  updatedAt: now,
  expiresAt: "2020-01-01T00:00:00.000Z",
  permanent: false,
  compute: false,
  fileCount: 1,
  byteCount: 5,
  files: { "probe.txt": 5 },
};

const dir = mkdtempSync(join(tmpdir(), "sweep-check-"));
const itemFile = join(dir, "item.json");
const bodyFile = join(dir, "probe.txt");
const outFile = join(dir, "sweep-out.json");

try {
  writeFileSync(
    itemFile,
    JSON.stringify({
      pk: { S: "SITE" },
      sk: { S: slug },
      data: { S: JSON.stringify(record) },
    }),
  );
  aws(["dynamodb", "put-item", "--table-name", TABLE, "--item", `file://${itemFile}`]);
  check("seeded expired site row", true, slug);

  writeFileSync(bodyFile, "probe");
  aws([
    "s3api",
    "put-object",
    "--bucket",
    BUCKET,
    "--key",
    `sites/${slug}/probe.txt`,
    "--body",
    bodyFile,
  ]);
  check("seeded probe object", true);

  const schedule = awsJson<{ Target?: { Arn?: string } }>([
    "scheduler",
    "get-schedule",
    "--name",
    SCHEDULE,
  ]);
  check(
    "scheduler targets the live alias",
    typeof schedule.Target?.Arn === "string" && schedule.Target.Arn.endsWith(":live"),
    schedule.Target?.Arn ?? "missing",
  );

  aws([
    "lambda",
    "invoke",
    "--function-name",
    FUNCTION,
    "--qualifier",
    "live",
    "--payload",
    "{}",
    "--cli-binary-format",
    "raw-in-base64-out",
    outFile,
  ]);
  const sweep = JSON.parse(readFileSync(outFile, "utf8")) as {
    deleted_sites?: string[];
    deleted_objects?: number;
  };
  check(
    "sweep reports the expired site",
    Array.isArray(sweep.deleted_sites) && sweep.deleted_sites.includes(slug),
    JSON.stringify(sweep),
  );

  const row = awsJson<{ Item?: unknown }>([
    "dynamodb",
    "get-item",
    "--table-name",
    TABLE,
    "--key",
    JSON.stringify({ pk: { S: "SITE" }, sk: { S: slug } }),
  ]);
  check("metadata row removed", row.Item === undefined);

  check(
    "probe object removed",
    awsFails(["s3api", "head-object", "--bucket", BUCKET, "--key", `sites/${slug}/probe.txt`]),
  );

  // The KVS entry is best-effort (there was none for this seeded slug); just
  // confirm the KVS still answers so we know the sweep did not corrupt it.
  const kvs = awsJson<{ ETag?: string }>([
    "cloudfront",
    "describe-key-value-store",
    "--name",
    KVS_NAME,
  ]);
  check("key value store still healthy", typeof kvs.ETag === "string");

  console.log(failures === 0 ? "\nSWEEP CHECK PASS" : `\nSWEEP CHECK FAILED (${failures})`);
  if (failures > 0) console.error(`leftover slug if anything remains: ${slug}`);
  process.exitCode = failures === 0 ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
