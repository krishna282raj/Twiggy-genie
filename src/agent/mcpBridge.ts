// The agent talks to Twiggy through the real MCP endpoint (same door external assistants use), with the user's own token.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolDecl } from "./llm";

export interface McpSession {
  tools: ToolDecl[];
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any }>;
  close(): Promise<void>;
}

export async function openMcp(baseUrl: string, token: string): Promise<McpSession> {
  const client = new Client({ name: "twiggy-genie", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  const listed = await client.listTools();
  const tools: ToolDecl[] = listed.tools.map((t) => {
    const { $schema, ...schema } = (t.inputSchema ?? { type: "object", properties: {} }) as any;
    return { name: t.name, description: t.description, parametersJsonSchema: schema };
  });
  return {
    tools,
    async call(name, args) {
      const r: any = await client.callTool({ name, arguments: args });
      let data: any = r.structuredContent;
      if (!data) {
        const text = (r.content ?? []).find((c: any) => c.type === "text")?.text ?? "";
        try { data = JSON.parse(text); } catch { data = { text }; }
      }
      return { isError: !!r.isError, data };
    },
    close: () => client.close(),
  };
}
