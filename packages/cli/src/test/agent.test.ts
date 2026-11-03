import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runCli } from "../cli.js";

const originalEnv = { ...process.env };
afterEach(() => { process.env = { ...originalEnv }; });

async function fixture(handler?: (request: IncomingMessage, response: ServerResponse) => boolean) {
  const directory = await mkdtemp(join(tmpdir(), "loomup-agent-cli-"));
  const received: Array<{ url: string; auth?: string; body: string }> = [];
  let renewals = 0;
  let disconnected = false;
  const context = { registration_id: "reg_1", grant_id: "grant_1", workspace_id: "ws_1", expires_at: Math.floor(Date.now() / 1000) + 86400,
    projects: [{ id: "project_1", name: "Project", base_url: "unused", scopes: ["resource:todos:read", "schema:apply"] }] };
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => { raw += chunk; });
    request.on("end", () => {
      received.push({ url: request.url!, auth: request.headers.authorization, body: raw });
      if (handler?.(request, response)) return;
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/agent/identity") response.end(JSON.stringify({
        registration_id: "reg_1", claim_token: "clm_private", claim: {
          user_code: "123456", expires_in: 600, interval: 5, verification_uri: `${platform}/platform/claim?attempt=one`,
        },
      }));
      else if (request.url === "/oauth2/token") {
        const input = new URLSearchParams(raw);
        if (input.has("assertion")) renewals++;
        response.end(JSON.stringify({ access_token: `loomup_agent_private_${renewals}`, token_type: "Bearer", expires_in: 900,
          identity_assertion: "assertion_private", assertion_expires: new Date(Date.now() + 30 * 86400000).toISOString(),
        }));
      } else if (request.url === "/platform/api/agent/context") response.end(JSON.stringify({ data: context }));
      else if (request.url === "/platform/api/agent/disconnect") { disconnected = true; response.end(JSON.stringify({ data: {} })); }
      else if (request.url?.startsWith("/p/project_1/api/todos")) response.end(JSON.stringify({ data: [{ id: "1", title: "Scoped" }], meta: { total: 1 } }));
      else if (request.url?.includes("/schema/migrate")) response.end(JSON.stringify({ data: {
        project_id: "project_1", schema_sha256: "abcdef1234567890", revision: 4, applied: false,
        plan: { actions: [], blockers: [], warnings: [] },
      } }));
      else { response.statusCode = 404; response.end(JSON.stringify({ error: { message: "missing" } })); }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const platform = `http://127.0.0.1:${address.port}`;
  const stdout: string[] = []; const stderr: string[] = [];
  const options = { cwd: directory, agentDirectory: join(directory, "agents"), credentialPath: join(directory, "human.json"), platformUrl: platform,
    agentWait: async () => {}, io: { stdout: (value: string) => stdout.push(value), stderr: (value: string) => stderr.push(value) } };
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "fixture", loomup: { url: platform, project: "project_1" } }));
  await writeFile(join(directory, "loomup.schema.yaml"), "todos:\n  title: text\n");
  return { directory, options, received, stdout, stderr, platform, context,
    get renewals() { return renewals; }, get disconnected() { return disconnected; },
    profile: join(directory, "agents", "bot.json"),
    login: () => runCli(["agent", "login", "--profile", "bot", "--email", "hint@example.com", "--scope", "resource:todos:read", "--scope", "schema:apply"], options),
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

test("agent approval persists private credentials and uses granted HTTP routes without human fallback", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.login(), 0);
    const stored = JSON.parse(await readFile(f.profile, "utf8"));
    assert.equal(stored.identity_assertion, "assertion_private");
    assert.equal((await stat(f.profile)).mode & 0o777, 0o600);
    assert.equal((await stat(join(f.directory, "agents"))).mode & 0o777, 0o700);
    const registration = JSON.parse(f.received[0]!.body);
    assert.deepEqual(registration.requested_scopes, ["resource:todos:read", "schema:apply"]);
    process.env.LOOMUP_API_KEY = "loomup_sk_human";
    process.env.LOOMUP_PLATFORM_TOKEN = "human_session";
    process.env.LOOMUP_WORKSPACE_API_KEY = "lbsk_human";
    assert.equal(await runCli(["data", "list", "todos", "--agent", "bot", "--json"], f.options), 0);
    assert.equal(f.received.at(-1)?.auth, "Bearer loomup_agent_private_0");
    assert.equal(await runCli(["data", "resources", "--agent", "bot", "--json"], f.options), 0);
    assert.ok(f.stdout.at(-1)?.includes("todos"));
    assert.equal(await runCli(["migrate", "--plan", "--agent", "bot"], f.options), 0);
    assert.equal(f.received.at(-1)?.auth, "Bearer loomup_agent_private_0");
    assert.equal(await runCli(["projects", "create", "--agent", "bot"], f.options), 2);
    assert.equal(await runCli(["data", "list", "todos", "--agent", "missing"], f.options), 1);
    const logs = [...f.stdout, ...f.stderr].join("\n");
    for (const secret of ["assertion_private", "loomup_agent_private", "human_session", "clm_private"]) assert.ok(!logs.includes(secret));
  } finally { await f.close(); }
});

test("renewal preserves assertion expiry, survives process state reload, and disconnects the grant", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.login(), 0);
    const stored = JSON.parse(await readFile(f.profile, "utf8"));
    stored.token_expires_at = 0;
    await writeFile(f.profile, JSON.stringify(stored));
    assert.equal(await runCli(["agent", "status", "--profile", "bot", "--json"], f.options), 0);
    assert.equal(f.renewals, 1);
    const renewed = JSON.parse(await readFile(f.profile, "utf8"));
    assert.equal(renewed.assertion_expires, stored.assertion_expires);
    assert.equal(await runCli(["agent", "logout", "--profile", "bot"], f.options), 0);
    assert.equal(f.disconnected, true);
    await assert.rejects(readFile(f.profile), { code: "ENOENT" });
  } finally { await f.close(); }
});

test("expired assertions and out-of-grant projects do not fall back or contact a data API", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.login(), 0);
    const baseline = f.received.length;
    assert.equal(await runCli(["data", "list", "todos", "--project", "other", "--agent", "bot"], f.options), 1);
    assert.equal(f.received.length, baseline + 1); // filtered context only
    const stored = JSON.parse(await readFile(f.profile, "utf8"));
    stored.assertion_expires = "2000-01-01T00:00:00Z";
    await writeFile(f.profile, JSON.stringify(stored));
    const before = f.received.length;
    process.env.LOOMUP_PLATFORM_TOKEN = "human_session";
    assert.equal(await runCli(["data", "list", "todos", "--agent", "bot"], f.options), 1);
    assert.equal(f.received.length, before);
  } finally { await f.close(); }
});

test("agent transport rejects redirects and foreign package origins before leaking credentials", async () => {
  let foreignRequests = 0;
  const foreign = createServer((_request, response) => { foreignRequests++; response.end("{}"); });
  await new Promise<void>(resolve => foreign.listen(0, "127.0.0.1", resolve));
  const address = foreign.address(); assert.ok(address && typeof address !== "string");
  const foreignUrl = `http://127.0.0.1:${address.port}`;
  const f = await fixture((request, response) => {
    if (request.url?.startsWith("/p/")) { response.writeHead(307, { Location: foreignUrl }); response.end(); return true; }
    return false;
  });
  try {
    assert.equal(await f.login(), 0);
    assert.equal(await runCli(["data", "list", "todos", "--agent", "bot"], f.options), 1);
    assert.equal(foreignRequests, 0);
    await writeFile(join(f.directory, "package.json"), JSON.stringify({ name: "fixture", loomup: { url: foreignUrl, project: "project_1" } }));
    assert.equal(await runCli(["data", "list", "todos", "--agent", "bot"], f.options), 1);
    assert.equal(foreignRequests, 0);
  } finally { await f.close(); await new Promise<void>(resolve => foreign.close(() => resolve())); }
});

test("agent profiles cannot traverse directories and failed disconnect keeps retry credentials", async () => {
  const f = await fixture((request, response) => {
    if (request.url === "/platform/api/agent/disconnect") { response.writeHead(503); response.end("{}"); return true; }
    return false;
  });
  try {
    assert.equal(await runCli(["agent", "login", "--profile", "../bad", "--email", "hint@example.com", "--scope", "schema:plan"], f.options), 1);
    assert.equal(f.received.length, 0);
    assert.equal(await f.login(), 0);
    assert.equal(await runCli(["agent", "logout", "--profile", "bot"], f.options), 1);
    assert.ok(await readFile(f.profile));
    assert.equal(await f.login(), 1);
  } finally { await f.close(); }
});

test("simultaneous renewals write complete private profiles and keep the original approval expiry", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.login(), 0);
    const stored = JSON.parse(await readFile(f.profile, "utf8"));
    stored.token_expires_at = 0;
    await writeFile(f.profile, JSON.stringify(stored));
    const results = await Promise.all([
      runCli(["agent", "status", "--profile", "bot"], f.options),
      runCli(["agent", "status", "--profile", "bot"], f.options),
    ]);
    assert.deepEqual(results, [0, 0]);
    const renewed = JSON.parse(await readFile(f.profile, "utf8"));
    assert.equal(renewed.assertion_expires, stored.assertion_expires);
    assert.ok(renewed.access_token.startsWith("loomup_agent_"));
    assert.equal((await stat(f.profile)).mode & 0o777, 0o600);
  } finally { await f.close(); }
});

test("malformed stored profiles fail before any network request or human fallback", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.login(), 0);
    const stored = JSON.parse(await readFile(f.profile, "utf8"));
    stored.token_expires_at = "forever";
    await writeFile(f.profile, JSON.stringify(stored));
    const before = f.received.length;
    process.env.LOOMUP_PLATFORM_TOKEN = "human_session";
    process.env.LOOMUP_AGENT_PROFILE = "bot";
    assert.equal(await runCli(["data", "list", "todos"], f.options), 1);
    assert.equal(f.received.length, before);
    assert.ok(f.stderr.at(-1)?.includes("invalid agent profile"));
  } finally { await f.close(); }
});

test("claim rejection and malformed token responses never persist or print credentials", async () => {
  for (const tokenBody of [{ error: "access_denied", error_description: "clm_private" }, { access_token: "unsafe_private", token_type: "Bearer", expires_in: 900 }]) {
    const f = await fixture((request, response) => {
      if (request.url === "/oauth2/token") {
        response.writeHead("error" in tokenBody ? 400 : 200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(tokenBody)); return true;
      }
      return false;
    });
    try {
      assert.equal(await f.login(), 1);
      await assert.rejects(readFile(f.profile), { code: "ENOENT" });
      assert.ok(!f.stderr.join("\n").includes("clm_private"));
      assert.ok(!f.stderr.join("\n").includes("unsafe_private"));
    } finally { await f.close(); }
  }
});

test("empty explicit and environment agent selectors fail closed without using human credentials", async () => {
  const f = await fixture();
  try {
    process.env.LOOMUP_PLATFORM_TOKEN = "human_session";
    assert.equal(await runCli(["data", "list", "todos", "--agent="], f.options), 2);
    process.env.LOOMUP_AGENT_PROFILE = "   ";
    assert.equal(await runCli(["data", "list", "todos"], f.options), 2);
    assert.equal(f.received.length, 0);
  } finally { await f.close(); }
});

test("local forget permits new approval after expiry or revocation and never claims remote revocation", async () => {
  const f = await fixture((request, response) => {
    if (request.url === "/platform/api/agent/disconnect") { response.writeHead(401); response.end("{}"); return true; }
    return false;
  });
  try {
    assert.equal(await f.login(), 0);
    const stored = JSON.parse(await readFile(f.profile, "utf8"));
    stored.assertion_expires = "2000-01-01T00:00:00Z";
    await writeFile(f.profile, JSON.stringify(stored));
    assert.equal(await runCli(["agent", "logout", "--profile", "bot"], f.options), 1);
    assert.equal(await runCli(["agent", "forget", "--profile", "bot"], f.options), 0);
    assert.ok(f.stdout.at(-1)?.includes("Remote access was not revoked"));
    assert.equal(await f.login(), 0);
    assert.equal(await runCli(["agent", "logout", "--profile", "bot"], f.options), 1);
    assert.equal(await runCli(["agent", "forget", "--profile", "bot"], f.options), 0);
    assert.equal(await f.login(), 0);
  } finally { await f.close(); }
});
