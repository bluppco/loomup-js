import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type CrudOptions, type CrudResponse, type RowMeteringMeta } from "../index.js";

test("CRUD metadata is opt-in, typed, and survives resource aliases", async () => {
  const original = globalThis.fetch;
  const row = { id: 1, title: "one" };
  const meta: RowMeteringMeta = {
    rows_read: 12, rows_written: 1, rows_returned: 1,
    metering: { version: 1, attempt_id: "attempt", status: "recorded" },
  };
  const requests: Array<{ method: string; url: string }> = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ method: init?.method ?? "GET", url: String(url) });
    return new Response(JSON.stringify({ data: row, meta }), { status: 200 });
  };
  try {
    const client = createClient<{ todos: typeof row }>({ url: "https://example.test" });
    const table = client.from("todos");
    const forwardingOptions = (options?: CrudOptions) => table.get(1, options);
    assert.deepEqual(await forwardingOptions(), row);
    assert.deepEqual(await forwardingOptions({ withMeta: true }), { data: row, meta });
    const plain: typeof row = await table.get(1);
    assert.deepEqual(plain, row);
    const full: CrudResponse<typeof row> = await table.get(1, { withMeta: true });
    assert.deepEqual(full, { data: row, meta });
    assert.deepEqual(await table.insert(row, { withMeta: true }), full);
    assert.deepEqual(await table.update(1, { title: "new" }, { withMeta: true }), full);
    assert.deepEqual(await table.delete(1, { withMeta: true }), full);
    const resource = client.resource("todos");
    assert.deepEqual(await resource.get(1, { withMeta: true }), full);
    assert.deepEqual(await resource.create(row, { withMeta: true }), full);
    assert.deepEqual(await resource.update(1, row, { withMeta: true }), full);
    assert.deepEqual(await resource.remove(1, { withMeta: true }), full);
    assert.deepEqual(await resource.delete(1, { withMeta: true }), full);
    assert.deepEqual(await resource.create(row), row);
    assert.ok(requests.every((r) => !r.url.includes("withMeta")));
  } finally { globalThis.fetch = original; }
});

test("withMeta supports older servers with no metadata", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ data: { id: 1 } }));
  try {
    const client = createClient({ url: "https://example.test" });
    assert.deepEqual(await client.from("items").get(1, { withMeta: true }), { data: { id: 1 } });
  } finally { globalThis.fetch = original; }
});
