import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient, LoomupError } from "../index.js";

test("workspace quota APIs preserve scope and propagate denied cleanup", async () => {
  const previous = globalThis.fetch;
  const requests: Array<{ url: string; method?: string }> = [];
  globalThis.fetch = (async (url, init) => {
    requests.push({ url: String(url), method: init?.method });
    if (init?.method === "DELETE") return new Response(JSON.stringify({ error: { code: "storage_object_in_use", message: "File is active" } }), { status: 409 });
    return new Response(JSON.stringify({ data: requests.length === 1 ? { accounting_ready: true, stored_bytes: 100, reserved_bytes: 20, project_count: 3, project_limit: 3, limit_bytes: 1024 } : { objects: [], next_offset: null } }));
  }) as typeof fetch;
  try {
    const bucket = createClient({ url: "https://api.test", serviceKey: "backend" }).storage.from("files");
    assert.equal((await bucket.workspaceUsage("w/1")).stored_bytes, 100);
    assert.deepEqual(await bucket.workspaceObjects("w/1", 50), { objects: [], next_offset: null });
    await assert.rejects(bucket.cleanupWorkspaceObject("w/1", "object/1"), (e: unknown) => e instanceof LoomupError && e.code === "storage_object_in_use");
    await assert.rejects(bucket.workspaceObjects("w/1", -1), /offset/);
    assert.match(requests[0]!.url, /quota\/workspace\/w%2F1$/);
    assert.match(requests[1]!.url, /objects\?offset=50$/);
    assert.match(requests[2]!.url, /objects\/object%2F1$/);
    assert.equal(requests.length, 3);
  } finally { globalThis.fetch = previous; }
});
