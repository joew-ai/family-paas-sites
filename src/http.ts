import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { createMcpHandler, type McpConfig } from "./mcp.js";
import {
  authorizationServerMetadata,
  handleAuthorize,
  handleDeviceAuthorization,
  handleDevicePage,
  handleRegister,
  handleRevoke,
  handleToken,
  protectedResourceMetadata,
  type OAuthConfig,
  type OAuthResult,
} from "./oauth.js";

export interface HttpConfig {
  issuer: string;
  resource: string;
  oauth: OAuthConfig;
  mcp: McpConfig;
}

function decodeBody(event: APIGatewayProxyEventV2): string {
  return event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "";
}

function toResult(result: OAuthResult): APIGatewayProxyStructuredResultV2 {
  const contentType = result.headers?.["content-type"] ?? "application/json";
  const serialized =
    result.body === undefined
      ? ""
      : typeof result.body === "string"
        ? result.body
        : JSON.stringify(result.body);
  return {
    statusCode: result.statusCode,
    headers: { "cache-control": "no-store", ...result.headers, "content-type": contentType },
    body: serialized,
  };
}

export function createHttpHandler(config: HttpConfig) {
  const mcp = createMcpHandler(config.mcp);

  return async (
    event: APIGatewayProxyEventV2,
    context?: { lambdaRequestId?: string },
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const path = event.rawPath;
    const method = event.requestContext.http.method;
    const headers = Object.fromEntries(
      Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const json = (statusCode: number, body: unknown, extra?: Record<string, string>) =>
      toResult({ statusCode, body, headers: extra });

    if (path === "/.well-known/oauth-protected-resource/mcp") {
      return method === "GET"
        ? json(
            200,
            protectedResourceMetadata({ issuer: config.issuer, resource: config.resource }),
          )
        : json(405, { error: "method_not_allowed" }, { allow: "GET" });
    }
    if (path === "/.well-known/oauth-authorization-server") {
      return method === "GET"
        ? json(200, authorizationServerMetadata(config.issuer))
        : json(405, { error: "method_not_allowed" }, { allow: "GET" });
    }

    const contentType = headers["content-type"];
    const body = decodeBody(event);
    if (path === "/authorize") {
      return toResult(
        await handleAuthorize(method, event.rawQueryString ?? "", body, contentType, config.oauth),
      );
    }
    if (path === "/token") {
      return method === "POST"
        ? toResult(
            await handleToken(body, contentType, config.oauth, headers.authorization),
          )
        : json(405, { error: "method_not_allowed" }, { allow: "POST" });
    }
    if (path === "/revoke") {
      return method === "POST"
        ? toResult(await handleRevoke(body, contentType, config.oauth))
        : json(405, { error: "method_not_allowed" }, { allow: "POST" });
    }
    if (path === "/register") {
      return method === "POST"
        ? toResult(await handleRegister(body, contentType, config.oauth))
        : json(405, { error: "method_not_allowed" }, { allow: "POST" });
    }
    if (path === "/device_authorization") {
      return method === "POST"
        ? toResult(await handleDeviceAuthorization(body, contentType, config.oauth))
        : json(405, { error: "method_not_allowed" }, { allow: "POST" });
    }
    if (path === "/device") {
      return toResult(
        await handleDevicePage(
          method,
          event.rawQueryString ?? "",
          body,
          contentType,
          config.oauth,
        ),
      );
    }
    if (path === "/mcp") return mcp(event, context);

    return json(404, { error: "Not found" });
  };
}
