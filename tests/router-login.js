// The browser talks to the real shell handler and a loopback router fixture.
// Test data is ephemeral. The server checks the transcript using Node crypto.
const assert = require("node:assert/strict");
const { createHash, createHmac, randomBytes, webcrypto } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const vm = require("node:vm");
const path = require("node:path");
const ui = path.resolve(__dirname, "../ui/xkeen-manager");
const read = name => fs.readFileSync(path.join(ui, name), "utf8").replace(/\r\n/g, "\n");
const source = read("backend/routing.cgi");
const functions = ["json_ok", "json_err", "json_unauthorized", "json_invalid_credentials",
  "auth_header_value", "auth_param_value", "auth_set_cookie_pair", "router_auth_exchange"];
const script = functions.map(name => {
  const start = source.indexOf("\n" + name + "() {");
  assert(start > 0);
  return source.slice(start, source.indexOf("\n}\n", start) + 2);
}).join("\n").replaceAll("/opt/bin/", "") +
  '\nrouter_auth_endpoint() { echo "127.0.0.1:$PORT"; }\nrouter_auth_exchange\n';

const user = "admin", input = randomBytes(12).toString("hex") + "тест";
const salt = randomBytes(16), nonce = randomBytes(24).toString("base64") + "%@#=:/";
const cookie = "ndm_session=" + randomBytes(16).toString("hex");
const mac = (key, data) => createHmac("sha3-512", key).update(data).digest();
let legacy = false, wrongServer = false, completed = 0, jar = "", clientKey, serverKey, stored, transcript;
const sign = data => {
  const mask = mac(stored, data);
  return Buffer.from(clientKey.map((x, i) => x ^ mask[i])).toString("base64");
};
const router = http.createServer(async (req, res) => {
  assert.equal(req.url, "/auth");
  if (req.method === "GET") {
    res.setHeader("WWW-Authenticate", ['x-ndw2-interactive session_cookie="ndm_session"',
      ...(legacy ? [] : ['x-ndw4-interactive endpoint="/auth"'])]);
    res.setHeader("Set-Cookie", cookie + "; Path=/");
    return res.writeHead(401).end();
  }
  assert.equal(req.headers.cookie, cookie);
  let raw = "";
  for await (const chunk of req) raw += chunk;
  assert(!raw.includes(input));
  const data = JSON.parse(raw);
  assert.equal(data.login, user);
  const reply = object => {
    res.setHeader("X-NDM-Data", Buffer.from(JSON.stringify(object)).toString("base64"));
    res.writeHead(401).end();
  };
  if (data.proof || data["signature-proof"]) assert.equal(data.nonce, nonce);
  if (data.proof) {
    if (data.proof !== sign(transcript)) return res.writeHead(401).end();
    const signature = mac(serverKey, transcript).toString("base64");
    transcript += ";signature4=" + signature;
    return reply({ signature: wrongServer ? Buffer.alloc(64).toString("base64") : signature });
  }
  if (data["signature-proof"]) {
    assert.equal(data["signature-proof"], sign(transcript));
    completed++;
    return res.writeHead(200).end();
  }
  const b64 = salt.toString("base64");
  transcript = `login1=${user},nonce1=${data.nonce};iter2=2,memcost2=8,nonce2=${nonce},salt2=${b64};login3=${user},nonce3=${nonce}`;
  reply({ salt: b64, nonce, iter: 2, memcost: 8 });
});

async function request(url, options) {
  if (url.endsWith("kind=login")) {
    assert(legacy, "NDW4 must not retry a password via NDW2");
    assert.equal(JSON.parse(options.body).loginB64, btoa(user));
    return new Response('{"ok":true}');
  }
  assert(url.endsWith("kind=auth-exchange"));
  assert(!options.body.includes(input));
  const env = { ...process.env, PORT: String(router.address().port), HTTP_COOKIE: jar,
    // Match uhttpd's real CGI environment: custom X-headers are not passed.
    HTTP_HOST: "router.test:8899", HTTP_ORIGIN: options.origin ?? "http://router.test:8899",
    CONTENT_TYPE: options.headers["Content-Type"],
    CONTENT_LENGTH: String(Buffer.byteLength(options.body)), HTTP_USER_AGENT: "Mock browser" };
  const proc = spawn("sh", ["-c", script], { env, stdio: ["pipe","pipe","inherit"] });
  let output = "";
  proc.stdout.on("data", chunk => { output += chunk; });
  // uhttpd may reject the headers and exit before Node writes the body.
  // Accept a closed pipe only when the CGI actually returned an HTTP 401.
  let writeError;
  proc.stdin.on("error", error => { writeError = error; });
  proc.stdin.end(options.body);
  await new Promise((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", code => code ? reject(new Error("CGI exited " + code)) : resolve());
  });
  const [headers, body] = output.replace(/\r/g, "").split("\n\n");
  const setCookie = headers.match(/Set-Cookie: ([^;]+);/i);
  if (setCookie) { assert(headers.includes("HttpOnly")); jar = setCookie[1]; }
  const status = Number(headers.match(/Status: (\d+)/)[1]);
  if (writeError && !(writeError.code === "EPIPE" && status === 401)) throw writeError;
  assert(!body.includes(cookie));
  return new Response(body, {status});
}
const dummy = new Proxy({}, { get: () => () => {} });
const ctx = { __ANTIGOBLIN_HEADLESS__: true, localStorage: dummy, window: dummy,
  document: {getElementById: () => dummy, querySelectorAll: () => [], documentElement: dummy},
  fetch: request, crypto: webcrypto, AbortController, setTimeout, clearTimeout,
  WebAssembly, TextEncoder, TextDecoder, Uint8Array, atob, btoa };
vm.createContext(ctx);
for (const name of ["hash-wasm.min.js", "router-login.js", "app.js"]) vm.runInContext(read(name), ctx);
async function main() {
  const root = await ctx.hashwasm.argon2id({password: input, salt, iterations: 2, memorySize: 8,
    parallelism: 1, hashLength: 64, outputType: "binary"});
  clientKey = mac(root, "NDW4 Interactive Client Key");
  serverKey = mac(root, "NDW4 Interactive Server Key");
  stored = createHash("sha3-512").update(clientKey).digest();
  await new Promise(resolve => router.listen(0, "127.0.0.1", resolve));
  for (const [origin, mime] of [
    ["", "application/json"], ["null", "application/json"],
    ["http://router.test:8898", "application/json"],
    ["http://router.test:8899.attacker.invalid", "application/json"],
    ["http://router.test:8899", "text/plain"]
  ]) {
    const reply = await request("?kind=auth-exchange", {origin,
      headers: {"Content-Type": mime}, body: JSON.stringify({step:"methods"})});
    assert.equal(reply.status, 401);
  }
  await assert.rejects(ctx.ndw4SignIn(user, input, async () => ({
    iter: 2, memcost: 8, nonce: "invalid\nnonce", salt: salt.toString("base64")
  })), /Unsupported NDW4/);
  // A rejected handshake precedes any password check.
  ctx.fetch = async () => new Response(null, { status: 401 });
  for (const step of ["methods", "nonce"]) {
    await assert.rejects(ctx.exchangeLogin(step), error => error.message === vm.runInContext("T.authUnavailable", ctx));
  }
  ctx.fetch = request;
  assert((await ctx.loginToRouter(user, input)).ok);
  assert.equal(completed, 1);
  await assert.rejects(ctx.loginToRouter(user, input + "x"), error => error.message === vm.runInContext("T.authRejected",ctx));
  wrongServer = true;
  await assert.rejects(ctx.loginToRouter(user, input), /server signature mismatch/);
  assert.equal(completed, 1);
  legacy = true;
  assert((await ctx.loginToRouter(user, input)).ok);
  console.log("PASS: direct NDW4, cookie continuity, rejection, server verification and legacy selection");
}
main().catch(error => { console.error(error.message, error.stack?.split("\n")[1]); process.exitCode = 1; }).finally(() => router.close());
