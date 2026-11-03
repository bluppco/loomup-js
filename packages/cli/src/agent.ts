import { AsyncLocalStorage } from "node:async_hooks";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export type AgentProject = { id: string; name: string; base_url: string; scopes: string[] };
export type AgentContext = {
  registration_id: string; grant_id: string; workspace_id: string;
  expires_at: number; projects: AgentProject[];
};
type Profile = {
  platform: string; identity_assertion: string; assertion_expires: string;
  access_token: string; token_expires_at: number; context: AgentContext;
};
type TokenResponse = {
  access_token: string; token_type: string; expires_in: number;
  identity_assertion?: string; assertion_expires?: string;
};
type AgentIO = { stdout(value: string): void; stderr(value: string): void };
const CLAIM_GRANT = "urn:workos:agent-auth:grant-type:claim";
const JWT_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const agentRuntime = new AsyncLocalStorage<AgentSession>();

function profilePath(directory: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw new Error("agent profile must be 1–64 letters, numbers, underscores, or hyphens");
  }
  return join(directory, `${name}.json`);
}

async function save(path: string, profile: Profile, exclusive = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(profile)}\n`, { mode: 0o600, flag: "wx" });
    if (exclusive) await link(temporary, path);
    else await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export function assertAgentDestination(url: string, platform: string): void {
  const parsed = new URL(url);
  const expected = new URL(platform);
  if (parsed.origin !== expected.origin || parsed.username || parsed.password || parsed.hash) {
    throw new Error("agent credentials may only be sent to the canonical Loomup origin");
  }
}

async function transport(platform: string, path: string, init: RequestInit): Promise<{ response: Response; body: any }> {
  const url = new URL(path, platform).toString();
  assertAgentDestination(url, platform);
  let response: Response;
  try {
    response = await fetch(url, {
      ...init, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Accept: "application/json", ...init.headers },
    });
  } catch {
    throw new Error("cannot reach Loomup agent authentication; redirects are not permitted");
  }
  let body: any;
  try { body = await response.json(); }
  catch { throw new Error("invalid Loomup agent authentication response"); }
  return { response, body };
}

function validateToken(body: any): asserts body is TokenResponse {
  if (!body || typeof body.access_token !== "string" || !body.access_token.startsWith("loomup_agent_") ||
      body.token_type?.toLowerCase() !== "bearer" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
    throw new Error("invalid Loomup agent token response");
  }
}

function validateContext(body: any): asserts body is AgentContext {
  if (!body || typeof body.grant_id !== "string" || typeof body.workspace_id !== "string" ||
      !Array.isArray(body.projects) || !body.projects.every((project: any) =>
        typeof project.id === "string" && typeof project.name === "string" &&
        Array.isArray(project.scopes) && project.scopes.every((scope: unknown) => typeof scope === "string"))) {
    throw new Error("invalid Loomup agent context response");
  }
}

export class AgentSession {
  private currentContext?: AgentContext;
  private refreshing?: Promise<string>;
  private constructor(readonly platform: string, private path: string, private profile: Profile) {}

  static async load(platform: string, directory: string, name: string): Promise<AgentSession> {
    const path = profilePath(directory, name);
    let profile: Profile;
    try { profile = JSON.parse(await readFile(path, "utf8")); }
    catch { throw new Error("agent profile unavailable; run `loomup agent login` with this profile"); }
    if (profile.platform !== platform || typeof profile.identity_assertion !== "string" ||
        !Number.isFinite(Date.parse(profile.assertion_expires)) ||
        typeof profile.access_token !== "string" || !profile.access_token.startsWith("loomup_agent_") || !Number.isFinite(profile.token_expires_at)) {
      throw new Error("invalid agent profile; a new owner approval is required");
    }
    return new AgentSession(platform, path, profile);
  }

  async token(): Promise<string> {
    if (Date.parse(this.profile.assertion_expires) <= Date.now()) {
      throw new Error("agent approval expired; run `loomup agent login` for a new owner approval");
    }
    if (this.profile.token_expires_at > Date.now() + 15_000) return this.profile.access_token;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.renew().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async renew(): Promise<string> {
    const { response, body } = await transport(this.platform, "/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: JWT_GRANT, assertion: this.profile.identity_assertion }),
    });
    if (!response.ok) throw new Error("agent renewal failed; a new owner approval may be required");
    validateToken(body);
    this.profile.access_token = body.access_token;
    this.profile.token_expires_at = Math.min(Date.now() + body.expires_in * 1000, Date.parse(this.profile.assertion_expires));
    await save(this.path, this.profile);
    return body.access_token;
  }

  async context(): Promise<AgentContext> {
    if (this.currentContext) return this.currentContext;
    const { response, body } = await transport(this.platform, "/platform/api/agent/context", {
      headers: { Authorization: `Bearer ${await this.token()}` },
    });
    if (!response.ok) throw new Error("agent access is unavailable; owner approval may be required");
    validateContext(body.data);
    this.currentContext = body.data;
    return body.data;
  }

  async project(id: string, url: string): Promise<AgentProject> {
    assertAgentDestination(url, this.platform);
    // Hosted project APIs are always rooted directly at the canonical origin.
    if (new URL(url).pathname !== "/" || new URL(url).search) {
      throw new Error("agent mode requires the canonical Loomup platform URL");
    }
    const project = (await this.context()).projects.find((project) => project.id === id);
    if (!project) throw new Error("project is outside this agent's approved grant");
    return project;
  }

  async disconnect(): Promise<void> {
    const { response } = await transport(this.platform, "/platform/api/agent/disconnect", {
      method: "POST", headers: { Authorization: `Bearer ${await this.token()}` },
    });
    if (!response.ok) throw new Error("agent disconnect failed; local credentials retained so you can retry or revoke access in the console");
    await unlink(this.path);
  }
}

export async function agentLogin(input: {
  platform: string; directory: string; name: string; email: string; scopes: string[]; projects: string[];
  io: AgentIO; wait?: (milliseconds: number) => Promise<void>;
}): Promise<void> {
  const path = profilePath(input.directory, input.name);
  try {
    await readFile(path);
    throw new Error("agent profile already exists; disconnect it before requesting a new approval");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!input.email.trim() || !input.scopes.length) throw new Error("agent login requires --email and at least one --scope");
  const { response, body } = await transport(input.platform, "/agent/identity", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "service_auth", login_hint: input.email, agent_name: input.name,
      requested_scopes: input.scopes, project_ids: input.projects }),
  });
  if (!response.ok) throw new Error("Loomup rejected the agent registration request");
  if (!body?.claim || typeof body.claim.verification_uri !== "string" ||
      typeof body.claim.user_code !== "string" || typeof body.claim_token !== "string" ||
      !Number.isFinite(body.claim.expires_in) || body.claim.expires_in <= 0 ||
      !Number.isFinite(body.claim.interval) || body.claim.interval < 1) {
    throw new Error("invalid Loomup agent claim response");
  }
  assertAgentDestination(body.claim.verification_uri, input.platform);
  input.io.stderr(`Approve this agent at ${body.claim.verification_uri}`);
  input.io.stderr(`Enter code: ${body.claim.user_code}`);
  const deadline = Date.now() + body.claim.expires_in * 1000;
  let interval = Math.max(5, body.claim.interval) * 1000;
  while (Date.now() < deadline) {
    await (input.wait ?? sleep)(interval);
    const poll = await transport(input.platform, "/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: CLAIM_GRANT, claim_token: body.claim_token }),
    });
    if (!poll.response.ok) {
      if (poll.body?.error === "authorization_pending") continue;
      if (poll.body?.error === "slow_down") { interval += 5000; continue; }
      throw new Error("agent approval was denied or expired; run `loomup agent login` to try again");
    }
    validateToken(poll.body);
    if (typeof poll.body.identity_assertion !== "string" || typeof poll.body.assertion_expires !== "string" ||
        !Number.isFinite(Date.parse(poll.body.assertion_expires)) || Date.parse(poll.body.assertion_expires) <= Date.now()) {
      throw new Error("invalid Loomup agent assertion response");
    }
    const context = await transport(input.platform, "/platform/api/agent/context", {
      headers: { Authorization: `Bearer ${poll.body.access_token}` },
    });
    if (!context.response.ok) throw new Error("cannot read the approved agent grant");
    validateContext(context.body.data);
    await save(path, {
      platform: input.platform, identity_assertion: poll.body.identity_assertion,
      assertion_expires: poll.body.assertion_expires, access_token: poll.body.access_token,
      token_expires_at: Math.min(Date.now() + poll.body.expires_in * 1000, Date.parse(poll.body.assertion_expires)),
      context: context.body.data,
    }, true);
    input.io.stdout(`Agent profile ${input.name} approved for ${context.body.data.projects.length} project(s).`);
    return;
  }
  throw new Error("agent approval attempt expired; run `loomup agent login` to try again");
}

export async function forgetAgentProfile(directory: string, name: string): Promise<void> {
  await unlink(profilePath(directory, name));
}
