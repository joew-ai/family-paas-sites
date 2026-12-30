import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { s256 } from "../../src/oauth.js";
import { ALLOWED_REDIRECT, PASSWORD, apiEvent, type World } from "./env.js";

type Handler = ReturnType<typeof import("../../src/http.js").createHttpHandler>;

export const VERIFIER = "v".repeat(43);
export const CHALLENGE = s256(VERIFIER);

export function formBody(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}

export async function authorizeCode(handler: Handler, clientId = "test-client"): Promise<string> {
  const response = await handler(
    apiEvent({
      method: "POST",
      path: "/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        response_type: "code",
        client_id: clientId,
        redirect_uri: ALLOWED_REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
        state: "xyz",
        password: PASSWORD,
      }),
    }),
  );
  if (response.statusCode !== 302) throw new Error(`authorize failed: ${response.statusCode}`);
  const location = new URL(response.headers!.location as string);
  return location.searchParams.get("code")!;
}

export async function exchangeCode(
  handler: Handler,
  code: string,
  verifier = VERIFIER,
): Promise<APIGatewayProxyStructuredResultV2> {
  return handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: ALLOWED_REDIRECT,
        client_id: "test-client",
      }),
    }),
  );
}

export async function getTokens(
  world: World,
  handler: Handler,
): Promise<{ access_token: string; refresh_token: string }> {
  const code = await authorizeCode(handler);
  const response = await exchangeCode(handler, code);
  if (response.statusCode !== 200) throw new Error(`token failed: ${response.statusCode}`);
  const body = JSON.parse(response.body!) as { access_token: string; refresh_token: string };
  return body;
}

export function mcpEvent(
  token: string | undefined,
  body: unknown,
  overrides: { headers?: Record<string, string>; method?: string } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(overrides.headers ?? {}),
  };
  return apiEvent({
    method: overrides.method ?? "POST",
    path: "/mcp",
    headers,
    body: JSON.stringify(body),
  });
}

export async function callTool(
  handler: Handler,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await handler(
    mcpEvent(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  );
  const body = JSON.parse(response.body!) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
    error?: { code: number; message: string };
  };
  return { response, body };
}
