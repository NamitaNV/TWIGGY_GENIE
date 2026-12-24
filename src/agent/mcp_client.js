import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * A real MCP client over Streamable HTTP using the official SDK.
 * Genie calls the exact same /mcp tools that Claude / Cursor / MCP Inspector call.
 */
export async function connectGenieMcp(baseUrl, token) {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl.replace(/\/$/, '')}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'genie-web-agent', version: '1.0.0' });
  await client.connect(transport);

  return {
    listTools: () => client.listTools(),
    async call(name, args = {}) {
      const response = await client.callTool({ name, arguments: args });
      let structured = response.structuredContent;
      if (!structured && Array.isArray(response.content)) {
        const text = response.content.find((c) => c.type === 'text')?.text;
        if (text) {
          try { structured = JSON.parse(text); } catch { structured = { message: text }; }
        }
      }
      return { isError: Boolean(response.isError), ...(structured || {}) };
    },
    close: () => client.close(),
  };
}
