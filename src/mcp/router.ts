import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Router } from "express";
import { bearerFrom, userFromToken } from "../lib/auth";
import { createMcpServer } from "./server";

// Remote MCP server, Streamable HTTP, stateless: every request is authenticated on its own and gets its own
// server bound to that user, so one user's tools can never touch another user's cart or orders.
export const mcpRouter = Router();

const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

mcpRouter.post("/", async (req, res) => {
  try {
    const token = bearerFrom(req);
    const user = token ? await userFromToken(token) : null;
    if (!user) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy"');
      return res.status(401).json(rpcError(-32001, "Unauthorized: send 'Authorization: Bearer <token>'. Get a test token from POST /api/eval/token."));
    }
    const server = createMcpServer(user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json(rpcError(-32603, "Internal server error"));
  }
});

// Stateless server: no SSE stream to open, no session to close.
const notAllowed = (_req: unknown, res: any) =>
  res.status(405).set("Allow", "POST").json(rpcError(-32000, "Method not allowed. Use POST."));
mcpRouter.get("/", notAllowed);
mcpRouter.delete("/", notAllowed);
