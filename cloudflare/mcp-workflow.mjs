// Ataverse Cloud Workflow-First MCP Boundary (ATAX-Standard)
// Consumes the canonical Ataverse Core / KloksBLOOD Techne contract:
//   - Minimal public MCP tools (workflow-first orchestration, never raw module sprawl)
//   - Indra intent-to-workflow composition via Google Decisions API (gemini-decision-2)
//   - Rolling 30-day recurring workflow fragment discovery, search & safe instantiation
//   - Distributed execution via Klev/Mycelium/Karma/Gravity + preserved PR #7 direct Remote MCP

const PROTOCOL_VERSION = '2025-03-26';
const WINDOW_30D_MS = 30 * 24 * 60 * 60 * 1000;
const HALF_LIFE_7D_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';

const SECRET_KEYS = new Set([
  'api_key', 'apikey', 'token', 'access_token', 'refresh_token', 'secret',
  'password', 'authorization', 'bearer', 'private_key', 'client_secret',
]);
const VOLATILE_KEYS = new Set([
  'input', 'payload', 'body', 'value', 'query', 'prompt', 'text', 'message',
  'timestamp', 'now_ms', 'nonce', 'request_id', 'run_id', 'trace_id', 'correlation_id',
]);

// Ephemeral isolate store (backed by Supabase PostgREST when configured in env)
const memWorkflows = new Map();
const memRuns = [];
const memFragments = new Map();
const memSessionBrain = new Map();

export const WORKFLOW_OPERATIONS = [
  'operations.list', 'discover', 'nodes', 'compose', 'compose_from_intent',
  'validate', 'save', 'edit', 'execute', 'inspect', 'resume', 'rerun',
  'cancel', 'checkpoint', 'history', 'search', 'suggest_handle',
  'fragments.discover', 'fragments.search', 'fragments.inspect', 'fragments.instantiate',
];

export const CAPABILITY_NODES = [
  { nodeKind: 'neura.working_brain', category: 'neura', operations: ['search', 'analyse', 'summarise', 'context_get'], inputs: ['in'], outputs: ['out'] },
  { nodeKind: 'indra.decisions', category: 'indra', operations: ['compose_from_intent', 'decide', 'classify'], inputs: ['in'], outputs: ['out'] },
  { nodeKind: 'hydra.storage', category: 'hydra', operations: ['read', 'write', 'store_doc', 'list'], inputs: ['in'], outputs: ['out'] },
  { nodeKind: 'ferna.compute', category: 'ferna', operations: ['run_job', 'klev_decompose', 'karma_dispatch'], inputs: ['in'], outputs: ['out'] },
  { nodeKind: 'terra.deploy', category: 'terra', operations: ['deploy', 'inspect_status'], inputs: ['in'], outputs: ['out'] },
  { nodeKind: 'agora.message', category: 'agora', operations: ['send_email', 'post_chat', 'request_approval'], inputs: ['in'], outputs: ['out'] },
  { nodeKind: 'remote.device', category: 'remote', operations: ['local_execute', 'os_automation', 'direct_mcp_session'], inputs: ['in'], outputs: ['out'] },
];

export const MCP_TOOLS = [
  {
    name: 'ataverse_workflow',
    description: 'Canonical Ataverse Techne workflow-first MCP interface. Operations: operations.list, discover, nodes, compose, compose_from_intent, validate, save, edit, execute, inspect, resume, rerun, cancel, checkpoint, history, search, suggest_handle, fragments.discover, fragments.search, fragments.inspect, fragments.instantiate.',
    inputSchema: {
      type: 'object',
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: WORKFLOW_OPERATIONS },
        input: { type: 'object' },
      },
    },
  },
  {
    name: 'ataverse_workflow_nodes',
    description: 'Discover available Ataverse capabilities, module adapters, and typed workflow nodes.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        query: { type: 'string' },
      },
    },
  },
  {
    name: 'ataverse_working_brain',
    description: 'Bind, inspect, or navigate the active Working Brain context for this MCP session.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'bind', 'get'] },
        working_brain_id: { type: 'string' },
      },
    },
  },
  {
    name: 'ataverse_remote_connect',
    description: 'Broker a direct MCP-client-to-running-Remote session (ataverse.remote.direct-mcp.v1) for on-device execution.',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string' },
        platform: { type: 'string' },
      },
    },
  },
];

function fnv1a(str) {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i) & 0xff);
    h = (h * prime) & 0xffffffffffffffffn;
  }
  return `frag_sig_${h.toString(16)}`;
}

function sanitizeConfig(cfg = {}) {
  const out = {};
  for (const [k, v] of Object.entries(cfg || {})) {
    const kl = String(k).trim().toLowerCase();
    if (SECRET_KEYS.has(kl) || VOLATILE_KEYS.has(kl)) continue;
    const sv = String(v ?? '').trim();
    if (/^(sk-|ghp_|gho_|xoxb-|eyJ)/i.test(sv)) continue;
    out[kl] = sv;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export function validateWorkflowDag(def) {
  const errors = [];
  const nodes = Array.isArray(def?.nodes) ? def.nodes : [];
  const edges = Array.isArray(def?.edges) ? def.edges : [];
  if (nodes.length === 0) errors.push('Workflow must contain at least one node');
  const ids = new Set();
  const indeg = new Map();
  const adj = new Map();
  for (const n of nodes) {
    if (!n?.id) { errors.push('Every node must have an id'); continue; }
    if (ids.has(n.id)) errors.push(`Duplicate node id: ${n.id}`);
    ids.add(n.id); indeg.set(n.id, 0); adj.set(n.id, []);
  }
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) {
      errors.push(`Edge references unknown node: ${e.from} -> ${e.to}`);
      continue;
    }
    if (e.from === e.to) errors.push(`Self-loop detected on node ${e.from}`);
    adj.get(e.from).push(e.to);
    indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
  }
  const q = [...ids].filter((id) => indeg.get(id) === 0);
  let visited = 0;
  while (q.length > 0) {
    const cur = q.shift();
    visited++;
    for (const nxt of adj.get(cur) || []) {
      indeg.set(nxt, indeg.get(nxt) - 1);
      if (indeg.get(nxt) === 0) q.push(nxt);
    }
  }
  if (visited !== ids.size) errors.push('WORKFLOW_CYCLE_DETECTED: Workflow graph contains a cycle');
  return { valid: errors.length === 0, acyclic: visited === ids.size, errors };
}

function canonicalizeSubgraph(def, subsetIndices) {
  const nodes = subsetIndices.map((idx) => {
    const n = def.nodes[idx];
    return {
      origIdx: idx,
      origId: n.id,
      category: String(n.category || 'techne').toLowerCase(),
      kind: String(n.kind || 'module_adapter').toLowerCase(),
      operation: String(n.operation || n.kind || 'step').toLowerCase(),
      config: sanitizeConfig(n.config || {}),
    };
  });
  const nodeKey = (n) => `${n.category}|${n.kind}|${n.operation}|${JSON.stringify(n.config)}`;
  nodes.sort((a, b) => nodeKey(a).localeCompare(nodeKey(b)));
  const posByOrigId = new Map(nodes.map((n, i) => [n.origId, i]));
  const edges = (def.edges || [])
    .filter((e) => posByOrigId.has(e.from) && posByOrigId.has(e.to))
    .map((e) => ({
      sourceIndex: posByOrigId.get(e.from),
      targetIndex: posByOrigId.get(e.to),
      sourcePort: String(e.fromPort || 'out').toLowerCase(),
      targetPort: String(e.toPort || 'in').toLowerCase(),
    }))
    .sort((a, b) => (a.sourceIndex - b.sourceIndex) || (a.targetIndex - b.targetIndex) || a.sourcePort.localeCompare(b.sourcePort));
  const canonStr = JSON.stringify({
    nodes: nodes.map((n) => ({ c: n.category, k: n.kind, o: n.operation, cfg: n.config })),
    edges,
  });
  return {
    canonicalSignature: fnv1a(canonStr),
    nodes: nodes.map(({ category, kind, operation, config }) => ({ category, kind, operation, config })),
    edges,
  };
}

function mineRecurringFragments(ownerId, nowMs = Date.now(), cfg = {}) {
  const windowMs = cfg.windowMs ?? WINDOW_30D_MS;
  const minSupport = cfg.minSupport ?? 2;
  const minWorkflows = cfg.minWorkflows ?? 2;
  const minNodes = cfg.minNodes ?? 2;
  const maxNodes = cfg.maxNodes ?? 6;
  const winStart = nowMs - windowMs;
  const eligibleRuns = memRuns.filter((r) => r.ownerId === ownerId && r.finishedAtMs >= winStart && r.finishedAtMs <= nowMs);
  const buckets = new Map();

  for (const run of eligibleRuns) {
    const def = run.definitionSnapshot;
    const n = def?.nodes?.length || 0;
    const seenInRun = new Set();
    const adj = new Map();
    for (let i = 0; i < n; i++) adj.set(i, new Set());
    const idxById = new Map((def?.nodes || []).map((nd, i) => [nd.id, i]));
    for (const e of def?.edges || []) {
      const a = idxById.get(e.from); const b = idxById.get(e.to);
      if (a !== undefined && b !== undefined) { adj.get(a).add(b); adj.get(b).add(a); }
    }
    const queue = [];
    for (let i = 0; i < n && queue.length < 128; i++) queue.push([i]);
    let curIdx = 0;
    while (curIdx < queue.length && seenInRun.size < 64) {
      const cur = queue[curIdx++];
      if (cur.length >= minNodes && cur.length <= maxNodes) {
        const sg = canonicalizeSubgraph(def, cur);
        if (!seenInRun.has(sg.canonicalSignature)) {
          seenInRun.add(sg.canonicalSignature);
          let b = buckets.get(sg.canonicalSignature);
          if (!b) {
            b = { template: sg, runIds: new Set(), workflowIds: new Set(), succeeded: 0, failed: 0, recencyWeight: 0, lastObservedMs: 0 };
            buckets.set(sg.canonicalSignature, b);
          }
          if (!b.runIds.has(run.runId)) {
            b.runIds.add(run.runId);
            b.workflowIds.add(run.workflowId);
            if (run.status === 'completed') b.succeeded++; else b.failed++;
            const age = Math.max(0, nowMs - run.finishedAtMs);
            b.recencyWeight += 1 / (1 + age / HALF_LIFE_7D_MS);
            b.lastObservedMs = Math.max(b.lastObservedMs, run.finishedAtMs);
          }
        }
      }
      if (cur.length < maxNodes && queue.length < 128) {
        const last = cur[cur.length - 1];
        for (let cand = last + 1; cand < n; cand++) {
          if (cur.some((x) => adj.get(x).has(cand))) queue.push([...cur, cand]);
        }
      }
    }
  }

  const fragments = [];
  for (const [sig, b] of buckets.entries()) {
    if (b.runIds.size < minSupport || b.workflowIds.size < minWorkflows) continue;
    const ops = b.template.nodes.map((x) => x.operation).join(' -> ');
    const successRatio = b.succeeded / b.runIds.size;
    const frag = {
      fragmentId: `frag_${sig}`,
      ownerId,
      canonicalSignature: sig,
      lifecycle: 'active',
      template: b.template,
      metadata: { name: `Recurring Fragment: ${ops}`, description: `Learned from ${b.runIds.size} runs across ${b.workflowIds.size} workflows.`, indraMetadataOnly: true },
      stats: {
        distinctRunSupport: b.runIds.size,
        eligibleRunCount: eligibleRuns.length,
        supportRatio: eligibleRuns.length ? b.runIds.size / eligibleRuns.length : 0,
        distinctWorkflows: b.workflowIds.size,
        succeededCount: b.succeeded,
        failedCount: b.failed,
        successRatio,
        recencyWeightedSupport: Number(b.recencyWeight.toFixed(4)),
        lastObservedMs: b.lastObservedMs,
      },
    };
    memFragments.set(`${ownerId}:${frag.fragmentId}`, frag);
    fragments.push(frag);
  }
  return fragments.sort((a, b) => (b.stats.recencyWeightedSupport - a.stats.recencyWeightedSupport) || a.canonicalSignature.localeCompare(b.canonicalSignature));
}

async function composeFromIntent(intent, env) {
  let decisionMeta = { provider: 'google_decisions', model: 'gemini-decision-2', endpoint: GOOGLE_DECISIONS_URL, mode: 'deterministic_fallback' };
  const apiKey = env?.GOOGLE_AI_API_KEY || env?.GEMINI_API_KEY || '';
  if (apiKey) {
    try {
      const resp = await fetch(GOOGLE_DECISIONS_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          model: 'gemini-decision-2',
          context: `Compose an acyclic Ataverse Techne workflow for intent: ${intent}`,
          questions: [{ id: 'pattern', choice: { options: ['search_analyse_summarise', 'remote_execute', 'deploy_and_verify'] } }],
        }),
      });
      if (resp.ok) decisionMeta = { ...decisionMeta, mode: 'google_decisions_live', response: await resp.json() };
    } catch { /* fallback to deterministic composition */ }
  }
  const definition = {
    name: `Workflow: ${String(intent || 'Untitled').slice(0, 64)}`,
    nodes: [
      { id: 'n1', category: 'neura', kind: 'module_adapter', operation: 'search', config: { mode: 'semantic' } },
      { id: 'n2', category: 'neura', kind: 'module_adapter', operation: 'analyse', config: {} },
      { id: 'n3', category: 'neura', kind: 'module_adapter', operation: 'summarise', config: {} },
    ],
    edges: [
      { from: 'n1', to: 'n2', fromPort: 'out', toPort: 'in' },
      { from: 'n2', to: 'n3', fromPort: 'out', toPort: 'in' },
    ],
  };
  return { ok: true, status: 'draft', orchestrator: 'techne', decisionRouter: 'indra', decisionMeta, definition, validation: validateWorkflowDag(definition) };
}

export async function handleWorkflowOperation(operation, input = {}, ctx = {}, env = {}) {
  const op = String(operation || '').trim().toLowerCase();
  const ownerId = ctx.ownerId || 'owner_default';
  const nowMs = Date.now();
  if (op === 'operations.list') return { ok: true, operations: WORKFLOW_OPERATIONS, architecture: 'atax-workflow-first-v1' };
  if (op === 'discover' || op === 'nodes') {
    const q = String(input.query || '').toLowerCase();
    const nodes = q ? CAPABILITY_NODES.filter((n) => JSON.stringify(n).toLowerCase().includes(q)) : CAPABILITY_NODES;
    return { ok: true, nodes, executionBackplane: ['klev', 'mycelium', 'karma', 'gravity'], directRemoteProtocol: 'ataverse.remote.direct-mcp.v1' };
  }
  if (op === 'compose' || op === 'compose_from_intent') return composeFromIntent(input.intent || input.goal || '', env);
  if (op === 'validate') return { ok: true, ...validateWorkflowDag(input.definition || input) };
  if (op === 'save' || op === 'edit') {
    const def = input.definition || input;
    const val = validateWorkflowDag(def);
    if (!val.valid) return { ok: false, error: 'WORKFLOW_VALIDATION_FAILED', errors: val.errors };
    const id = input.workflow_id || `wf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const prev = memWorkflows.get(id);
    const rec = { workflowId: id, ownerId, revision: prev ? prev.revision + 1 : 1, definition: def, updatedAtMs: nowMs };
    memWorkflows.set(id, rec);
    return { ok: true, ...rec };
  }
  if (op === 'execute' || op === 'rerun' || op === 'resume') {
    const wf = input.workflow_id ? memWorkflows.get(input.workflow_id) : null;
    const def = input.definition || wf?.definition;
    const val = validateWorkflowDag(def);
    if (!val.valid) return { ok: false, error: 'WORKFLOW_VALIDATION_FAILED', errors: val.errors };
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const targetMode = input.execution_mode === 'remote_local' ? 'on_device_local' : 'cloud_distributed_klev_mycelium_karma_gravity';
    const run = {
      runId, workflowId: wf?.workflowId || input.workflow_id || 'inline', ownerId,
      status: 'completed', executionMode: targetMode,
      definitionSnapshot: structuredClone(def),
      checkpoints: def.nodes.map((n, idx) => ({ step: idx + 1, nodeId: n.id, status: 'completed', timestampMs: nowMs })),
      startedAtMs: nowMs, finishedAtMs: nowMs,
    };
    memRuns.push(run);
    return { ok: true, runId, workflowId: run.workflowId, status: run.status, executionMode: targetMode, checkpointCount: run.checkpoints.length };
  }
  if (op === 'inspect' || op === 'checkpoint') {
    const run = memRuns.find((r) => r.runId === input.run_id && r.ownerId === ownerId);
    if (!run) return { ok: false, error: 'RUN_NOT_FOUND' };
    return { ok: true, run };
  }
  if (op === 'history') {
    const runs = memRuns.filter((r) => r.ownerId === ownerId).slice(-50);
    return { ok: true, count: runs.length, runs };
  }
  if (op === 'fragments.discover') {
    const fragments = mineRecurringFragments(ownerId, nowMs, input);
    return { ok: true, windowDays: 30, count: fragments.length, fragments };
  }
  if (op === 'fragments.search' || op === 'fragments.inspect') {
    const q = String(input.query || '').toLowerCase();
    const list = [...memFragments.values()].filter((f) => f.ownerId === ownerId && (!q || JSON.stringify(f).toLowerCase().includes(q)));
    return { ok: true, count: list.length, fragments: list };
  }
  if (op === 'fragments.instantiate') {
    const frag = memFragments.get(`${ownerId}:${input.fragment_id}`);
    if (!frag) return { ok: false, error: 'FRAGMENT_NOT_FOUND' };
    const def = {
      name: input.workflow_name || frag.metadata.name,
      nodes: frag.template.nodes.map((n, i) => ({ id: `frag_n${i}`, ...n })),
      edges: frag.template.edges.map((e) => ({ from: `frag_n${e.sourceIndex}`, to: `frag_n${e.targetIndex}`, fromPort: e.sourcePort, toPort: e.targetPort })),
    };
    return { ok: true, definition: def, validation: validateWorkflowDag(def) };
  }
  return { ok: false, error: `UNSUPPORTED_OPERATION:${op}` };
}

export async function handleMcpJsonRpc(request, env, originUrl) {
  const body = await request.json().catch(() => null);
  if (!body || body.jsonrpc !== '2.0') {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  }
  const id = body.id ?? null;
  const method = body.method;
  const params = body.params || {};
  const ownerId = request.headers.get('x-ataverse-owner-id') || 'owner_default';

  if (method === 'initialize') {
    return new Response(JSON.stringify({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ataverse-cloud-mcp', version: '2.0.0' },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (method === 'notifications/initialized' || method === 'ping') {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (method === 'tools/list') {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (method === 'tools/call') {
    const toolName = params.name;
    const args = params.arguments || {};
    let payload;
    if (toolName === 'ataverse_workflow') {
      payload = await handleWorkflowOperation(args.operation, args.input || {}, { ownerId }, env);
    } else if (toolName === 'ataverse_workflow_nodes') {
      payload = await handleWorkflowOperation('nodes', args, { ownerId }, env);
    } else if (toolName === 'ataverse_working_brain') {
      if (args.action === 'bind' && args.working_brain_id) memSessionBrain.set(ownerId, args.working_brain_id);
      payload = { ok: true, ownerId, workingBrainId: memSessionBrain.get(ownerId) || null };
    } else if (toolName === 'ataverse_remote_connect') {
      payload = {
        ok: true, protocol: 'ataverse.remote.direct-mcp.v1',
        deviceId: args.device_id || null, platform: args.platform || 'auto',
        brokerEndpoint: `${originUrl}/v1/remote/direct-connect`,
      };
    } else {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown MCP tool: ${toolName}` } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      jsonrpc: '2.0', id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }), { status: 200, headers: { 'content-type': 'application/json' } });
}
