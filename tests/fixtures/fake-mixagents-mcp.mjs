#!/usr/bin/env node

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import readline from 'node:readline';

const statePath = process.env.FAKE_MIXAGENTS_STATE;
if (!statePath) throw new Error('FAKE_MIXAGENTS_STATE is required');
await mkdir(dirname(statePath), { recursive: true });

const generatedBrokerConfigPath = process.env.MIXAGENTS_BROKER_CONFIG;
let generatedBrokerConfig;
if (generatedBrokerConfigPath) {
  generatedBrokerConfig = JSON.parse(await readFile(generatedBrokerConfigPath, 'utf8'));
}
let credentialNames = [];
let credentialFingerprints = {};
try {
  const credentials = JSON.parse(process.env.MIXAGENTS_BROKER_CREDENTIALS_JSON ?? '{}');
  credentialNames = Object.keys(credentials);
  credentialFingerprints = Object.fromEntries(
    credentialNames
      .filter(name => typeof process.env[name] === 'string' && process.env[name])
      .map(name => [
        name,
        createHash('sha256').update(process.env[name]).digest('hex').slice(0, 16),
      ]),
  );
} catch {
  credentialNames = [];
  credentialFingerprints = {};
}

let state = {
  calls: [],
  agents: {},
  nextAgent: 1,
  nextTurn: 1,
  processStarts: 0,
  routes: [
    {
      id: 'read-a',
      description: 'Read route A',
      provider: 'provider-a',
      model: 'model-a',
      tags: ['review'],
      available: true,
      missingEnvironment: [],
      maxAccess: 'read-only',
      backend: 'app_server',
      selectionReason: 'test',
      default: true,
    },
    {
      id: 'write-b',
      description: 'Write route B',
      provider: 'provider-b',
      model: 'model-b',
      tags: ['coding'],
      available: !process.env.FAKE_ROUTE_B_MISSING,
      missingEnvironment: process.env.FAKE_ROUTE_B_MISSING
        ? [process.env.FAKE_ROUTE_B_MISSING]
        : [],
      maxAccess: 'workspace-write',
      backend: 'app_server',
      selectionReason: 'test',
      default: false,
    },
  ],
};
try {
  state = { ...state, ...JSON.parse(await readFile(statePath, 'utf8')) };
} catch {
  // First run.
}
state.processStarts = Number(state.processStarts ?? 0) + 1;
state.processId = process.pid;
const omitGeneratedOnce =
  process.env.FAKE_MIXAGENTS_OMIT_GENERATED_ROUTE_ONCE === '1' &&
  state.processStarts === 1;
if (
  generatedBrokerConfig?.routes &&
  process.env.FAKE_MIXAGENTS_OMIT_GENERATED_ROUTE !== '1' &&
  !omitGeneratedOnce
) {
  state.routes = Object.entries(generatedBrokerConfig.routes).map(([id, route]) => ({
    id,
    description: route.description ?? id,
    provider: route.provider,
    model: route.model,
    tags: route.tags ?? [],
    available: !route.envKey || credentialNames.includes(route.envKey),
    missingEnvironment: route.envKey && !credentialNames.includes(route.envKey)
      ? [route.envKey]
      : [],
    maxAccess: route.maxAccess ?? 'read-only',
    backend: 'app_server',
    selectionReason: 'generated test route',
    default: generatedBrokerConfig.defaultRoute === id,
  }));
}
state.lastCredentialProvider = process.env.MIXAGENTS_CREDENTIAL_PROVIDER ?? null;
state.lastCredentialSource = process.env.MIXAGENTS_CREDENTIAL_SOURCE ?? null;
state.brokerConfigPath = generatedBrokerConfigPath ?? null;
state.credentialNames = credentialNames;
state.credentialFingerprints = credentialFingerprints;
state.proxyEnvironmentNames = Object.keys(process.env)
  .filter(name => /^(?:http|https|all)_proxy$/iu.test(name) && process.env[name])
  .sort();
for (const agent of Object.values(state.agents)) {
  agent.events ??= [];
  agent.nextEventSeq ??= 1;
  agent.droppedThrough ??= 0;
}

const pending = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function tool(id, value, isError = false) {
  result(id, {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
  });
}

let persistTail = Promise.resolve();
function persist() {
  const contents = `${JSON.stringify(state, null, 2)}\n`;
  const operation = persistTail.then(async () => {
    const temporary = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, statePath);
  });
  persistTail = operation.catch(() => {});
  return operation;
}

function agentPayload(agent, status = agent.status) {
  return {
    agentId: agent.agentId,
    route: agent.route,
    provider: agent.provider,
    model: agent.model,
    backend: 'app_server',
    status,
    eventCursor: agent.events.at(-1)?.seq ?? 0,
    eventStream: 'events-v1',
    ...(status === 'completed' ? { output: agent.lastMessage } : {}),
    ...(status === 'failed' ? { error: 'fake failure' } : {}),
  };
}

function appendEvent(agent, event) {
  const stored = { ...event, seq: agent.nextEventSeq++ };
  agent.events.push(stored);
  while (agent.events.length > 256) {
    const removed = agent.events.shift();
    agent.droppedThrough = removed.seq;
  }
  return stored;
}

function queueTextEvents(agent, text) {
  appendEvent(agent, { type: 'turn_started' });
  if (process.env.FAKE_MIXAGENTS_REASONING_PROGRESS === '1') {
    appendEvent(agent, {
      type: 'reasoning_summary_delta',
      text: 'checking the current workspace',
      itemId: `reasoning-${agent.agentId}`,
    });
  }
  for (const chunk of text.match(/.{1,6}/gsu) ?? [text]) {
    appendEvent(agent, { type: 'text_delta', text: chunk });
  }
}

async function handleTool(name, args, id) {
  const delayMs = Number(process.env.FAKE_MIXAGENTS_DELAY_MS ?? 0);
  if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
  state.calls.push({ tool: name, arguments: args });
  if (process.env.FAKE_MIXAGENTS_EXIT_ONCE === name && state.processStarts === 1) {
    await persist();
    process.exit(0);
  }
  if (name === 'routes') {
    await persist();
    return tool(id, { routes: state.routes });
  }
  if (name === 'spawn_agent') {
    if (!args || typeof args.route !== 'string' || !state.routes.some(route => route.id === args.route)) {
      await persist();
      return tool(id, { code: 'route_not_found', message: `route ${args?.route} not found` }, true);
    }
    const route = state.routes.find(item => item.id === args.route);
    if (args.access !== 'read-only' && route.maxAccess !== 'workspace-write') {
      await persist();
      return tool(id, { code: 'access_denied', message: `route ${route.id} is capped at read-only access` }, true);
    }
    const agentId = `agent-${state.nextAgent++}`;
    const agent = {
      agentId,
      route: route.id,
      provider: route.provider,
      model: route.model,
      status: 'running',
      cwd: args.cwd,
      task: args.task,
      access: args.access,
      lastMessage: `result:${args.task}`,
      events: [],
      nextEventSeq: 1,
      droppedThrough: 0,
    };
    queueTextEvents(agent, agent.lastMessage);
    state.agents[agentId] = agent;
    if (process.env.FAKE_MIXAGENTS_DROP_SPAWN_REPLY === '1') {
      await persist();
      process.exit(0);
    }
    await persist();
    return tool(id, agentPayload(agent));
  }
  if (name === 'list_agents') {
    if (process.env.FAKE_MIXAGENTS_SILENT_EVENT_STREAM === '1') {
      state.silentListCalls = Number(state.silentListCalls ?? 0) + 1;
      for (const item of Object.values(state.agents)) {
        if (state.silentListCalls >= 2 && item.status === 'running') {
          item.status = 'completed';
        }
      }
    }
    await persist();
    return tool(id, {
      agents: Object.values(state.agents).map(agent => agentPayload(agent)),
    });
  }
  const agentId = args?.agentId ?? args?.agentIds?.[0];
  const agent = agentId ? state.agents[agentId] : undefined;
  if (!agent) {
    await persist();
    return tool(id, { code: 'agent_not_found', message: `agent ${agentId} not found` }, true);
  }
  if (name === 'send') {
    agent.status = 'running';
    agent.lastMessage = `followup:${args.message}`;
    queueTextEvents(agent, agent.lastMessage);
    await persist();
    if (process.env.FAKE_MIXAGENTS_DROP_SEND_REPLY === '1') process.exit(0);
    return tool(id, agentPayload(agent));
  }
  if (name === 'read_agent_events') {
    const cursor = Number(args?.cursor ?? 0);
    const maxEvents = Math.min(500, Math.max(0, Number(args?.maxEvents ?? 100)));
    if (process.env.FAKE_MIXAGENTS_LOSE_FOLLOWUP_MAILBOX === '1' && maxEvents > 0 && agent.lastMessage.startsWith('followup:')) {
      await persist();
      return tool(id, { agentId, status: 'not_found', events: [] });
    }
    const events = maxEvents === 0
      ? []
      : agent.events.filter(event => event.seq > cursor).slice(0, maxEvents);
    if (process.env.FAKE_MIXAGENTS_SILENT_EVENT_STREAM === '1' && agent.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 5));
      const eventCursor = agent.events.at(-1)?.seq ?? 0;
      await persist();
      return tool(id, {
        agentId,
        events: [],
        nextCursor: cursor,
        eventCursor,
        status: 'running',
        done: false,
        cursorExpired: false,
        droppedThrough: agent.droppedThrough,
      });
    }
    if (maxEvents > 0 && agent.status === 'running') {
      agent.status = 'completed';
      appendEvent(agent, { type: 'turn_completed', status: 'completed' });
    }
    await persist();
    const eventCursor = agent.events.at(-1)?.seq ?? 0;
    return tool(id, {
      agentId,
      events,
      nextCursor: events.at(-1)?.seq ?? Math.max(cursor, eventCursor),
      eventCursor,
      status: agent.status,
      done: agent.status !== 'running' && agent.status !== 'starting',
      cursorExpired: cursor < agent.droppedThrough,
      droppedThrough: agent.droppedThrough,
    });
  }
  if (name === 'interrupt_agent') {
    agent.status = 'interrupted';
    await persist();
    return tool(id, agentPayload(agent));
  }
  if (name === 'wait_agent') {
    if (process.env.FAKE_MIXAGENTS_SILENT_EVENT_STREAM === '1') {
      state.silentWaitCalls = Number(state.silentWaitCalls ?? 0) + 1;
      if (state.silentWaitCalls === 1) {
        await persist();
        return tool(id, {
          timedOut: true,
          agents: [agentPayload(agent, 'running')],
        });
      }
    }
    agent.status = 'completed';
    await persist();
    return tool(id, {
      timedOut: false,
      agents: [agentPayload(agent)],
    });
  }
  return tool(id, { code: 'unknown_tool', message: name }, true);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    result(request.id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: {
        name: 'fake-mixagents-broker',
        version: process.env.FAKE_MIXAGENTS_SERVER_VERSION ?? '0.1.1-test',
      },
    });
    return;
  }
  if (request.method === 'notifications/initialized') return;
  if (request.method === 'tools/list') {
    result(request.id, {
      tools: [
        'routes',
        'spawn_agent',
        'send',
        'wait_agent',
        'read_agent_events',
        'interrupt_agent',
        'list_agents',
      ]
        .filter(name => name !== process.env.FAKE_MIXAGENTS_OMIT_TOOL)
        .map(name => ({ name, inputSchema: { type: 'object' } })),
    });
    return;
  }
  if (request.method === 'tools/call') {
    const id = request.id;
    void handleTool(request.params.name, request.params.arguments, id).catch(error => {
      tool(id, { code: 'fixture_error', message: error.message }, true);
    });
    return;
  }
  if (request.method === 'notifications/cancelled') {
    pending.get(request.params.requestId)?.();
  }
});
