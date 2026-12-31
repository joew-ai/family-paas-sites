import test from "node:test";
import assert from "node:assert/strict";
import {
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  UpdateKeysCommand,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import { signatureV4aContainer } from "@smithy/signature-v4";
import { CloudFrontKvsWriter } from "../src/kvs-cloudfront.js";

test("importing the writer registers the pure-JS SigV4a signer", () => {
  // cloudfront-keyvaluestore's endpoint rules use sigv4a; without a registered
  // signer every DescribeKeyValueStore/UpdateKeys call throws at runtime.
  assert.equal(typeof signatureV4aContainer.SignatureV4a, "function");
});

const KVS_ARN = "arn:aws:cloudfront::123456789012:key-value-store/abc";

test("put/delete use the keyvaluestore data-plane UpdateKeys with the current ETag", async () => {
  const calls: unknown[] = [];
  const fake = {
    send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof DescribeKeyValueStoreCommand) return { ETag: "etag-1" };
      return {};
    },
  };
  const writer = new CloudFrontKvsWriter(KVS_ARN, fake);

  await writer.put("alpha", JSON.stringify({ g: 0 }));
  assert.equal(calls.length, 2, "describe then update");
  assert.ok(calls[0] instanceof DescribeKeyValueStoreCommand);
  assert.equal((calls[0] as DescribeKeyValueStoreCommand).input.KvsARN, KVS_ARN);
  assert.ok(calls[1] instanceof UpdateKeysCommand, "must use data-plane UpdateKeys, not UpdateKeyValueStore");
  assert.deepEqual((calls[1] as UpdateKeysCommand).input, {
    KvsARN: KVS_ARN,
    IfMatch: "etag-1",
    Puts: [{ Key: "alpha", Value: '{"g":0}' }],
  });

  calls.length = 0;
  await writer.delete("alpha");
  assert.deepEqual((calls[1] as UpdateKeysCommand).input, {
    KvsARN: KVS_ARN,
    IfMatch: "etag-1",
    Deletes: [{ Key: "alpha" }],
  });
});

test("ConflictException re-reads the ETag and retries", async () => {
  const calls: unknown[] = [];
  let etags = 0;
  let updates = 0;
  const fake = {
    send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof DescribeKeyValueStoreCommand) {
        etags += 1;
        return { ETag: `etag-${etags}` };
      }
      updates += 1;
      if (updates < 3) throw Object.assign(new Error("stale"), { name: "ConflictException" });
      return {};
    },
  };
  const writer = new CloudFrontKvsWriter(KVS_ARN, fake);
  await writer.put("beta", JSON.stringify({ g: 0 }));
  assert.equal(updates, 3);
  const lastUpdate = calls[calls.length - 1] as UpdateKeysCommand;
  assert.equal(lastUpdate.input.IfMatch, "etag-3");
});

test("non-conflict errors propagate immediately and conflicts are bounded", async () => {
  let updates = 0;
  const failing = {
    send: async (command: unknown) => {
      if (command instanceof DescribeKeyValueStoreCommand) return { ETag: "e" };
      updates += 1;
      throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    },
  };
  await assert.rejects(
    new CloudFrontKvsWriter(KVS_ARN, failing).put("x", "{}"),
    /denied/,
  );
  assert.equal(updates, 1, "no retry on non-conflict errors");

  let attempts = 0;
  const alwaysConflicts = {
    send: async (command: unknown) => {
      if (command instanceof DescribeKeyValueStoreCommand) return { ETag: "e" };
      attempts += 1;
      throw Object.assign(new Error("busy"), { name: "ConflictException" });
    },
  };
  await assert.rejects(new CloudFrontKvsWriter(KVS_ARN, alwaysConflicts).put("x", "{}"), /busy/);
  assert.equal(attempts, 5);
});

test("delete tolerates a key that is already gone", async () => {
  const calls: unknown[] = [];
  const fake = {
    send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof DescribeKeyValueStoreCommand) return { ETag: "e1" };
      if (command instanceof UpdateKeysCommand) {
        throw Object.assign(new Error("key not found"), { name: "ValidationException" });
      }
      if (command instanceof GetKeyCommand) {
        throw Object.assign(new Error("not found"), { name: "ResourceNotFoundException" });
      }
      return {};
    },
  };
  await new CloudFrontKvsWriter(KVS_ARN, fake).delete("alpha");
  const get = calls.find((c) => c instanceof GetKeyCommand) as GetKeyCommand;
  assert.ok(get, "checks existence with GetKey before swallowing the error");
  assert.equal(get.input.Key, "alpha");
});

test("delete still fails if the bulk delete errored but the key exists", async () => {
  const fake = {
    send: async (command: unknown) => {
      if (command instanceof DescribeKeyValueStoreCommand) return { ETag: "e1" };
      if (command instanceof UpdateKeysCommand) {
        throw Object.assign(new Error("unexpected"), { name: "ValidationException" });
      }
      if (command instanceof GetKeyCommand) return { Key: "alpha", Value: "{}" };
      return {};
    },
  };
  await assert.rejects(new CloudFrontKvsWriter(KVS_ARN, fake).delete("alpha"), /unexpected/);
});

test("non-missing-key delete errors propagate without a GetKey call", async () => {
  const calls: unknown[] = [];
  const fake = {
    send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof DescribeKeyValueStoreCommand) return { ETag: "e1" };
      throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    },
  };
  await assert.rejects(new CloudFrontKvsWriter(KVS_ARN, fake).delete("alpha"), /denied/);
  assert.equal(calls.some((c) => c instanceof GetKeyCommand), false);
});
