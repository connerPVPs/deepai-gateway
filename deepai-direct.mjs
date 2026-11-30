#!/usr/bin/env node
// App-free OpenAI-compatible gateway for DeepAI's hosted models.
//
// Calls https://api2.deepai.org/deepai_code/* directly with the account API key
// (the same `api-key` the DeepAI Code app sends upstream). No DeepAI Code
// server, inspector, attestation helper, or system prompts are involved.
//
// Accounts live in deepai-accounts.json (mode 600) and are pooled with
// least-in-flight selection, per-account concurrency/RPM caps, and cooldown on
// auth/rate/5xx failures.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const HOME = os.homedir();
const DIR = path.join(HOME, "Documents/Kay");
const PORT = Number(process.env.DEEPAI_DIRECT_PORT || 4000);
const HOST = process.env.DEEPAI_DIRECT_HOST || "127.0.0.1";
const CLIENT_KEY = process.env.DEEPAI_DIRECT_KEY || "";
const ACCOUNTS_FILE = path.resolve(process.env.DEEPAI_ACCOUNTS_FILE || path.join(DIR, "deepai-accounts.json"));
const SINGLE_KEY_FILE = path.join(DIR, "deepai-account.key");
const CATALOG_CACHE = path.resolve(process.env.DEEPAI_CATALOG_CACHE || path.join(DIR, "deepai-catalog.json"));
const API_ORIGIN = (process.env.DEEPAI_API_ORIGIN || "https://api2.deepai.org").replace(/\/+$/, "");
const LANE = Number(process.env.DEEPAI_LANE || 8);
const DEFAULT_MODEL = process.env.DEEPAI_DEFAULT_MODEL || "deepai/claude-haiku-5-5";
const APP_DETAILS = path.join(HOME, ".deepai-code/caches/deepai.json");
const APP_MODELS = path.join(HOME, ".deepai-code/userdata/deepai/pi/deepai/models.json");
const STARTED = Date.now();

let ProxyAgent = null;
try {
  ({ ProxyAgent } = await import("undici"));
} catch {
  ProxyAgent = null;
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

function loadAccounts() {
  const raw = readJson(ACCOUNTS_FILE);
  let list = Array.isArray(raw) ? raw : raw?.accounts;
  if (!Array.isArray(list) || list.length === 0) {
    if (process.env.DEEPAI_API_KEY) {
      list = [{ name: "env", apiKey: process.env.DEEPAI_API_KEY }];
    } else {
      const key = fs.existsSync(SINGLE_KEY_FILE) ? fs.readFileSync(SINGLE_KEY_FILE, "utf8").trim() : "";
      if (key) list = [{ name: "primary", apiKey: key }];
    }
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`No DeepAI accounts. Create ${ACCOUNTS_FILE} or set DEEPAI_API_KEY.`);
  }
  return list.map((a, i) => {
    const proxy = a.proxy ? String(a.proxy) : null;
    if (proxy && !ProxyAgent) console.warn(`[accounts] ${a.name || i}: proxy configured but undici is not installed; proxy ignored`);
    return {
      name: String(a.name || `acct${i + 1}`),
      apiKey: String(a.apiKey || "").trim(),
      proxy,
      dispatcher: proxy && ProxyAgent ? new ProxyAgent(proxy) : null,
      maxConcurrent: Number(a.maxConcurrent ?? 8),
      rpm: Number(a.rpm ?? 0),
      instance: crypto.randomBytes(16).toString("hex"),
      inFlight: 0,
      recent: [],
      cooldownUntil: 0,
      lastError: null,
      balance: null,
      balanceAt: 0,
    };
  }).filter((a) => a.apiKey);
}

let ACCOUNTS = loadAccounts();

const THINKING = {
  "claude-haiku-5-5": ["off", "minimal", "low", "medium", "high"],
  "claude-sonnet-5-5": ["off", "minimal", "low", "medium", "high"],
  "claude-opus-5-5": ["off", "minimal", "low", "medium", "high"],
  "gpt-6-astra": ["off", "minimal", "low", "medium", "high"],
  "minimax-m3.1-flash": ["low", "medium", "high"],
  "muse-ember": ["minimal", "low", "medium", "high", "xhigh", "max"],
};

function readAppThinking() {
  const out = {};
  const j = readJson(APP_DETAILS);
  for (const m of j?.models || []) {
    const id = String(m.slug || "").replace(/^deepai\//, "");
    if (!id) continue;
    const desc = (m.capabilities?.optionDescriptors || []).find((o) => o.id === "thinking");
    const options = desc?.options?.map((o) => o.id).filter(Boolean) || [];
    if (options.length) out[id] = { thinking: options, default: desc.options.find((o) => o.isDefault)?.id || "off" };
  }
  return out;
}
const APP_THINKING = readAppThinking();

function readAppApi() {
  const out = {};
  const j = readJson(APP_MODELS);
  for (const m of j?.providers?.deepai?.models || []) if (m.id && m.api) out[m.id] = m.api;
  return out;
}
const APP_API = readAppApi();

function thinkingFor(id, reasoning) {
  if (APP_THINKING[id]) return APP_THINKING[id];
  if (THINKING[id]) return { thinking: THINKING[id], default: "off" };
  return { thinking: reasoning ? ["off", "minimal", "low", "medium", "high"] : [], default: "off" };
}

let CATALOG = [];
let CATALOG_AT = 0;
let CATALOG_LOADING = null;
const cachedCatalog = readJson(CATALOG_CACHE);
if (Array.isArray(cachedCatalog?.data) && cachedCatalog.data.length) {
  CATALOG = cachedCatalog.data;
  CATALOG_AT = Number(cachedCatalog.at || 0);
}

function buildCatalog(models) {
  return models.map((m) => {
    const id = String(m.id || "").replace(/^deepai\//, "");
    const t = thinkingFor(id, m.reasoning);
    return {
      id: `deepai/${id}`,
      object: "model",
      created: 0,
      owned_by: "deepai",
      root: id,
      name: m.name,
      context_length: m.contextWindow,
      max_output_tokens: m.maxTokens,
      reasoning: m.reasoning !== false,
      input: m.input || ["text"],
      thinking: t.thinking,
      default_thinking: t.default,
      premier: !!m.premier,
      theos_per_request: m.theosPerRequest ?? "0",
      api: APP_API[id] || (id === "gpt-6-astra" ? "openai-responses" : "openai-completions"),
    };
  });
}

function openAiError(status, message, type = "deepai_error", code = null) {
  return { error: { message, type, code } };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function mapModel(model) {
  return String(model || "").replace(/^deepai\//, "");
}

function normalizeEffort(p) {
  if (typeof p.reasoning_effort === "string") {
    if (p.reasoning_effort === "off") p.reasoning_effort = "none";
    return p;
  }
  if (typeof p.thinking === "string") {
    const map = { off: "none", none: "none", minimal: "minimal", low: "low", medium: "medium", high: "high" };
    const v = map[p.thinking.toLowerCase()];
    if (v) { p.reasoning_effort = v; delete p.thinking; }
  }
  return p;
}

function rpmExceeded(a, now) {
  if (!a.rpm) return false;
  a.recent = a.recent.filter((t) => now - t < 60_000);
  return a.recent.length >= a.rpm;
}

let roundRobin = 0;
function pickAccount() {
  const now = Date.now();
  const eligible = ACCOUNTS.filter((a) => a.cooldownUntil <= now && a.inFlight < a.maxConcurrent && !rpmExceeded(a, now));
  if (!eligible.length) return null;
  const min = Math.min(...eligible.map((a) => a.inFlight));
  const tied = eligible.filter((a) => a.inFlight === min);
  return tied[roundRobin++ % tied.length];
}

function upstreamInit(acct, endpoint, opts) {
  const headers = {
    "api-key": acct.apiKey,
    "X-DeepAI-Code-Theos": String(LANE),
    "X-DeepAI-Code-Instance": acct.instance,
  };
  const init = { method: opts.method || "POST", headers };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  if (acct.dispatcher) init.dispatcher = acct.dispatcher;
  return { url: `${API_ORIGIN}/deepai_code${endpoint}`, init };
}

async function fetchUpstream(acct, endpoint, opts = {}, signal) {
  const { url, init } = upstreamInit(acct, endpoint, opts);
  if (signal) init.signal = signal;
  return fetch(url, init);
}

async function poolCall(endpoint, opts, signal) {
  const tried = new Set();
  let lastFailure = null;
  for (let i = 0; i < ACCOUNTS.length; i++) {
    const acct = pickAccount();
    if (!acct || tried.has(acct.name)) break;
    tried.add(acct.name);
    acct.inFlight++;
    acct.recent.push(Date.now());
    try {
      const res = await fetchUpstream(acct, endpoint, opts, signal);
      if (res.status === 400 || res.status === 404 || res.status === 422) {
        return { acct, res, release: () => acct.inFlight-- };
      }
      if (res.status === 401 || res.status === 403) {
        const text = await res.text().catch(() => "");
        lastFailure = { status: res.status, body: text };
        acct.cooldownUntil = Date.now() + 300_000;
        acct.lastError = `HTTP ${res.status} (auth)`;
        acct.inFlight--;
        continue;
      }
      if (res.status === 429) {
        const text = await res.text().catch(() => "");
        lastFailure = { status: 429, body: text };
        const retryAfter = Number(res.headers.get("retry-after"));
        acct.cooldownUntil = Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60_000);
        acct.lastError = "HTTP 429";
        acct.inFlight--;
        continue;
      }
      if (res.status >= 500) {
        const text = await res.text().catch(() => "");
        lastFailure = { status: res.status, body: text };
        acct.cooldownUntil = Date.now() + 10_000;
        acct.lastError = `HTTP ${res.status}`;
        acct.inFlight--;
        continue;
      }
      return { acct, res, release: () => acct.inFlight-- };
    } catch (e) {
      if (signal?.aborted) { acct.inFlight--; throw e; }
      lastFailure = { status: 503, body: JSON.stringify(openAiError(503, `network: ${e.message}`)) };
      acct.cooldownUntil = Date.now() + 30_000;
      acct.lastError = e.message;
      acct.inFlight--;
    }
  }
  return {
    failure: lastFailure || {
      status: 503,
      body: JSON.stringify(openAiError(503, "no DeepAI accounts available (cooldown/limits)")),
    },
  };
}

async function refreshCatalog(force = false) {
  if (!force && CATALOG.length && Date.now() - CATALOG_AT < 300_000) return CATALOG;
  if (CATALOG_LOADING) return CATALOG_LOADING;
  CATALOG_LOADING = (async () => {
    const out = await poolCall("/models", { method: "GET" }, AbortSignal.timeout(15_000));
    if (out.failure) {
      if (!CATALOG.length) throw new Error(`models unavailable (HTTP ${out.failure.status})`);
      return CATALOG;
    }
    try {
      const j = await out.res.json();
      const list = Array.isArray(j?.models) ? j.models : [];
      if (!list.length) throw new Error("empty model catalog");
      CATALOG = buildCatalog(list);
      CATALOG_AT = Date.now();
      try {
        const tmp = CATALOG_CACHE + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ at: CATALOG_AT, data: CATALOG }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, CATALOG_CACHE);
      } catch {}
    } catch (e) {
      if (!CATALOG.length) throw e;
    } finally {
      out.release();
    }
    return CATALOG;
  })().finally(() => { CATALOG_LOADING = null; });
  return CATALOG_LOADING;
}

async function refreshBalance(acct) {
  if (Date.now() - acct.balanceAt < 60_000) return;
  try {
    const res = await fetchUpstream(acct, "/theos", { method: "GET" }, AbortSignal.timeout(5_000));
    if (res.ok) {
      const j = await res.json();
      acct.balance = j.balance ?? null;
      acct.balanceAt = Date.now();
    } else {
      await res.text().catch(() => "");
    }
  } catch {}
}

function authorize(req) {
  if (!CLIENT_KEY) return true;
  const h = String(req.headers["authorization"] || "");
  const x = String(req.headers["x-api-key"] || "");
  return h === `Bearer ${CLIENT_KEY}` || x === CLIENT_KEY;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(data);
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("request body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function aggregateSse(text, requestedModel) {
  let id = null, created = Math.floor(Date.now() / 1000), finish = null, usage = null, sysfp = null, upstreamModel = null;
  let content = "", reasoning = "";
  const toolCalls = [];
  let saw = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let o;
    try { o = JSON.parse(payload); } catch { continue; }
    if (o?.error) throw new Error(o.error.message || "upstream error");
    saw = true;
    if (o.id) id = o.id;
    if (o.created) created = o.created;
    if (o.model) upstreamModel = o.model;
    if (o.system_fingerprint) sysfp = o.system_fingerprint;
    if (o.usage) usage = o.usage;
    for (const ch of o.choices || []) {
      const d = ch.delta || {};
      if (typeof d.content === "string") content += d.content;
      else if (Array.isArray(d.content)) for (const part of d.content) if (typeof part?.text === "string") content += part.text;
      if (typeof d.reasoning === "string") reasoning += d.reasoning;
      if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const i = tc.index ?? 0;
          toolCalls[i] ||= { id: tc.id || undefined, type: "function", function: { name: "", arguments: "" } };
          if (tc.id) toolCalls[i].id = tc.id;
          if (tc.function?.name) toolCalls[i].function.name += tc.function.name;
          if (tc.function?.arguments) toolCalls[i].function.arguments += tc.function.arguments;
        }
      }
      if (ch.finish_reason) finish = ch.finish_reason;
    }
  }
  if (!saw) return null;
  const message = { role: "assistant", content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  const calls = toolCalls.filter(Boolean);
  if (calls.length) message.tool_calls = calls;
  return {
    id: id || `chatcmpl-${Date.now().toString(36)}`,
    object: "chat.completion",
    created,
    model: requestedModel,
    ...(upstreamModel ? { upstream_model: upstreamModel } : {}),
    choices: [{ index: 0, message, logprobs: null, finish_reason: finish || "stop" }],
    usage: usage || undefined,
    system_fingerprint: sysfp || undefined,
  };
}

function isSse(upstream, text) {
  const ct = String(upstream.headers.get("content-type") || "");
  return ct.includes("event-stream") || text.trimStart().startsWith("data:");
}

function failureResponse(res, failure) {
  const parsed = parseJson(failure.body);
  return sendJson(res, failure.status, parsed || openAiError(failure.status, String(failure.body || "").slice(0, 800)));
}

async function handleChat(req, res, body) {
  const stream = body.stream === true;
  const requested = body.model || DEFAULT_MODEL;
  const payload = normalizeEffort({ ...body, model: mapModel(body.model) });
  const controller = new AbortController();
  req.on("close", () => controller.abort());

  const out = await poolCall("/chat/completions", { body: payload }, controller.signal);
  if (out.failure) return failureResponse(res, out.failure);

  const { res: upstream, release } = out;
  try {
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      const parsed = parseJson(text);
      return sendJson(res, upstream.status, parsed || openAiError(upstream.status, text.slice(0, 800) || upstream.statusText));
    }
    if (stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "access-control-allow-origin": "*",
      });
      await pipeline(Readable.fromWeb(upstream.body), res).catch(() => {});
      return;
    }
    const text = await upstream.text();
    if (isSse(upstream, text)) {
      try {
        const agg = aggregateSse(text, requested);
        if (agg) return sendJson(res, 200, agg);
      } catch (e) {
        return sendJson(res, 502, openAiError(502, `upstream stream error: ${e.message}`));
      }
      return sendJson(res, 502, openAiError(502, "empty upstream stream"));
    }
    const j = parseJson(text);
    if (j && j.model) j.model = requested;
    return sendJson(res, 200, j || openAiError(502, text.slice(0, 800) || "invalid upstream response"));
  } finally {
    release();
  }
}

async function handleResponses(req, res, body) {
  const stream = body.stream === true;
  const payload = normalizeEffort({ ...body, model: mapModel(body.model) });
  const controller = new AbortController();
  req.on("close", () => controller.abort());

  const out = await poolCall("/responses", { body: payload }, controller.signal);
  if (out.failure) return failureResponse(res, out.failure);

  const { res: upstream, release } = out;
  try {
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      const parsed = parseJson(text);
      return sendJson(res, upstream.status, parsed || openAiError(upstream.status, text.slice(0, 800) || upstream.statusText));
    }
    const ct = upstream.headers.get("content-type") || "application/json";
    if (stream || ct.includes("event-stream")) {
      res.writeHead(200, {
        "content-type": ct.includes("event-stream") ? "text/event-stream; charset=utf-8" : ct,
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "access-control-allow-origin": "*",
      });
      await pipeline(Readable.fromWeb(upstream.body), res).catch(() => {});
      return;
    }
    const text = await upstream.text();
    res.writeHead(200, { "content-type": ct, "access-control-allow-origin": "*" });
    res.end(text);
  } finally {
    release();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    });
    return res.end();
  }

  if (req.method === "GET" && (p === "/health" || p === "/v1/health")) {
    await Promise.all(ACCOUNTS.map(refreshBalance));
    return sendJson(res, 200, {
      ok: true,
      service: "deepai-direct",
      mode: "direct",
      uptime_s: Math.round((Date.now() - STARTED) / 1000),
      origin: API_ORIGIN,
      lane: LANE,
      models: CATALOG.length,
      accounts: ACCOUNTS.map((a) => ({
        name: a.name,
        in_flight: a.inFlight,
        cooldown_s: Math.max(0, Math.ceil((a.cooldownUntil - Date.now()) / 1000)),
        balance: a.balance,
        last_error: a.lastError,
        proxy: !!a.proxy,
      })),
    });
  }

  if (req.method === "GET" && (p === "/v1/models" || p === "/models")) {
    try { await refreshCatalog(false); } catch {}
    return sendJson(res, 200, { object: "list", data: CATALOG });
  }

  if (!authorize(req)) {
    return sendJson(res, 401, openAiError(401, "invalid API key", "authentication_error", "invalid_api_key"));
  }

  if (req.method === "POST" && (p === "/v1/chat/completions" || p === "/chat/completions")) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJson(res, 400, openAiError(400, `invalid JSON: ${e.message}`)); }
    const t0 = Date.now();
    try {
      await handleChat(req, res, body);
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, openAiError(500, e.message));
    }
    console.error(`[chat] model=${mapModel(body.model)} stream=${!!body.stream} status=${res.statusCode} ${Date.now() - t0}ms`);
    return;
  }

  if (req.method === "POST" && (p === "/v1/completions" || p === "/completions")) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJson(res, 400, openAiError(400, `invalid JSON: ${e.message}`)); }
    const prompt = Array.isArray(body.prompt) ? body.prompt.join("\n") : String(body.prompt ?? "");
    body = { ...body, messages: [{ role: "user", content: prompt }], stream: false };
    delete body.prompt;
    return handleChat(req, res, body);
  }

  if (req.method === "POST" && (p === "/v1/responses" || p === "/responses")) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJson(res, 400, openAiError(400, `invalid JSON: ${e.message}`)); }
    try {
      await handleResponses(req, res, body);
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, openAiError(500, e.message));
    }
    return;
  }

  if (req.method === "GET" && p === "/") {
    return sendJson(res, 200, {
      service: "deepai-direct",
      mode: "direct (no DeepAI Code app/server)",
      endpoints: ["/v1/models", "/v1/chat/completions", "/v1/responses", "/health"],
      accounts: ACCOUNTS.length,
      models: CATALOG.length,
    });
  }

  sendJson(res, 404, openAiError(404, `not found: ${req.method} ${p}`, "not_found"));
});

server.listen(PORT, HOST, () => {
  console.log(`deepai-direct listening on http://${HOST}:${PORT}`);
  console.log(`origin: ${API_ORIGIN}/deepai_code; lane: ${LANE}; accounts: ${ACCOUNTS.map((a) => a.name).join(", ")}`);
  console.log(`auth: ${CLIENT_KEY ? "API key required" : "open (localhost)"}; proxy support: ${ProxyAgent ? "yes" : "no (install undici)"}`);
  refreshCatalog(true).catch((e) => console.error(`[catalog] ${e.message}`));
  for (const a of ACCOUNTS) refreshBalance(a);
});

process.on("SIGHUP", () => {
  try {
    ACCOUNTS = loadAccounts();
    console.log(`[accounts] reloaded: ${ACCOUNTS.map((a) => a.name).join(", ")}`);
    for (const a of ACCOUNTS) refreshBalance(a);
  } catch (e) {
    console.error(`[accounts] reload failed: ${e.message}`);
  }
});
