// Contract & smoke test for ATAVERSE Cloudflare Worker API routes.
// Run with: node cloudflare/api-contract.test.mjs [baseUrl]
// Without baseUrl, imports worker.mjs directly and executes in-memory fetch() checks.

import assert from "node:assert/strict";
import worker from "./worker.mjs";

const BASE_URL = process.argv[2] || "";

const REQUIRED_JSON_GET_ENDPOINTS = [
  "/health",
  "/api/health",
  "/api/settings/status",
  "/api/settings/capabilities/overview",
  "/api/settings/providers",
  "/api/settings/credentials/export",
  "/api/local-workers/enroll/pending",
  "/api/local-workers/tokens",
  "/api/domain-space/atax-github-account",
  "/api/atax-deployments",
  "/api/atax-deployments/active",
  "/api/substrate/workers",
  "/api/substrate/worksockets",
  "/api/substrate/capabilities",
  "/api/substrate/remote-chat-groups?limit=10",
  "/api/substrate/remote-compute-environments",
  "/api/substrate/remote-worker-messages?limit=4",
  "/api/substrate/intelligence-models",
  "/api/agora/approvals?status=pending&limit=15",
  "/api/hydra/topology",
  "/api/ferna/overview",
  "/api/terra/overview",
  "/api/substrate/visual-state",
];

const fakeEnv = {
  ASSETS: {
    async fetch() {
      return new Response("<!doctype html><html><body>SPA</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  },
};

async function call(path) {
  if (BASE_URL) {
    return fetch(`${BASE_URL.replace(/\/+$/, "")}${path}`, { headers: { accept: "application/json" } });
  }
  const req = new Request(`https://ataverse.local${path}`, { method: "GET" });
  return worker.fetch(req, fakeEnv);
}

let passed = 0;
for (const path of REQUIRED_JSON_GET_ENDPOINTS) {
  const res = await call(path);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const body = await res.text();
  assert.notEqual(res.status, 404, `${path} returned 404`);
  assert.ok(ct.includes("application/json"), `${path} expected JSON content-type, got "${ct}"`);
  assert.doesNotMatch(body, /^\s*<!doctype html>/i, `${path} returned SPA HTML`);
  JSON.parse(body);
  passed++;
}

// SSE endpoint check
{
  const res = await call("/api/substrate/events");
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  assert.equal(res.status, 200, "/api/substrate/events expected 200");
  assert.ok(ct.includes("text/event-stream"), `/api/substrate/events expected SSE content-type, got "${ct}"`);
  passed++;
}

// Unhandled /api/* and /v1/* MUST return JSON 404, never SPA HTML
for (const missingPath of ["/api/nonexistent-contract-check", "/v1/nonexistent-contract-check"]) {
  const res = await call(missingPath);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const body = await res.text();
  assert.equal(res.status, 404, `${missingPath} expected 404`);
  assert.ok(ct.includes("application/json"), `${missingPath} expected JSON 404, got "${ct}"`);
  assert.doesNotMatch(body, /^\s*<!doctype html>/i, `${missingPath} returned SPA HTML`);
  JSON.parse(body);
  passed++;
}

console.log(`PASS: ${passed}/${REQUIRED_JSON_GET_ENDPOINTS.length + 3} ATAVERSE API contract checks passed (${BASE_URL || "in-memory worker"}).`);
