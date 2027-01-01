import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { z } from "zod";
import { AuthError, SCOPE, type AuthContext } from "./auth.js";
import {
  createSite,
  deleteFiles,
  deleteSite,
  getSite,
  listSites,
  makePermanent,
  putFiles,
  setAccessCode,
  SiteError,
  type SiteDeps,
} from "./sites.js";

// Large enough for the advertised 2 MiB decoded upload once base64 inflation
// (4/3) and JSON overhead are included. API Gateway HTTP API accepts 10 MB.
export const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
// Newest first; the first entry is what initialize falls back to for an unknown
// requested version. 2026-07-28 (the stateless "modern" era, no initialize
// handshake, server/discover, _meta versioning) is not implemented here.
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_NAME = "family-paas-sites";
const SERVER_VERSION = "0.1.0";

export interface McpConfig {
  resource: string;
  issuer: string;
  allowedOrigins: string[];
  deps: SiteDeps;
  authenticate: (token: string) => Promise<AuthContext>;
  log?: (entry: Record<string, string | number>) => void;
}

interface Tool {
  name: string;
  description: string;
  schema: z.ZodType;
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: (input: never, ctx: { deps: SiteDeps; config: McpConfig }) => Promise<unknown>;
}

function tool<S extends z.ZodType>(t: {
  name: string;
  description: string;
  schema: S;
  annotations?: Tool["annotations"];
  handler: (input: z.infer<S>, ctx: { deps: SiteDeps; config: McpConfig }) => Promise<unknown>;
}): Tool {
  return {
    name: t.name,
    description: t.description,
    schema: t.schema,
    annotations: { openWorldHint: false, ...t.annotations },
    handler: t.handler as Tool["handler"],
  };
}

const EXPIRY_NOTE =
  "Sites expire 14 days after creation or their last update (any successful upload, file delete, or access-code change resets the window). A site stays forever only after make_site_permanent is called with the user's explicit confirmation.";

// CloudFront pushes a KeyValueStore change to every edge location on its own
// schedule (typically 10-45 s). Creation, the first upload, access-code
// changes and deletion all take effect at the edge only after that.
export const PROPAGATION_NOTE =
  "CloudFront takes up to about 45 seconds to publish slug and access-code changes to every edge location, so a new or just-updated site may return 404 (or keep its old access code) for that long. " +
  "Calling the site is not a sync signal. Before telling the user the site is ready, wait about 45 seconds (check the site's URL with curl and retry until it returns 200 with the right content, up to a minute) so you only announce a site you know is live; if that check is not possible, tell the user the site may take up to a minute to appear.";

export const TOOLS: Tool[] = [
  tool({
    name: "create_site",
    description:
      "Create a new static site at https://<slug>.sites.heywegner.com. " +
      "Slug: 1-63 lowercase letters, digits or hyphens, not starting/ending with a hyphen, not reserved (mcp, api, gate, www, admin) and not starting with '_'. " +
      "Sites are public by default; pass access_code to gate them behind a shared code (an access code is a simple gate, not identity: domains are public in DNS and certificate transparency). " +
      EXPIRY_NOTE +
      " Limits: 20 live sites, 500 files and 25 MB per site, 2 MB per file. Compute is not available yet. " +
      PROPAGATION_NOTE,
    schema: z.object({
      slug: z.string(),
      title: z.string().optional(),
      access_code: z.string().optional(),
    }),
    annotations: { destructiveHint: false, idempotentHint: false },
    handler: (input, { deps }) =>
      createSite(deps, {
        slug: input.slug,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.access_code !== undefined ? { access_code: input.access_code } : {}),
      }),
  }),
  tool({
    name: "put_files",
    description:
      "Upload or overwrite one or more files in a site. Each file needs a relative path (no leading '/', no '..', no '//', no segment starting with '__') and exactly one of content_text or content_base64. " +
      "content_type is inferred from the path extension when omitted. Files are served with Cache-Control: no-cache (ETag revalidation) unless immutable=true is set for content-addressed assets. " +
      "Each file is limited to 2 MiB, the decoded payload per call to 2 MiB (base64 inflates by a third) and 50 files. " +
      EXPIRY_NOTE +
      " " +
      PROPAGATION_NOTE,
    schema: z.object({
      slug: z.string(),
      files: z
        .array(
          z.object({
            path: z.string(),
            content_text: z.string().optional(),
            content_base64: z.string().optional(),
            content_type: z.string().optional(),
            immutable: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(50),
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: (input, { deps }) =>
      putFiles(deps, {
        slug: input.slug,
        files: input.files.map((file) => ({
          path: file.path,
          ...(file.content_text !== undefined ? { content_text: file.content_text } : {}),
          ...(file.content_base64 !== undefined ? { content_base64: file.content_base64 } : {}),
          ...(file.content_type !== undefined ? { content_type: file.content_type } : {}),
          ...(file.immutable !== undefined ? { immutable: file.immutable } : {}),
        })),
      }),
  }),
  tool({
    name: "delete_files",
    description: `Delete files from a site by path (1-100 paths per call). ${EXPIRY_NOTE} ${PROPAGATION_NOTE}`,
    schema: z.object({
      slug: z.string(),
      paths: z.array(z.string()).min(1).max(100),
    }),
    annotations: { destructiveHint: true, idempotentHint: true },
    handler: (input, { deps }) => deleteFiles(deps, { slug: input.slug, paths: input.paths }),
  }),
  tool({
    name: "set_access_code",
    description:
      "Set or remove the access code for a site. Pass a code (8-128 characters) to require visitors to enter it before viewing the site; pass null to make the site public again. " +
      "Changing the code immediately invalidates existing gate cookies. " +
      EXPIRY_NOTE +
      " " +
      PROPAGATION_NOTE,
    schema: z.object({ slug: z.string(), code: z.string().nullable() }),
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: (input, { deps }) => setAccessCode(deps, { slug: input.slug, code: input.code }),
  }),
  tool({
    name: "get_site",
    description: "Get a site's URL, expiry, file count, byte count and access-code status.",
    schema: z.object({ slug: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: (input, { deps }) => getSite(deps, input.slug),
  }),
  tool({
    name: "list_sites",
    description: "List all live sites with their URLs, expiry and access-code status.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: async (_input, { deps }) => ({ sites: await listSites(deps) }),
  }),
  tool({
    name: "delete_site",
    description:
      "Permanently delete a site and all of its files. Only call this after explicit user confirmation (unless the user already asked for deletion). " +
      "The site keeps answering for up to about 45 seconds while CloudFront publishes the removal to every edge location.",
    schema: z.object({ slug: z.string() }),
    annotations: { destructiveHint: true, idempotentHint: true },
    handler: (input, { deps }) => deleteSite(deps, input.slug),
  }),
  tool({
    name: "make_site_permanent",
    description:
      "Mark a site as permanent so the 14-day expiry sweep never deletes it. " +
      "IMPORTANT: only call this tool after the user has explicitly confirmed in this conversation that this specific site should be permanent — state the site's URL and ask first, and never infer or assume approval. " +
      "Pass the user's reason when they gave one; it is stored and shown by get_site. " +
      "Permanence cannot be undone through the MCP tools (the site still has to be deleted explicitly with delete_site). " +
      "At most 10 sites can be permanent at once.",
    schema: z.object({ slug: z.string(), reason: z.string().optional() }),
    annotations: { destructiveHint: true, idempotentHint: true },
    handler: (input, { deps }) =>
      makePermanent(deps, input.slug, input.reason !== undefined ? input.reason : undefined),
  }),
];

const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.number().int()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** Safe, bounded detail for the operator log when a tool throws unexpectedly. */
function errorDetail(error: unknown): Record<string, string | number> {
  if (!(error instanceof Error)) return { errorName: typeof error };
  const candidate = error as Error & { $metadata?: { httpStatusCode?: number } };
  const statusCode = candidate.$metadata?.httpStatusCode;
  return {
    errorName: error.name,
    ...(typeof statusCode === "number" ? { statusCode } : {}),
    errorMessage: error.message.replace(/\s+/g, " ").trim().slice(0, 200),
  };
}

function decodeBody(event: APIGatewayProxyEventV2): string {
  return event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "";
}

export function createMcpHandler(config: McpConfig) {
  const tools = new Map(TOOLS.map((t) => [t.name, t]));
  const log = config.log ?? (() => {});

  return async (
    event: APIGatewayProxyEventV2,
    context?: { lambdaRequestId?: string },
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const headers = Object.fromEntries(
      Object.entries(event.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const reply = (
      statusCode: number,
      body?: unknown,
      extra: Record<string, string> = {},
    ): APIGatewayProxyStructuredResultV2 => ({
      statusCode,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...extra,
      },
      body: body === undefined ? "" : JSON.stringify(body),
    });

    const path = event.rawPath;
    const method = event.requestContext.http.method;
    if (path !== "/mcp") return reply(404, { error: "Not found" });

    const origin = headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) {
      return reply(403, { error: "Origin denied" });
    }

    const challenge = `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`;
    try {
      const match = /^Bearer ([\x21-\x7e]+)$/i.exec(headers.authorization || "");
      if (!match || match[1].length > 512) throw new AuthError("invalid_token");
      await config.authenticate(match[1]);
    } catch (error) {
      if (error instanceof AuthError && error.reason === "insufficient_scope") {
        return reply(403, { error: "Forbidden" }, {
          "www-authenticate": `${challenge}, error="insufficient_scope"`,
        });
      }
      if (error instanceof AuthError && error.reason === "insufficient_permissions") {
        return reply(403, { error: "Forbidden" });
      }
      return reply(401, { error: "Unauthorized" }, { "www-authenticate": challenge });
    }

    if (method !== "POST") return reply(405, undefined, { allow: "POST" });
    const protocolVersion = headers["mcp-protocol-version"];
    if (protocolVersion && !PROTOCOL_VERSIONS.includes(protocolVersion)) {
      // Structured UnsupportedProtocolVersionError: lets newer clients (notably
      // 2026-07-28, which is not supported) fall back to a version we do serve.
      return reply(400, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { supported: PROTOCOL_VERSIONS, requested: protocolVersion },
        },
      });
    }
    if (!headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      return reply(415, { error: "JSON required" });
    }
    if (
      !headers.accept?.includes("application/json") ||
      !headers.accept.includes("text/event-stream")
    ) {
      return reply(406, { error: "Accept JSON and event-stream required" });
    }
    if ((event.body?.length || 0) > 4 * Math.ceil(MAX_REQUEST_BYTES / 3)) {
      return reply(413, { error: "Request too large" });
    }
    const body = decodeBody(event);
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      return reply(413, { error: "Request too large" });
    }

    const error = (id: string | number | null, code: number, message: string) =>
      reply(200, { jsonrpc: "2.0", id, error: { code, message } });

    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return reply(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) {
      return reply(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request" },
      });
    }
    const { id, method: rpc, params } = parsed.data;
    // Notifications never execute tools, including malformed tools/call without an id.
    if (id === undefined) {
      return rpc.startsWith("notifications/")
        ? reply(202)
        : reply(400, { error: "Request id required" });
    }

    if (rpc === "initialize") {
      const init = z
        .object({
          protocolVersion: z.string(),
          capabilities: z.object({}),
          clientInfo: z.object({ name: z.string(), version: z.string() }),
        })
        .safeParse(params);
      if (!init.success) return error(id, -32602, "Invalid initialize parameters");
      return reply(200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(init.data.protocolVersion)
            ? init.data.protocolVersion
            : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
    }
    if (rpc === "ping") return reply(200, { jsonrpc: "2.0", id, result: {} });

    if (rpc === "tools/list") {
      return reply(200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: z.toJSONSchema(t.schema),
            annotations: t.annotations,
            securitySchemes: [{ type: "oauth2", scopes: [SCOPE] }],
          })),
        },
      });
    }

    if (rpc !== "tools/call") return error(id, -32601, "Method not found");
    const toolName = params?.name;
    if (typeof toolName !== "string") return error(id, -32602, "Unknown tool");
    const selected = tools.get(toolName);
    if (!selected) return error(id, -32602, "Unknown tool");
    const input = selected.schema.safeParse(params?.arguments ?? {});
    if (!input.success) return error(id, -32602, "Invalid tool arguments");

    try {
      const result = await selected.handler(input.data as never, { deps: config.deps, config });
      const structured =
        result !== null && typeof result === "object" && !Array.isArray(result);
      return reply(200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result) }],
          ...(structured ? { structuredContent: result } : {}),
          isError: false,
        },
      });
    } catch (failure) {
      if (failure instanceof SiteError) {
        return reply(200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            structuredContent: { error: { code: failure.code, message: failure.message } },
            content: [{ type: "text", text: failure.message }],
          },
        });
      }
      log({
        event: "tool_failure",
        tool: toolName,
        ...errorDetail(failure),
        ...(context?.lambdaRequestId ? { lambdaRequestId: context.lambdaRequestId } : {}),
      });
      return reply(200, {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          structuredContent: { error: { code: "internal_error", message: "Unexpected error." } },
          content: [{ type: "text", text: "Unexpected error." }],
        },
      });
    }
  };
}
