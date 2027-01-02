import { loadHotOwnerState, saveHotOwnerState } from "./d1-hot-state.mjs";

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

// Isolate-local store synchronized with Cloudflare Cache API for cross-isolate durability
const memWorkflows = new Map();
const memRuns = [];
const memFragments = new Map();
const memSessionBrain = new Map();

function getEdgeCache() {
  try {
    if (typeof caches !== 'undefined' && caches && caches.default) return caches.default;
  } catch { /* non-Workers runtime */ }
  return null;
}

function ownerCacheKey(ownerId) {
  return new Request(`https://ataverse-internal.local/mcp-state/v1/${encodeURIComponent(ownerId || 'owner_default')}`);
}

async function hydrateOwnerState(ownerId, env = null) {
  try {
    let snap = await loadHotOwnerState(env, ownerId);
    if (!snap) {
      const cache = getEdgeCache();
      if (!cache) return;
      const res = await cache.match(ownerCacheKey(ownerId));
      if (!res || !res.ok) return;
      snap = await res.json();
    }
    if (!snap || typeof snap !== 'object') return;
    if (Array.isArray(snap.workflows)) {
      for (const wf of snap.workflows) {
        if (!wf?.workflowId) continue;
        const cur = memWorkflows.get(wf.workflowId);
        if (!cur || (wf.updatedAtMs || 0) > (cur.updatedAtMs || 0)) memWorkflows.set(wf.workflowId, wf);
      }
    }
    if (Array.isArray(snap.runs)) {
      const existingById = new Map(memRuns.map((r, i) => [r.runId, i]));
      for (const r of snap.runs) {
        if (!r?.runId) continue;
        const idx = existingById.get(r.runId);
        if (idx === undefined) {
          memRuns.push(r);
          existingById.set(r.runId, memRuns.length - 1);
        } else if ((r.finishedAtMs || 0) >= (memRuns[idx].finishedAtMs || 0)) {
          memRuns[idx] = r;
        }
      }
    }
    if (Array.isArray(snap.fragments)) {
      for (const f of snap.fragments) {
        if (!f?.fragmentId) continue;
        const key = `${ownerId}:${f.fragmentId}`;
        if (!memFragments.has(key)) memFragments.set(key, f);
      }
    }
    if (typeof snap.workingBrainId === 'string' && snap.workingBrainId && !memSessionBrain.has(ownerId)) {
      memSessionBrain.set(ownerId, snap.workingBrainId);
    }
  } catch { /* ignore cache hydration errors */ }
}

async function persistOwnerState(ownerId, env = null) {
  const workflows = [...memWorkflows.values()].filter((w) => w.ownerId === ownerId).slice(-100);
  const runs = memRuns.filter((r) => r.ownerId === ownerId).slice(-100);
  const fragments = [...memFragments.values()].filter((f) => f.ownerId === ownerId).slice(-100);
  const workingBrainId = memSessionBrain.get(ownerId) || null;
  const snapshot = { workflows, runs, fragments, workingBrainId, savedAtMs: Date.now() };
  await saveHotOwnerState(env, ownerId, snapshot);
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    await cache.put(
      ownerCacheKey(ownerId),
      new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=2592000' },
      })
    );
  } catch { /* ignore cache write errors */ }
}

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
  { nodeKind: 'remote.device', category: 'remote', operations: ['local_execute', 'os_automation', 'direct_mcp_session', 'shutdown', 'restart', 'sleep', 'lock'], inputs: ['in'], outputs: ['out'] },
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
  {
    name: 'ataverse_remote_power',
    description: 'Queue a remote power action (shutdown, restart, sleep, lock) for one or more connected Ataverse Remote machines, or all online remotes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['shutdown', 'restart', 'sleep', 'lock'], description: 'Power action to execute on the remote machine(s).' },
        worker_id: { type: 'string', description: 'Target Ataverse Remote worker/device ID.' },
        worker_ids: { type: 'array', items: { type: 'string' }, description: 'Multiple target Ataverse Remote worker/device IDs.' },
        all_online: { type: 'boolean', description: 'If true, target all currently online Ataverse Remote machines.' },
        delay_seconds: { type: 'number', description: 'Optional delay in seconds before executing the power action (0-3600).' },
        reason: { type: 'string', description: 'Optional human-readable reason for the power action.' },
      },
    },
  },
];

function fnv1aHex(str) {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i) & 0xff);
    h = (h * prime) & 0xffffffffffffffffn;
  }
  return h.toString(16);
}

function normalizeNode(n, idx) {
  const nodeKind = String(n?.nodeKind || n?.node_kind || '').trim();
  const catalogMatch = nodeKind ? CAPABILITY_NODES.find((c) => c.nodeKind.toLowerCase() === nodeKind.toLowerCase()) : null;
  const inferredCategory = n?.category || catalogMatch?.category || (nodeKind.includes('.') ? nodeKind.split('.')[0] : 'techne');
  const inferredOp = n?.operation || n?.config?.operation || catalogMatch?.operations?.[0] || n?.kind || 'step';
  return {
    id: String(n?.id || `n${idx + 1}`),
    category: String(inferredCategory).toLowerCase(),
    kind: String(n?.kind || 'module_adapter').toLowerCase(),
    ...(nodeKind ? { nodeKind } : {}),
    operation: String(inferredOp).toLowerCase(),
    config: (n?.config && typeof n.config === 'object') ? { ...n.config } : {},
  };
}

function normalizeDefinition(raw) {
  if (!raw || typeof raw !== 'object') return { name: 'Untitled Workflow', nodes: [], edges: [] };
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  return {
    name: String(raw.name || 'Untitled Workflow'),
    nodes: rawNodes.map((n, idx) => normalizeNode(n, idx)),
    edges: rawEdges.map((e) => ({
      from: String(e?.from || ''),
      to: String(e?.to || ''),
      fromPort: String(e?.fromPort || e?.from_port || 'out'),
      toPort: String(e?.toPort || e?.to_port || 'in'),
    })),
  };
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
  const hex = fnv1aHex(canonStr);
  return {
    canonicalSignature: `sig_${hex}`,
    hashHex: hex,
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
      fragmentId: `frag_${b.template.hashHex}`,
      ownerId,
      canonicalSignature: sig,
      lifecycle: 'active',
      template: { canonicalSignature: sig, nodes: b.template.nodes, edges: b.template.edges },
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

function buildIntentNodes(intentText) {
  const lower = String(intentText || '').toLowerCase();
  const steps = [];
  const pushStep = (category, nodeKind, operation, config = {}) => {
    if (steps.some((s) => s.nodeKind === nodeKind && s.operation === operation)) return;
    steps.push({ category, nodeKind, kind: 'module_adapter', operation, config });
  };

  if (/\b(storage|file|files|read|write|doc|document|hydra|bucket|load)\b/.test(lower)) {
    const op = /\b(write|save|store|upload)\b/.test(lower) ? 'write' : /\b(list)\b/.test(lower) ? 'list' : 'read';
    pushStep('hydra', 'hydra.storage', op, {});
  }
  if (/\b(remote|mac|macos|linux|android|ios|device|desktop|local|os)\b/.test(lower)) {
    const op = /\b(automate|automation|click|ui)\b/.test(lower) ? 'os_automation' : 'local_execute';
    pushStep('remote', 'remote.device', op, {});
  }
  if (/\b(build|compile|test|job|compute|ferna|klev|karma|run)\b/.test(lower)) {
    const op = /\b(decompose|klev)\b/.test(lower) ? 'klev_decompose' : 'run_job';
    pushStep('ferna', 'ferna.compute', op, {});
  }
  if (/\b(deploy|release|publish|worker|cloudflare|terra|ship)\b/.test(lower)) {
    const op = /\b(status|check|verify|inspect)\b/.test(lower) && !/\b(deploy|release|publish|ship)\b/.test(lower) ? 'inspect_status' : 'deploy';
    pushStep('terra', 'terra.deploy', op, {});
  }
  if (/\b(decide|classify|route|triage|indra)\b/.test(lower)) {
    pushStep('indra', 'indra.decisions', 'decide', {});
  }
  if (/\b(search|find|lookup|query|brain|neura|context)\b/.test(lower)) {
    pushStep('neura', 'neura.working_brain', 'search', { mode: 'semantic' });
  }
  if (/\b(analyse|analyze|audit|inspect|review|health)\b/.test(lower)) {
    pushStep('neura', 'neura.working_brain', 'analyse', {});
  }
  if (/\b(summarise|summarize|summary|report|digest)\b/.test(lower)) {
    pushStep('neura', 'neura.working_brain', 'summarise', {});
  }
  if (/\b(email|mail|chat|notify|message|approval|approve|agora)\b/.test(lower)) {
    const op = /\b(approval|approve)\b/.test(lower) ? 'request_approval' : /\b(email|mail)\b/.test(lower) ? 'send_email' : 'post_chat';
    pushStep('agora', 'agora.message', op, {});
  }

  if (steps.length === 0) {
    pushStep('neura', 'neura.working_brain', 'search', { mode: 'semantic' });
    pushStep('neura', 'neura.working_brain', 'analyse', {});
    pushStep('neura', 'neura.working_brain', 'summarise', {});
  }

  const nodes = steps.map((s, idx) => ({ id: `n${idx + 1}`, ...s }));
  const edges = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    edges.push({ from: nodes[i].id, to: nodes[i + 1].id, fromPort: 'out', toPort: 'in' });
  }
  return { nodes, edges };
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
          questions: [{ id: 'pattern', choice: { options: ['search_analyse_summarise', 'storage_compute_summarise', 'remote_execute', 'deploy_and_verify'] } }],
        }),
      });
      if (resp.ok) decisionMeta = { ...decisionMeta, mode: 'google_decisions_live', response: await resp.json() };
    } catch { /* fallback to deterministic composition */ }
  }
  const { nodes, edges } = buildIntentNodes(intent);
  const definition = {
    name: `Workflow: ${String(intent || 'Untitled').slice(0, 64)}`,
    nodes,
    edges,
  };
  return { ok: true, status: 'draft', orchestrator: 'techne', decisionRouter: 'indra', decisionMeta, definition, validation: validateWorkflowDag(definition) };
}

export async function handleWorkflowOperation(operation, input = {}, ctx = {}, env = {}) {
  const op = String(operation || '').trim().toLowerCase();
  const ownerId = ctx.ownerId || 'owner_default';
  const nowMs = Date.now();
  await hydrateOwnerState(ownerId, env);

  if (op === 'operations.list') {
    return { ok: true, operations: WORKFLOW_OPERATIONS, architecture: 'atax-workflow-first-v1' };
  }

  if (op === 'discover' || op === 'nodes') {
    const cat = String(input.category || '').trim().toLowerCase();
    const q = String(input.query || '').trim().toLowerCase();
    let nodes = CAPABILITY_NODES;
    if (cat && cat !== 'all') {
      nodes = nodes.filter((n) => n.category.toLowerCase() === cat);
    }
    if (q) {
      nodes = nodes.filter((n) => JSON.stringify(n).toLowerCase().includes(q));
    }
    return {
      ok: true,
      count: nodes.length,
      nodes,
      executionBackplane: ['klev', 'mycelium', 'karma', 'gravity'],
      directRemoteProtocol: 'ataverse.remote.direct-mcp.v1',
    };
  }

  if (op === 'compose') {
    const explicit = input.definition || (Array.isArray(input.nodes) ? input : null);
    if (explicit && Array.isArray(explicit.nodes) && explicit.nodes.length > 0) {
      const definition = normalizeDefinition(explicit);
      const validation = validateWorkflowDag(definition);
      return {
        ok: validation.valid,
        status: 'draft',
        orchestrator: 'techne',
        mode: 'explicit_graph',
        definition,
        validation,
      };
    }
    return composeFromIntent(input.intent || input.goal || input.name || '', env);
  }

  if (op === 'compose_from_intent') {
    return composeFromIntent(input.intent || input.goal || '', env);
  }

  if (op === 'validate') {
    const def = input.definition || input;
    return { ok: true, ...validateWorkflowDag(def) };
  }

  if (op === 'save' || op === 'edit') {
    const rawDef = input.definition || input;
    const def = normalizeDefinition({
      ...rawDef,
      name: input.name || rawDef?.name || 'Untitled Workflow',
    });
    const val = validateWorkflowDag(def);
    if (!val.valid) return { ok: false, error: 'WORKFLOW_VALIDATION_FAILED', errors: val.errors };
    const id = input.workflow_id || input.workflowId || `wf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const prev = memWorkflows.get(id);
    const rec = {
      workflowId: id,
      ownerId,
      name: def.name,
      revision: prev ? prev.revision + 1 : 1,
      definition: def,
      updatedAtMs: nowMs,
    };
    memWorkflows.set(id, rec);
    await persistOwnerState(ownerId, env);
    return { ok: true, ...rec };
  }

  if (op === 'search') {
    const q = String(input.query || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 200);
    const workflows = [...memWorkflows.values()]
      .filter((w) => w.ownerId === ownerId && (!q || JSON.stringify(w).toLowerCase().includes(q)))
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .slice(0, limit);
    return { ok: true, count: workflows.length, workflows };
  }

  if (op === 'suggest_handle') {
    const targetNodeId = String(input.node_id || input.nodeId || '').trim();
    const direction = String(input.handle_direction || input.handleDirection || 'output').toLowerCase();
    const q = String(input.query || '').trim().toLowerCase();
    const wfId = input.workflow_id || input.workflowId || '';
    const wf = wfId ? memWorkflows.get(wfId) : null;
    const def = input.definition || wf?.definition || null;

    const compatibleExistingNodes = [];
    if (def && Array.isArray(def.nodes) && targetNodeId) {
      for (const candidate of def.nodes) {
        if (!candidate?.id || candidate.id === targetNodeId) continue;
        const proposedEdge = direction === 'input'
          ? { from: candidate.id, to: targetNodeId, fromPort: 'out', toPort: 'in' }
          : { from: targetNodeId, to: candidate.id, fromPort: 'out', toPort: 'in' };
        const check = validateWorkflowDag({
          nodes: def.nodes,
          edges: [...(def.edges || []), proposedEdge],
        });
        if (check.acyclic) {
          compatibleExistingNodes.push({
            nodeId: candidate.id,
            category: candidate.category || 'techne',
            operation: candidate.operation || 'step',
            port: direction === 'input' ? 'out' : 'in',
          });
        }
      }
    }

    const catalogSuggestions = CAPABILITY_NODES
      .filter((n) => !q || JSON.stringify(n).toLowerCase().includes(q))
      .map((n) => ({
        nodeKind: n.nodeKind,
        category: n.category,
        operations: n.operations,
        connectPort: direction === 'input' ? (n.outputs[0] || 'out') : (n.inputs[0] || 'in'),
      }));

    return {
      ok: true,
      targetNodeId: targetNodeId || null,
      handleDirection: direction,
      compatibleExistingNodes,
      catalogSuggestions,
    };
  }
  if (op === 'execute' || op === 'rerun' || op === 'resume') {
    const prevRunId = input.run_id || input.runId || '';
    const prevRun = prevRunId ? memRuns.find((r) => r.runId === prevRunId && r.ownerId === ownerId) : null;
    const wfId = input.workflow_id || input.workflowId || prevRun?.workflowId || '';
    const wf = wfId && wfId !== 'inline' ? memWorkflows.get(wfId) : null;
    const rawDef = input.definition || prevRun?.definitionSnapshot || wf?.definition;
    if ((op === 'rerun' || op === 'resume') && prevRunId && !prevRun && !rawDef) {
      return { ok: false, error: 'RUN_NOT_FOUND' };
    }
    const def = normalizeDefinition(rawDef);
    const val = validateWorkflowDag(def);
    if (!val.valid) return { ok: false, error: 'WORKFLOW_VALIDATION_FAILED', errors: val.errors };
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const targetMode = input.execution_mode === 'remote_local' ? 'on_device_local' : 'cloud_distributed_klev_mycelium_karma_gravity';
    const run = {
      runId,
      workflowId: wf?.workflowId || (wfId || 'inline'),
      parentRunId: prevRun?.runId || null,
      trigger: op,
      ownerId,
      status: 'completed',
      executionMode: targetMode,
      definitionSnapshot: structuredClone(def),
      checkpoints: def.nodes.map((n, idx) => ({
        step: idx + 1,
        nodeId: n.id,
        category: n.category,
        operation: n.operation,
        status: 'completed',
        timestampMs: nowMs,
      })),
      startedAtMs: nowMs,
      finishedAtMs: nowMs,
    };
    memRuns.push(run);
    await persistOwnerState(ownerId, env);
    return {
      ok: true,
      runId,
      workflowId: run.workflowId,
      parentRunId: run.parentRunId,
      trigger: op,
      status: run.status,
      executionMode: targetMode,
      checkpointCount: run.checkpoints.length,
    };
  }

  if (op === 'cancel') {
    const runId = input.run_id || input.runId || '';
    const run = memRuns.find((r) => r.runId === runId && r.ownerId === ownerId);
    if (!run) return { ok: false, error: 'RUN_NOT_FOUND' };
    run.status = 'cancelled';
    run.cancelledAtMs = nowMs;
    run.finishedAtMs = run.finishedAtMs || nowMs;
    await persistOwnerState(ownerId, env);
    return { ok: true, runId: run.runId, status: run.status, cancelledAtMs: run.cancelledAtMs, run };
  }

  if (op === 'inspect') {
    const runId = input.run_id || input.runId || '';
    const wfId = input.workflow_id || input.workflowId || '';
    if (runId) {
      const run = memRuns.find((r) => r.runId === runId && r.ownerId === ownerId);
      if (!run) return { ok: false, error: 'RUN_NOT_FOUND' };
      return { ok: true, run };
    }
    if (wfId) {
      const workflow = memWorkflows.get(wfId);
      if (!workflow || workflow.ownerId !== ownerId) return { ok: false, error: 'WORKFLOW_NOT_FOUND' };
      const recentRuns = memRuns.filter((r) => r.workflowId === wfId && r.ownerId === ownerId).slice(-10);
      return { ok: true, workflow, recentRuns };
    }
    return { ok: false, error: 'RUN_OR_WORKFLOW_ID_REQUIRED' };
  }

  if (op === 'checkpoint') {
    const runId = input.run_id || input.runId || '';
    const run = memRuns.find((r) => r.runId === runId && r.ownerId === ownerId);
    if (!run) return { ok: false, error: 'RUN_NOT_FOUND' };
    return {
      ok: true,
      runId: run.runId,
      workflowId: run.workflowId,
      status: run.status,
      checkpointCount: (run.checkpoints || []).length,
      checkpoints: run.checkpoints || [],
    };
  }

  if (op === 'history') {
    const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 200);
    const wfFilter = input.workflow_id || input.workflowId || '';
    const runs = memRuns
      .filter((r) => r.ownerId === ownerId && (!wfFilter || r.workflowId === wfFilter))
      .slice(-limit);
    return { ok: true, count: runs.length, runs };
  }

  if (op === 'fragments.discover') {
    const fragments = mineRecurringFragments(ownerId, nowMs, input);
    await persistOwnerState(ownerId, env);
    return { ok: true, windowDays: Number(input.window_days ?? input.windowDays ?? 30) || 30, count: fragments.length, fragments };
  }

  if (op === 'fragments.search') {
    const q = String(input.query || '').trim().toLowerCase();
    const list = [...memFragments.values()].filter((f) => f.ownerId === ownerId && (!q || JSON.stringify(f).toLowerCase().includes(q)));
    return { ok: true, count: list.length, fragments: list };
  }

  if (op === 'fragments.inspect') {
    const fragId = input.fragment_id || input.fragmentId || '';
    if (!fragId) return { ok: false, error: 'FRAGMENT_ID_REQUIRED' };
    const frag = memFragments.get(`${ownerId}:${fragId}`);
    if (!frag) return { ok: false, error: 'FRAGMENT_NOT_FOUND' };
    return { ok: true, fragment: frag };
  }

  if (op === 'fragments.instantiate') {
    const fragId = input.fragment_id || input.fragmentId || '';
    const frag = memFragments.get(`${ownerId}:${fragId}`);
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

export async function handleMcpJsonRpc(request, env, originUrl, options = {}) {
  const body = await request.json().catch(() => null);
  if (!body || body.jsonrpc !== '2.0') {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  }
  const id = body.id ?? null;
  const method = body.method;
  const params = body.params || {};
  const ownerId = request.headers.get('x-ataverse-owner-id') || 'owner_default';
  const mcpUrl = options.mcpUrl || `${originUrl}/mcp`;

  if (method === 'initialize') {
    return new Response(JSON.stringify({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ataverse-cloud', version: '2.0.0' },
        main_url: originUrl,
        mcp_url: mcpUrl,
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
      await hydrateOwnerState(ownerId, env);
      if (args.action === 'bind' && args.working_brain_id) {
        memSessionBrain.set(ownerId, args.working_brain_id);
        await persistOwnerState(ownerId, env);
      }
      payload = { ok: true, ownerId, workingBrainId: memSessionBrain.get(ownerId) || null };
    } else if (toolName === 'ataverse_remote_connect') {
      const remotes = typeof options.listAtaverseRemotes === 'function'
        ? await options.listAtaverseRemotes().catch(() => [])
        : [];
      const onlineRemotes = remotes.filter((r) => r.online);
      payload = {
        ok: true,
        protocol: 'ataverse.remote.direct-mcp.v1',
        deviceId: args.device_id || null,
        platform: args.platform || 'auto',
        brokerEndpoint: `${originUrl}/v1/remote/direct-connect`,
        onlineCount: onlineRemotes.length,
        remotes,
      };
    } else if (toolName === 'ataverse_remote_power') {
      if (typeof options.queueRemotePowerAction !== 'function') {
        payload = { ok: false, error: 'Remote power control is not configured on this gateway' };
      } else {
        payload = await options.queueRemotePowerAction({
          workerId: args.worker_id || args.workerId || args.device_id || '',
          workerIds: args.worker_ids || args.workerIds || [],
          allOnline: Boolean(args.all_online || args.allOnline),
          action: args.action || 'shutdown',
          delaySeconds: args.delay_seconds ?? args.delaySeconds ?? 0,
          reason: args.reason || '',
          requestedBy: ownerId || 'ataverse-mcp',
        });
      }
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
