import type { APIGatewayProxyHandlerV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { createGateHandler } from "../../src/gate.js";
import { DynamoStore } from "../../src/store.js";

let gateHandler: ReturnType<typeof createGateHandler> | undefined;

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    if (!gateHandler) {
      const table = process.env.SITES_TABLE;
      if (!table) throw new Error("Missing configuration: SITES_TABLE");
      gateHandler = createGateHandler({ store: new DynamoStore({ tableName: table }) });
    }
    return await gateHandler(event);
  } catch {
    const fallback: APIGatewayProxyStructuredResultV2 = {
      statusCode: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      body: "Service unavailable",
    };
    return fallback;
  }
};
