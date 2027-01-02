import type { NewSessionRequest } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { factoryConversationId, factoryMcpLaunch, findPaperFactoryInstallation, resolvePaperFactoryWorkspace, runtimeEnvironment } from './paper-factory';

export const FACTORY_MCP_NAME = 'arg_bridge_paper_factory';

interface FactoryMcpOptions {
  configPath: string;
  profile: string;
  workspace: string;
  scope?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ManagedPaperFactoryMcp {
  descriptor: Extract<NewSessionRequest['mcpServers'][number], { type: 'http' }>;
  codexConfig: { mcp_servers: Record<string, { url: string; http_headers: Record<string, string> }> };
  allowTurn(signal: AbortSignal): () => void;
  close(): Promise<void>;
}

export async function openManagedPaperFactoryMcp(input: FactoryMcpOptions): Promise<ManagedPaperFactoryMcp | undefined> {
  const { configPath, profile, workspace, env = process.env } = input;
  const sessionId = input.scope ? factoryConversationId(profile, input.scope) : undefined;
  const installed = await findPaperFactoryInstallation(configPath, profile);
  if (installed?.scope !== 'shared' || !installed.installation.enabled) return undefined;
  const target = await resolvePaperFactoryWorkspace(configPath, profile, workspace);
  if (!target || target.directory !== installed.directory) return undefined;
  const { directory, selection, dataDirectory } = target;
  const identity = await stat(selection.workspace, { bigint: true });
  const token = `Bearer ${randomBytes(32).toString('hex')}`;
  const authorization = Buffer.from(token);
  const controller = new AbortController();
  let activeTurn: AbortSignal | undefined;
  let connecting: Promise<Client> | undefined;

  async function currentWorkspace() {
    const fresh = await resolvePaperFactoryWorkspace(configPath, profile, workspace);
    if (!fresh || fresh.directory !== directory || fresh.selection.revision !== selection.revision ||
        fresh.selection.node !== selection.node || fresh.selection.workspace !== selection.workspace) return false;
    const current = await stat(selection.workspace, { bigint: true });
    return current.dev === identity.dev && current.ino === identity.ino;
  }

  async function connectFactory() {
    const launch = await factoryMcpLaunch(directory, selection, undefined, env, dataDirectory);
    controller.signal.throwIfAborted();
    const client = new Client({ name: FACTORY_MCP_NAME, version: '1' });
    const transport = new StdioClientTransport({ ...launch, cwd: selection.workspace, stderr: 'ignore',
      env: Object.fromEntries(Object.entries(runtimeEnvironment(env)).flatMap(([key, value]) => value === undefined ? [] : [[key, value]])) });
    try {
      await client.connect(transport, { timeout: 6000, signal: controller.signal });
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  function factoryError(text: string) {
    return { isError: true as const, content: [{ type: 'text' as const, text }] };
  }

  let address = '';
  const http = createServer({ requestTimeout: 30_000, headersTimeout: 5000 }, async (req, res) => {
    const received = Buffer.from(req.headers.authorization ?? '');
    if (req.url !== '/mcp' || req.headers.host !== address || req.headers.origin ||
        received.length !== authorization.length || !timingSafeEqual(received, authorization)) {
      res.writeHead(404).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = new Server({ name: FACTORY_MCP_NAME, version: '1' }, { capabilities: { tools: {} },
      instructions: 'Paper Factory is bound to this Bridge workspace. Use its state and tools only for authorized research; never retry unknown side effects.' });
    server.setRequestHandler(ListToolsRequestSchema, async (_request, context) => {
      if (controller.signal.aborted || !await currentWorkspace().catch(() => false)) return { tools: [] };
      const client = await (connecting ??= connectFactory());
      return client.listTools(undefined, { signal: AbortSignal.any([context.signal, controller.signal]), timeout: 6000 });
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, context) => {
      const turn = activeTurn;
      if (!turn || turn.aborted || controller.signal.aborted) return factoryError('No authorized active Bridge Factory turn');
      if (!/^pf_[a-z_]{1,42}$/u.test(params.name) ||
          (params.arguments?.workspacePath !== undefined && params.arguments.workspacePath !== selection.workspace)) {
        return factoryError('Paper Factory tool is restricted to the current session workspace');
      }
      const guided = params.name === 'pf_workflow' && sessionId;
      if (guided && params.arguments?.sessionId !== undefined && params.arguments.sessionId !== sessionId) {
        return factoryError('Paper Factory workflow authorization is bound to the current Bridge conversation');
      }
      try {
        if (!await currentWorkspace()) return factoryError('Paper Factory installation or workspace changed; reopen the connection');
        const client = await (connecting ??= connectFactory());
        const signal = AbortSignal.any([turn, controller.signal, context.signal]);
        if (!await currentWorkspace()) return factoryError('Paper Factory installation or workspace changed; reopen the connection');
        signal.throwIfAborted();
        return await client.callTool(guided ? { ...params, arguments: { ...params.arguments, sessionId } } : params,
          undefined, { signal, timeout: 90_000 });
      } catch {
        return factoryError('Paper Factory call did not confirm a result. Inspect existing task handles before retrying.');
      }
    });
    res.once('close', () => { void server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await new Promise<void>((accept, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      const bound = http.address();
      if (!bound || typeof bound === 'string') return reject(new Error('Paper Factory MCP did not bind to loopback'));
      address = `127.0.0.1:${bound.port}`;
      http.removeListener('error', reject);
      accept();
    });
  });
  http.unref();
  const url = `http://${address}/mcp`;
  let closing: Promise<void> | undefined;
  return {
    descriptor: { type: 'http', name: FACTORY_MCP_NAME, url, headers: [{ name: 'Authorization', value: token }] },
    codexConfig: { mcp_servers: { [FACTORY_MCP_NAME]: { url, http_headers: { Authorization: token } } } },
    allowTurn(signal) {
      if (activeTurn) throw new Error('Paper Factory already has an active Bridge turn');
      const turn = new AbortController();
      const current = AbortSignal.any([signal, turn.signal]);
      activeTurn = current;
      return () => { turn.abort(); if (activeTurn === current) activeTurn = undefined; };
    },
    close() {
      controller.abort();
      closing ??= Promise.all([
        new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }),
        connecting?.then(client => client.close()).catch(() => {}),
      ]).then(() => {});
      return closing;
    },
  };
}
