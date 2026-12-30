import type { APIGatewayProxyHandlerV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { createAuthenticator } from "../../src/auth.js";
import { createHttpHandler, type HttpConfig } from "../../src/http.js";
import { CloudFrontKvsWriter } from "../../src/kvs-cloudfront.js";
import { S3ObjectStore } from "../../src/objects.js";
import { DynamoStore } from "../../src/store.js";

let httpHandler: ReturnType<typeof createHttpHandler> | undefined;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}

function jsonList(name: string, allowEmpty: boolean): string[] {
  const parsed: unknown = JSON.parse(required(name));
  if (!Array.isArray(parsed)) throw new Error(`Invalid list: ${name}`);
  if (!allowEmpty && parsed.length === 0) throw new Error(`Empty list: ${name}`);
  if (parsed.some((item) => typeof item !== "string" || !item)) {
    throw new Error(`Invalid list entry: ${name}`);
  }
  return parsed as string[];
}

function build(): HttpConfig {
  const issuer = required("SITES_ISSUER");
  const resource = required("SITES_RESOURCE");
  if (!issuer.startsWith("https://") || resource !== `${issuer}/mcp`) {
    throw new Error("Invalid issuer/resource configuration");
  }
  const store = new DynamoStore({ tableName: required("SITES_TABLE") });
  const deps = {
    store,
    objects: new S3ObjectStore(required("SITES_BUCKET")),
    kvs: new CloudFrontKvsWriter(required("SITES_KVS_NAME")),
  };
  const allowedSubjects = jsonList("OAUTH_ALLOWED_SUBJECTS", false);
  const allowedRedirects = jsonList("OAUTH_ALLOWED_REDIRECTS", true).map((value) => {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new Error("Redirect URIs must be HTTPS");
    return url.toString();
  });
  const allowedOrigins = jsonList("ALLOWED_ORIGINS", true);
  const passwordHash = required("OAUTH_PASSWORD_HASH");
  return {
    issuer,
    resource,
    oauth: {
      issuer,
      resource,
      allowedSubjects,
      allowedRedirects,
      passwordHash,
      store,
    },
    mcp: {
      issuer,
      resource,
      allowedOrigins,
      deps,
      authenticate: createAuthenticator(store, { allowedSubjects }),
      log: (entry) => console.error(JSON.stringify(entry)),
    },
  };
}

const unavailable = (): APIGatewayProxyStructuredResultV2 => ({
  statusCode: 503,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify({ error: "Service unavailable" }),
});

export const handler: APIGatewayProxyHandlerV2 = async (event, context) => {
  try {
    if (!httpHandler) httpHandler = createHttpHandler(build());
    return await httpHandler(event, { lambdaRequestId: context.awsRequestId });
  } catch (error) {
    console.error(JSON.stringify({ event: "mcp_init_failure", message: String(error) }));
    return unavailable();
  }
};
