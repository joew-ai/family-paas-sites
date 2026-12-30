import { readFileSync } from "node:fs";

const template = readFileSync(new URL("../../edge/site-router.js.tftpl", import.meta.url), "utf8");
const gateHostCheckSource = readFileSync(
  new URL("../../edge/gate-host-check.js", import.meta.url),
  "utf8",
);

export interface EdgeRequest {
  method: string;
  uri: string;
  headers: Record<string, { value: string }>;
  cookies: Record<string, { value: string }>;
}

export interface EdgeResponse {
  statusCode: number;
  statusDescription?: string;
  headers: Record<string, { value: string }>;
  body?: { encoding: string; data: string };
}

export interface SimOptions {
  kvs?: Record<string, string>;
  /** Value Terraform substitutes for `${mcp_origin}`; empty string disables the mcp host. */
  mcpOrigin?: string;
  /** CloudFront's KVS get() throws for a missing key; default true. */
  throwOnMissing?: boolean;
}

export interface SimResult {
  handler: (event: { request: EdgeRequest }) => Promise<EdgeRequest | EdgeResponse>;
  originCalls: Record<string, unknown>[];
}

export function loadEdgeRouter(options: SimOptions = {}): SimResult {
  const origins: Record<string, unknown>[] = [];
  const data = options.kvs ?? {};
  const fakeCf = {
    kvs: () => ({
      get: async (key: string) => {
        if (Object.prototype.hasOwnProperty.call(data, key)) return data[key];
        if (options.throwOnMissing ?? true) throw new Error("Key not found");
        return undefined;
      },
    }),
    updateRequestOrigin: (config: Record<string, unknown>) => {
      origins.push(config);
    },
  };
  const substituted = template
    .replaceAll("${mcp_origin}", (options.mcpOrigin ?? "").replaceAll("\\", "\\\\").replaceAll('"', '\\"'))
    .replace(/^import cf from ["']cloudfront["'];?\s*$/m, "");
  const handler = new Function("cf", `${substituted}\nreturn handler;`)(fakeCf) as SimResult["handler"];
  return { handler, originCalls: origins };
}

export function loadGateHostCheck(): SimResult["handler"] {
  return new Function(`${gateHostCheckSource}\nreturn handler;`)() as SimResult["handler"];
}

export function makeRequest(
  host: string,
  opts: {
    uri?: string;
    method?: string;
    cookies?: Record<string, string>;
  } = {},
): EdgeRequest {
  return {
    method: opts.method ?? "GET",
    uri: opts.uri ?? "/",
    headers: { host: { value: host } },
    cookies: Object.fromEntries(
      Object.entries(opts.cookies ?? {}).map(([k, v]) => [k, { value: v }]),
    ),
  };
}

export function isResponse(
  value: EdgeRequest | EdgeResponse,
): value is EdgeResponse {
  return typeof (value as EdgeResponse).statusCode === "number";
}
