#!/usr/bin/env node
/*
 * Local webhook receiver for testing Linkbox deliveries.
 *
 * Start:
 *   node scripts/webhook-receiver.mjs --port 8787 --secret <webhook-secret>
 *
 * Expose it through Cloudflare Tunnel:
 *   cloudflared tunnel --url http://127.0.0.1:8787
 *
 * Open the public URL in a browser to inspect incoming requests.
 * A URL query can force a response status for retry testing:
 *   https://<tunnel-host>/hook?status=500
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

function readArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const port = Number(readArg("--port", process.env.PORT ?? "8787"));
const secret = readArg("--secret", process.env.WEBHOOK_SECRET ?? "");
const defaultStatus = Number(
  readArg("--status", process.env.WEBHOOK_RESPONSE_STATUS ?? "200"),
);
const maxBodyBytes = 1024 * 1024;
const requests = [];

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function verifySignature(headers, body) {
  if (secret === "") {
    return null;
  }

  const timestamp = String(headers["x-linkbox-timestamp"] ?? "");
  const signature = String(headers["x-linkbox-signature"] ?? "");
  const expected = `t=${timestamp},v1=${createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex")}`;
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function renderPage() {
  const rows = requests
    .slice()
    .reverse()
    .map((request) => {
      const hmac =
        request.hmacValid === null
          ? "secret not configured"
          : request.hmacValid
            ? "VALID"
            : "INVALID";
      return `
        <article>
          <h2>${escapeHtml(request.receivedAt)} — ${escapeHtml(request.method)} ${escapeHtml(request.path)}</h2>
          <p><strong>HMAC:</strong> ${escapeHtml(hmac)} <strong>Status:</strong> ${request.responseStatus}</p>
          <pre>${escapeHtml(JSON.stringify(request.headers, null, 2))}</pre>
          <pre>${escapeHtml(request.body)}</pre>
        </article>
      `;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="2">
  <title>Linkbox webhook receiver</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; background: #111; color: #eee; }
    article { border: 1px solid #444; border-radius: 8px; padding: 1rem; margin-bottom: 1rem; }
    pre { overflow: auto; background: #1b1b1b; padding: 0.75rem; border-radius: 6px; }
    h1, h2 { margin-top: 0; }
    .hint { color: #aaa; }
  </style>
</head>
<body>
  <h1>Linkbox webhook receiver</h1>
  <p class="hint">Local listener on port ${port}. Requests: ${requests.length}. HMAC secret: ${secret === "" ? "not configured" : "configured"}. Auto-refresh every 2 seconds.</p>
  ${rows || "<p>No webhook requests yet.</p>"}
</body>
</html>`;
}

const server = createServer(async (req, res) => {
  const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "GET" && requestUrl.pathname === "/api/requests") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(requests));
    return;
  }

  if (req.method === "GET") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(renderPage());
    return;
  }

  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBodyBytes) {
      res.statusCode = 413;
      res.end("request body too large");
      return;
    }
  }

  let responseStatus = defaultStatus;
  const requestedStatus = requestUrl.searchParams.get("status");
  if (requestedStatus !== null) {
    const parsed = Number(requestedStatus);
    if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) {
      responseStatus = parsed;
    }
  }

  const record = {
    receivedAt: new Date().toISOString(),
    method: req.method ?? "",
    path: req.url ?? "",
    headers: req.headers,
    body,
    hmacValid: verifySignature(req.headers, body),
    responseStatus,
  };
  requests.push(record);
  if (requests.length > 100) {
    requests.shift();
  }

  console.log(
    JSON.stringify({
      receivedAt: record.receivedAt,
      method: record.method,
      path: record.path,
      event: req.headers["x-linkbox-event"],
      delivery: req.headers["x-linkbox-delivery"],
      hmacValid: record.hmacValid,
      responseStatus,
    }),
  );

  res.statusCode = responseStatus;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: responseStatus >= 200 && responseStatus < 300 }));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Linkbox webhook receiver: http://127.0.0.1:${port}`);
  if (secret === "") {
    console.log("HMAC secret is not configured; signature checks are disabled.");
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
