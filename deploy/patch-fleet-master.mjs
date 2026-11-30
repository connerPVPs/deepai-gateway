#!/usr/bin/env node
// Add a token-protected /deepai/* reverse proxy to the existing fleet master.
// Usage: node patch-fleet-master.mjs [/data/workspace/fleet/master.mjs]
import fs from "node:fs";

const file = process.argv[2] || "/data/workspace/fleet/master.mjs";
let src = fs.readFileSync(file, "utf8");
if (src.includes("DEEPAI_GATEWAY_PROXY")) {
  console.log(JSON.stringify({ ok: true, already: true, file }));
  process.exit(0);
}

const envAnchor = 'const MODEL_API_KEY = process.env.MODEL_API_KEY || "";';
if (!src.includes(envAnchor)) {
  console.error("anchor missing: MODEL_API_KEY");
  process.exit(2);
}
src = src.replace(
  envAnchor,
  envAnchor + '\n// DEEPAI_GATEWAY_PROXY\nconst DEEPAI_BASE = process.env.DEEPAI_BASE || "http://127.0.0.1:4100";'
);

const proxyFn = `
// DEEPAI_GATEWAY_PROXY: forward /deepai/* to the loopback DeepAI gateway.
function proxyDeepAI(req, res, path, search) {
  let target;
  try {
    target = new URL(path + (search || ""), DEEPAI_BASE);
  } catch {
    json(res, 400, { error: "bad deepai path" });
    return;
  }
  const headers = { ...req.headers };
  delete headers.host;
  delete headers["content-length"];
  if (MODEL_API_KEY) headers.authorization = \`Bearer \${MODEL_API_KEY}\`;
  const up = http.request(target, { method: req.method, headers }, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (!res.headersSent) json(res, 502, { error: "deepai upstream error", detail: String(e).slice(0, 200) });
    else res.destroy();
  });
  req.pipe(up);
}
`;
const readAnchor = "function read(req) {";
if (!src.includes(readAnchor)) {
  console.error("anchor missing: read(req)");
  process.exit(3);
}
src = src.replace(readAnchor, proxyFn + "\n" + readAnchor);

const routeBlock = `
  // DEEPAI_GATEWAY_PROXY
  if (p === "/deepai" || p.startsWith("/deepai/")) {
    if (!modelAuthed(req, url)) {
      json(res, 401, { error: { message: "invalid or missing api key", type: "invalid_request_error" } });
      return;
    }
    const sub = p === "/deepai" ? "/" : p.slice("/deepai".length);
    return void proxyDeepAI(req, res, sub, url.search);
  }
`;
const authAnchor = '  if (!authed(req, p) && !p.startsWith("/v1/")) { json(res, 401, { error: "bad fleet token" }); return; }';
if (!src.includes(authAnchor)) {
  console.error("anchor missing: fleet auth");
  process.exit(4);
}
src = src.replace(authAnchor, routeBlock + "\n" + authAnchor);

const backup = `${file}.bak-deepai-${Math.floor(Date.now() / 1000)}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src);
console.log(JSON.stringify({ ok: true, patched: file, backup }));
