// ATAVERSE Dual-Database Hot State (Cloudflare D1) + Isolated Hydra Metadata Client
//
// Architecture (identical to ATAX):
//   1. Cold / Auth / Vault DB  -> Supabase (Auth, Vault, Brains, Goals, Capabilities, Approvals)
//   2. Hot State DB            -> Cloudflare D1 `atax-state` on TODADJP ($0 egress)
//   3. Hydra Service Metadata  -> Separate dedicated Cloudflare D1 `hydra-metadata` on DEXTRO1N1LAEVO
//   4. Zero direct R2 bindings -> Hydra abstracts all persistent asset storage.

export const DEFAULT_ATAX_HOT_D1_ID = "6c2e7da4-196b-4167-acac-1c260bd11a7f";
export const DEFAULT_HYDRA_D1_ACCOUNT_ID = "38bdf043bc4cb132cfc22b13d597ca2e";
export const DEFAULT_HYDRA_D1_DATABASE_ID = "09237378-316f-4255-8f48-c29c373fda87";

const INITIALIZED_DBS = new WeakSet();
const HYDRA_TABLES = new Set(["hydra_folders", "hydra_shards", "hydra_lanes"]);

export function getD1Binding(env) {
  const db = (env && (env.ATAVERSE_DB || env.ATAX_DB)) || null;
  return db && typeof db.prepare === "function" ? db : null;
}

export function isD1HotStateEnabled(env) {
  const db = getD1Binding(env);
  if (!db) return false;
  const transport = String(
    (env && (env.ATAVERSE_HOT_STATE_TRANSPORT || env.ATAX_HOT_STATE_TRANSPORT)) || "cloudflare-d1"
  )
    .trim()
    .toLowerCase();
  return transport !== "supabase" && transport !== "disabled" && transport !== "off";
}

export async function ensureHotTables(db) {
  if (!db || INITIALIZED_DBS.has(db)) return;
  const stmts = [
    `CREATE TABLE IF NOT EXISTS ataverse_hot_owner_state (
      owner_id TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ataverse_hot_local_workers (
      worker_id TEXT PRIMARY KEY,
      row_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ataverse_hot_karma_receipts (
      receipt_id TEXT PRIMARY KEY,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  ];
  for (const sql of stmts) {
    await db.prepare(sql).run();
  }
  INITIALIZED_DBS.add(db);
}

export async function loadHotOwnerState(env, ownerId) {
  if (!isD1HotStateEnabled(env)) return null;
  const db = getD1Binding(env);
  try {
    await ensureHotTables(db);
    const row = await db
      .prepare("SELECT state_json FROM ataverse_hot_owner_state WHERE owner_id = ? LIMIT 1")
      .bind(String(ownerId || "owner_default"))
      .first();
    if (!row || !row.state_json) return null;
    const parsed = JSON.parse(row.state_json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveHotOwnerState(env, ownerId, snapshot) {
  if (!isD1HotStateEnabled(env)) return false;
  const db = getD1Binding(env);
  try {
    await ensureHotTables(db);
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO ataverse_hot_owner_state (owner_id, state_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`
      )
      .bind(String(ownerId || "owner_default"), JSON.stringify(snapshot || {}), nowIso)
      .run();
    return true;
  } catch {
    return false;
  }
}

export async function saveHotKarmaReceipt(env, receipt) {
  if (!isD1HotStateEnabled(env) || !receipt?.receipt_id) return false;
  const db = getD1Binding(env);
  try {
    await ensureHotTables(db);
    await db
      .prepare(
        `INSERT OR REPLACE INTO ataverse_hot_karma_receipts (receipt_id, receipt_json, created_at)
         VALUES (?, ?, ?)`
      )
      .bind(String(receipt.receipt_id), JSON.stringify(receipt), receipt.accepted_at || new Date().toISOString())
      .run();
    return true;
  } catch {
    return false;
  }
}

// Isolated Hydra Metadata D1 Client (separate service DB on DEXTRO1N1LAEVO)
export function createHydraMetadataClient(env, { fetchImpl = fetch } = {}) {
  const accountId = String((env && env.HYDRA_D1_ACCOUNT_ID) || DEFAULT_HYDRA_D1_ACCOUNT_ID).trim();
  const databaseId = String((env && env.HYDRA_D1_DATABASE_ID) || DEFAULT_HYDRA_D1_DATABASE_ID).trim();
  const apiToken = String((env && env.HYDRA_D1_API_TOKEN) || "").trim();

  if (databaseId === DEFAULT_ATAX_HOT_D1_ID) {
    throw new Error("Hydra metadata DB must remain isolated from ATAX/ATAVERSE hot-state D1 (atax-state).");
  }

  return {
    isolated: true,
    accountId,
    databaseId,
    databaseName: "hydra-metadata",
    configured: Boolean(accountId && databaseId && apiToken),
    async query(sql, params = []) {
      if (!apiToken) {
        throw new Error("HYDRA_D1_API_TOKEN is not configured");
      }
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sql, params }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        throw new Error(`Hydra D1 query failed (${res.status})`);
      }
      const first = Array.isArray(data.result) ? data.result[0] : null;
      return Array.isArray(first?.results) ? first.results : [];
    },
  };
}

function parsePostgrestPath(rawPath) {
  const str = String(rawPath || "");
  const qIdx = str.indexOf("?");
  const table = (qIdx === -1 ? str : str.slice(0, qIdx)).replace(/^\/+/, "");
  const search = qIdx === -1 ? "" : str.slice(qIdx + 1);
  const params = new URLSearchParams(search);
  return { table, params };
}

function extractEqFilter(params, key) {
  const raw = params.get(key);
  if (!raw || !raw.startsWith("eq.")) return null;
  return raw.slice(3);
}

function normalizeWorkerIdKey(raw) {
  return String(raw || "").trim().toLowerCase();
}

function toEpochMs(value) {
  if (!value) return 0;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

async function handleHotLocalWorkersD1(db, cfg, coldSbRest, path, params, { method = "GET", body = null } = {}, env = null) {
  await ensureHotTables(db);
  const verb = String(method || "GET").toUpperCase();
  const workerIdFilter = extractEqFilter(params, "worker_id");
  const normalizedFilter = normalizeWorkerIdKey(workerIdFilter);
  const limit = Math.min(Math.max(Number(params.get("limit")) || 100, 1), 500);
  const reconcileColdEnabled =
    String((env && env.ATAVERSE_RECONCILE_COLD_WORKERS) || "1").trim() !== "0";

  if (verb === "GET") {
    let rows = [];
    if (workerIdFilter) {
      const row = await db
        .prepare("SELECT row_json FROM ataverse_hot_local_workers WHERE LOWER(worker_id) = LOWER(?) LIMIT 1")
        .bind(workerIdFilter)
        .first();
      if (row?.row_json) rows = [JSON.parse(row.row_json)];
    } else {
      const res = await db
        .prepare("SELECT row_json FROM ataverse_hot_local_workers ORDER BY updated_at DESC LIMIT ?")
        .bind(limit)
        .all();
      rows = (res?.results || []).map((r) => JSON.parse(r.row_json));
    }

    // Reconcile D1 hot table from Supabase cold store when empty or when newer cold rows exist
    // so fresh heartbeats landing in Supabase are never permanently masked by stale D1 rows.
    const shouldCheckCold =
      cfg?.supabaseConfigured &&
      typeof coldSbRest === "function" &&
      (rows.length === 0 || reconcileColdEnabled);

    if (shouldCheckCold) {
      try {
        const coldRows = await coldSbRest(cfg, path, { method: "GET" });
        if (Array.isArray(coldRows) && coldRows.length > 0) {
          const byKey = new Map();
          for (const existing of rows) {
            const k = normalizeWorkerIdKey(existing?.worker_id);
            if (k) byKey.set(k, existing);
          }
          const nowIso = new Date().toISOString();
          let mergedAny = false;
          for (const rec of coldRows) {
            const wid = String(rec?.worker_id || "").trim();
            if (!wid) continue;
            const key = normalizeWorkerIdKey(wid);
            const existing = byKey.get(key);
            const coldTs = Math.max(toEpochMs(rec.last_heartbeat_at), toEpochMs(rec.updated_at));
            const hotTs = existing
              ? Math.max(toEpochMs(existing.last_heartbeat_at), toEpochMs(existing.updated_at))
              : 0;
            if (!existing || coldTs > hotTs) {
              const merged = { ...(existing || {}), ...rec, worker_id: wid, updated_at: rec.updated_at || nowIso };
              await db
                .prepare(
                  `INSERT INTO ataverse_hot_local_workers (worker_id, row_json, updated_at)
                   VALUES (?, ?, ?)
                   ON CONFLICT(worker_id) DO UPDATE SET
                     row_json = excluded.row_json,
                     updated_at = excluded.updated_at`
                )
                .bind(wid, JSON.stringify(merged), merged.updated_at)
                .run();
              byKey.set(key, merged);
              mergedAny = true;
            }
          }
          if (mergedAny) {
            const allMerged = Array.from(byKey.values());
            if (normalizedFilter) {
              return allMerged.filter((r) => normalizeWorkerIdKey(r?.worker_id) === normalizedFilter);
            }
            allMerged.sort((a, b) => toEpochMs(b.updated_at) - toEpochMs(a.updated_at));
            return allMerged.slice(0, limit);
          }
        }
      } catch {
        // Stay resilient if Supabase is throttled (503)
      }
    }
    return rows;
  }

  if (verb === "POST") {
    const items = Array.isArray(body) ? body : body ? [body] : [];
    const saved = [];
    const nowIso = new Date().toISOString();
    for (const item of items) {
      const wid = String(item?.worker_id || "").trim();
      if (!wid) continue;
      const existing = await db
        .prepare("SELECT worker_id, row_json FROM ataverse_hot_local_workers WHERE LOWER(worker_id) = LOWER(?) LIMIT 1")
        .bind(wid)
        .first();
      const canonicalId = existing?.worker_id || wid;
      const prev = existing?.row_json ? JSON.parse(existing.row_json) : {};
      const merged = { ...prev, ...item, worker_id: canonicalId, updated_at: item.updated_at || nowIso };
      await db
        .prepare(
          `INSERT INTO ataverse_hot_local_workers (worker_id, row_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(worker_id) DO UPDATE SET
             row_json = excluded.row_json,
             updated_at = excluded.updated_at`
        )
        .bind(canonicalId, JSON.stringify(merged), merged.updated_at)
        .run();
      saved.push(merged);
    }
    return saved;
  }

  if (verb === "PATCH") {
    if (!workerIdFilter) return [];
    const existing = await db
      .prepare("SELECT worker_id, row_json FROM ataverse_hot_local_workers WHERE LOWER(worker_id) = LOWER(?) LIMIT 1")
      .bind(workerIdFilter)
      .first();
    if (!existing?.row_json) return [];
    const canonicalId = existing.worker_id || workerIdFilter;
    const prev = JSON.parse(existing.row_json);
    const nowIso = new Date().toISOString();
    const updated = { ...prev, ...(body || {}), worker_id: canonicalId, updated_at: (body && body.updated_at) || nowIso };
    await db
      .prepare("UPDATE ataverse_hot_local_workers SET row_json = ?, updated_at = ? WHERE worker_id = ?")
      .bind(JSON.stringify(updated), updated.updated_at, canonicalId)
      .run();
    return [updated];
  }

  if (verb === "DELETE") {
    if (!workerIdFilter) return [];
    await db.prepare("DELETE FROM ataverse_hot_local_workers WHERE LOWER(worker_id) = LOWER(?)").bind(workerIdFilter).run();
    return [];
  }

  return coldSbRest(cfg, path, { method, body });
}

export function createDualDbRestClient({ cfg, env, coldSbRest }) {
  const d1Enabled = isD1HotStateEnabled(env);
  const db = getD1Binding(env);
  const hydraClient = createHydraMetadataClient(env);

  return async function dualDbRest(callCfg, path, options = {}) {
    const activeCfg = callCfg || cfg;
    const { table, params } = parsePostgrestPath(path);

    // Hot-state route: high-frequency remote worker heartbeats & power queues -> Cloudflare D1 ($0 egress)
    if (d1Enabled && db && table === "atax_local_workers") {
      return handleHotLocalWorkersD1(db, activeCfg, coldSbRest, path, params, options, env);
    }

    // Isolated Hydra metadata route -> dedicated Hydra D1 when configured
    if (HYDRA_TABLES.has(table) && hydraClient.configured && String(options.method || "GET").toUpperCase() === "GET") {
      try {
        const limit = Math.min(Math.max(Number(params.get("limit")) || 200, 1), 500);
        return await hydraClient.query(`SELECT * FROM ${table} LIMIT ?`, [limit]);
      } catch {
        // Fallback cleanly to cold metadata store if table hasn't been mirrored yet
      }
    }

    // Cold-state route: Auth, Vault, Brains, Visions, Goals, Capabilities, Approvals -> Supabase
    return coldSbRest(activeCfg, path, options);
  };
}
