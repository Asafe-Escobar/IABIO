/**
 * Minimal MCP client (Streamable HTTP transport) for "test" and "discover tools":
 * initialize → notifications/initialized → tools/list (paginated). Only reads the
 * tool list; never calls a tool. All traffic goes through `SafeHttp` (public
 * HTTPS, no redirects, size/time caps). What the server returns is data: names
 * are checked against `MCP_TOOL_NAME_PATTERN`, descriptions and schemas are capped.
 */
import { MCP_TOOL_NAME_PATTERN } from '@crm/shared';
import { SafeHttpError, type SafeHttp, type SafeHttpResponse } from './safe-http.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_TOOLS = 200;
const MAX_PAGES = 10;
const MAX_DESCRIPTION = 2000;
const MAX_SCHEMA_BYTES = 32_000;

export interface McpToolInfo {
  name: string;
  description: string | null;
  inputSchema: Record<string, unknown> | null;
}

export interface McpClient {
  listTools(url: string, token: string | null): Promise<McpToolInfo[]>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function statusError(res: SafeHttpResponse): SafeHttpError {
  if (res.status === 401 || res.status === 403) return new SafeHttpError('O servidor MCP recusou o token de acesso', res.status);
  if (res.status === 404) return new SafeHttpError('Endpoint MCP não encontrado nesta URL', res.status);
  return new SafeHttpError(`O servidor MCP respondeu HTTP ${res.status}`, res.status);
}

/** Reads the JSON-RPC response with `id` from a JSON or SSE body. */
function parseRpc(res: SafeHttpResponse, id: number): JsonRpcResponse {
  const type = String(res.headers['content-type'] ?? '');
  const candidates: unknown[] = [];
  try {
    if (type.includes('text/event-stream')) {
      for (const block of res.body.split(/\r?\n\r?\n/)) {
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (data) candidates.push(JSON.parse(data));
      }
    } else {
      candidates.push(JSON.parse(res.body));
    }
  } catch {
    throw new SafeHttpError('Resposta do servidor MCP não é JSON-RPC válido');
  }
  const flat = candidates.flatMap((c) => (Array.isArray(c) ? c : [c])) as JsonRpcResponse[];
  const msg = flat.find((m) => m && typeof m === 'object' && m.id === id);
  if (!msg) throw new SafeHttpError('Resposta do servidor MCP sem o resultado esperado');
  if (msg.error) throw new SafeHttpError(`O servidor MCP retornou erro JSON-RPC ${Number(msg.error.code) || ''}`.trim());
  return msg;
}

function cleanTool(raw: unknown): McpToolInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as { name?: unknown; description?: unknown; inputSchema?: unknown };
  if (typeof t.name !== 'string' || !MCP_TOOL_NAME_PATTERN.test(t.name)) return null;
  const description = typeof t.description === 'string' ? t.description.slice(0, MAX_DESCRIPTION) : null;
  let inputSchema: Record<string, unknown> | null = null;
  if (t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)) {
    const json = JSON.stringify(t.inputSchema);
    if (json.length <= MAX_SCHEMA_BYTES) inputSchema = JSON.parse(json) as Record<string, unknown>;
  }
  return { name: t.name, description, inputSchema };
}

export function createMcpClient(http: SafeHttp): McpClient {
  return {
    async listTools(url, token) {
      const base: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'user-agent': 'crm-api-mcp/1',
      };
      if (token) base.authorization = `Bearer ${token}`;
      let nextId = 1;
      const call = async (method: string, params: unknown, headers: Record<string, string>) => {
        const id = nextId++;
        const res = await http({ url, method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
        if (res.status < 200 || res.status >= 300) throw statusError(res);
        return { res, msg: parseRpc(res, id) };
      };

      const init = await call(
        'initialize',
        { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'crm-api', version: '1.0.0' } },
        base,
      );
      const session = init.res.headers['mcp-session-id'];
      const negotiated = (init.msg.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const headers: Record<string, string> = { ...base };
      if (typeof session === 'string' && session) headers['mcp-session-id'] = session;
      headers['mcp-protocol-version'] = typeof negotiated === 'string' ? negotiated : MCP_PROTOCOL_VERSION;

      const note = await http({ url, method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      if (note.status >= 400) throw statusError(note);

      const tools: McpToolInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES && tools.length < MAX_TOOLS; page++) {
        const { msg } = await call('tools/list', cursor ? { cursor } : {}, headers);
        const result = (msg.result ?? {}) as { tools?: unknown; nextCursor?: unknown };
        for (const raw of Array.isArray(result.tools) ? result.tools : []) {
          const t = cleanTool(raw);
          if (t && !tools.some((x) => x.name === t.name)) tools.push(t);
          if (tools.length >= MAX_TOOLS) break;
        }
        cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
        if (!cursor) break;
      }
      return tools;
    },
  };
}
