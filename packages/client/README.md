# @loomup/client

TypeScript client for [Loomup](https://tryloomup.com): authentication, typed
resource CRUD, realtime subscriptions, object storage, and sync primitives for
browsers and server-side JavaScript.

## Install

```bash
npm install @loomup/client
```

## Quick start

```ts
import { createClient } from "@loomup/client";

const loomup = createClient({ url: "http://127.0.0.1:3000" });
const session = await loomup.auth.signUp({
  email: "user@example.com",
  password: "secret12",
});

if ("verification_required" in session) {
  // Show a “check your inbox” screen. No session exists yet.
  console.log(session.user.email, session.expires_in);
} else {
  await loomup.from("todos").insert({
    user_id: session.user!.id,
    title: "Ship Loomup",
    completed: false,
  });

  const unsubscribe = loomup.from("todos").subscribe((event) => {
    console.log(event.op, event.data);
  });

  unsubscribe();
}
```

Projects with verification enabled return a pending result from `signUp`.
Complete the emailed one-use link, or resend it, with:

```ts
await loomup.auth.resendVerification("user@example.com");
const session = await loomup.auth.confirmVerification(token);

await loomup.auth.requestPasswordReset("user@example.com");
await loomup.auth.confirmPasswordReset({ token, password: "new-secret12" });

// Trusted backend with a project:backend service key:
await loomup.users.invite({
  email: "teammate@example.com",
  role: "user",
  redirectTo: "https://app.example.com/acme/join/workspace-token",
});
await loomup.auth.acceptInvitation({ token, password: "secret12" });
```

Social login uses a one-use code plus a client-held verifier:

```ts
const authorization = await loomup.auth.authorizeOAuth({
  provider: "google", // or "apple" / "github"
  redirectTo: "https://app.example.com/auth/callback",
});
sessionStorage.setItem("loomup-oauth-verifier", authorization.code_verifier);
location.assign(authorization.authorization_url);

// On the registered callback route:
const code = new URL(location.href).searchParams.get("code")!;
await loomup.auth.exchangeOAuthCode({
  code,
  codeVerifier: sessionStorage.getItem("loomup-oauth-verifier")!,
});
```

React and Vue expose `signInWithOAuth` and `completeOAuthSignIn`. Next, Nuxt,
and Astro include server-owned start/callback handlers so the verifier remains
in an HttpOnly transient cookie. React Native exports `signInWithOAuth` with an
app-provided secure browser/deep-link launcher.

Browsers and modern runtimes provide `WebSocket` globally. In older Node.js
runtimes, pass a compatible implementation through `WebSocketImpl` when using
realtime subscriptions.

The client multiplexes all active subscriptions over one WebSocket. Calling a
subscription's returned cleanup function leaves that socket open while other
subscriptions remain and closes it automatically after the final subscription
is removed. Use `client.closeRealtime()` only to dispose every active realtime
subscription at once, such as during sign-out or client replacement.

With at least one active subscription, the client sends a correlated
text-frame heartbeat every 25 seconds and waits 12 seconds for the matching
pong. If an apparently open socket stops carrying application data, the client
retires it, reconnects with jitter, reauthenticates, resubscribes, and performs
the existing REST resync. Late events from the retired socket are ignored.

In browsers, an `offline` event retires the socket and pauses reconnect,
heartbeat, and subscription retry timers while retaining active subscribers.
New connections are deferred while `navigator.onLine` is `false`. An `online`
event reconnects immediately instead of waiting for an old backoff timer;
ordinary connection failures still use exponential backoff with jitter because
browser connectivity does not guarantee the server is reachable. This works
with `realtimeHeartbeat: false` too. Runtimes without browser connectivity APIs
keep their normal retry behavior, and `subscribeReady()` retains its timeout.

`client.realtimeStatus` reports `connecting`, `live`, `stale`, or
`reconnecting`; `client.onRealtimeStatus(handler)` can observe transitions.

Transport liveness does not imply that subscriptions have been acknowledged.
`client.onSubscriptionStatus(handler)` immediately supplies the current array of
`{ table, rowId?, status: "pending" | "ready" | "error", error? }` entries and
subsequent changes. Acknowledgments are correlated to the current subscription
attempt; failed or timed-out subscriptions retain their listeners and retry with
2–30 second exponential backoff. Reauthentication invalidates previous readiness.

When a `SyncStore` owns recovery, create its client with `realtimeResync: false`.
The store catches up through the durable cursor after subscription recovery,
including missed deletions. The default remains `true` for clients that depend on
legacy REST row-resync events after reconnect.
Most applications do not need either. Timing can be adjusted for tests or
proxy-specific deployments:

```ts
const loomup = createClient({
  url: "https://project.example",
  realtimeHeartbeat: { intervalMs: 25_000, timeoutMs: 12_000 },
});
```

Deploy server text-pong support before publishing a client release with this
watchdog enabled. The server's RFC WebSocket Ping/Pong remains independent.

Additional exports:

- `@loomup/client/access` — typed access-profile definitions.
- `@loomup/client/studio` — browser runtime used by Loomup Studio.

See the [Loomup SDK documentation](https://tryloomup.com/docs) for authentication,
typed resources, storage, realtime, and offline sync guides.

## License

MIT

## Notification presentation and preferences

Declare application-owned `$notifications.templates` in `loomup.schema.yaml`
(or `notifications.templates` in a Studio Resource manifest). Use a nullable
JSON `presentation_field` to save the rendered wording with each inbox row.
`$push` remains authoritative for recipients and delivery enablement. Run
`loomup generate` after adding the JSON column, review `loomup migrate --plan`,
and apply the schema after upgrading the backend.

```ts
// Trusted application server only: requires a project:backend service key.
await server.push.send({
  type: "mention",
  recipients: [recipientId],
  idempotency_key: `comment:${commentId}:${recipientId}`,
  channels: ["inbox", "push"],
  fields: { actor_id: actorId, actor_name: "Asha", issue_title: "Review design" },
});

// Signed-in application user; preserve the revision when saving.
const catalog = await client.push.catalog();
const preferences = await client.push.preferences.get();
await client.push.preferences.update({ ...preferences, preview: "hidden" });
```

`channels` defaults to both; choose only `inbox` or `push` when appropriate.
Inbox sends need all application-specific required fields. Optional literal
`content` overrides the declared type's template. Identical idempotent retries
return the original receipt; reusing a key with changed content returns 409.
Preference updates also return 409 on stale revisions. Neither recipient mutes
nor hidden previews change saved inbox content.

Use `readNotificationPresentation(row.presentation)` to read either stored JSON
or JSON text, and retain an application fallback for historical rows. The server
uses the same saved snapshot for push. Studio can edit and preview templates and
inspect per-device delivery diagnostics.

See the [notification guide](https://tryloomup.com/docs/push) for schema examples,
permissions, payload limits, fallback behavior, and the complete REST contract.
## Workspace storage quotas

For a bucket governed by `$quotas`, trusted backend clients can read workspace
usage and manage retained objects. Authenticate the workspace owner in your
application before calling these methods; never expose a service key to clients.

```ts
const files = backend.storage.from("attachments");
const usage = await files.workspaceUsage(workspaceId);
const page = await files.workspaceObjects(workspaceId, 0);
// Only after the owner confirms permanent deletion of an eligible object:
await files.cleanupWorkspaceObject(workspaceId, objectId);
```

Usage includes physical retained bytes and resumable reservations. A null
`project_limit` means unlimited. `cleanup_eligible` is checked again atomically
by the backend, and deletion failures remain charged until a retry succeeds.
Direct uploads and record mutations enforce the same quota policy. Handle
`project_limit_exceeded` and `storage_quota_exceeded` by offering an upgrade or
cleanup, without retrying the same quota-increasing request automatically.
See https://tryloomup.com/docs/storage for the schema and HTTP contract.

## CDN storage downloads

`client.storage.from(bucket).createSignedUrl(path, expiresIn)` automatically
requests CDN delivery when the server supports it. Its public return type stays
`{url, expires_at}`; the client accepts both absolute HTTPS CDN URLs and relative
server URLs. Older servers remain compatible.

`download()`, `downloadResponse()`, and existing public URLs follow the server's
temporary redirect when hosted CDN delivery is enabled. New CDN links are
revocable: each request rechecks issuer access and object existence. Keep session
and service credentials on the API origin; the signed URL itself grants download
access. Upload and metadata APIs are unchanged.

### Backend-owned applications

Choose `profile: "server-mediated"` when application servers authorize all data
access with scoped project backend keys. User sessions are denied table and
bucket access by default, including newly added resources. Existing profiles
are unchanged. An optional realtime mapping grants only reads and subscriptions:

```ts
export default {
  profile: "server-mediated",
  realtime: {
    membership: { table: "workspace_members", workspaceField: "workspace_id", userField: "user_id" },
    identity: { table: "users", authUserIdField: "auth_user_id" },
    tables: [{ table: "dashboard_invalidations", workspaceField: "workspace_id" }],
  },
} satisfies LoomupAccessConfig;
```

The membership user field must reference the application identity table. Its
`authUserIdField` maps the hosted authentication subject to the application user
ID; use a unique index on that field. Only rows in a current membership's
workspace can be read/subscribed. Client writes and notifications remain denied.
Identity and membership tables cannot be exposed as realtime exceptions.
Invalid/missing fields or duplicate exceptions stop compilation. Declare the
exception tables in `$realtime.tables` as well to enable realtime delivery.

Review `loomup migrate --plan` before applying the policies. Service-key CRUD,
server operations and signed artifact delivery continue to use backend access;
never expose those keys to browsers.

## Email ownership without an account

Trusted servers with a `project:backend` key can verify an address before
creating an identity. This never issues session tokens:

```ts
await client.emailVerifications.create({
  email: "person@example.com", purpose: "waitlist", reference: "entry-id",
  redirectTo: "https://app.example.com/waitlist/verify",
}, { idempotencyKey: "verification-request-id" });
const proof = await client.emailVerifications.confirm(token);
await client.users.invite({ email: proof.email, redirectTo: "https://app.example.com/workspaces/new" },
  { idempotencyKey: "approval-id" });
```

The verification link carries its token in the URL fragment. Confirm it only
following an explicit user action. Links expire after 24 hours; repeating a
confirmation returns the same proof until expiry. SDK timestamps are Unix
seconds. Fresh sends are limited to one per minute and five per hour per email
and message kind; replaying the same idempotency key does not enqueue mail.
A reused key with different input returns `idempotency_conflict` (409).
Configure `$email.templates.email_challenge` for the verification message.

### Row usage metadata

Servers with `usage.row_metering_enabled` include versioned logical row usage in
CRUD response metadata. `from(...).select()` and `resource(...).find()` expose it
through the existing `meta` object; `resource(...).list()` still returns rows only.
Single-record methods keep returning the row by default; use `withMeta` for the
complete envelope:

```ts
const { data, meta } = await client.from("todos").get("todo-id", { withMeta: true });
const created = await client.resource("todos").create({ title: "Ship" }, { withMeta: true });
console.log(meta?.rows_read, created.meta?.rows_written);
```

`get`, `insert`/`create`, `update`, `delete`, and `remove` support this option.
Metadata is optional for compatibility with older servers and disabled metering.
`rows_read` counts logical source-row examinations, including count and policy
queries. `rows_written` counts committed customer-row changes; `rows_returned`
counts response records. Unknown counts are `null`. `metering.status` distinguishes
durable `recorded` evidence from `unrecorded` measurements during an outage.
This feature does not itself change prices or enforce quotas.

## Atomic inbox actions

Use the authenticated user's `client.inbox` API to mark read or soft-delete many
notifications in one server transaction. `scope` contains optional relation filters;
the server always enforces recipient ownership and current access rules.

```ts
const scope = { workspace_id: workspaceId };
const selection = await client.inbox.select(scope, userId);
const request = {
  action: "mark-read" as const,
  scope,
  expectedRecipientId: userId,
  target: { kind: "selection" as const, selectionId: selection.selectionId, excludedIds: [] },
  idempotencyKey: crypto.randomUUID(),
};
const result = await client.inbox.act(request);
// Retry the identical request/key after an ambiguous transport failure.
```

Actions: `mark-read`, `delete`, `delete-read`. Targets: `matching`, explicit `ids`,
or a server `selection` with optional exclusions/additions. Selection snapshots
include unloaded pages and exclude later arrivals; query `client.inbox.members`
for loaded-row checkboxes. Snapshots expire after 30 minutes; receipts last 24
hours. Limits are 50,000 snapshot members and 1,000 IDs/exclusions/additions.
The result reports `changed`, `skipped`, `cutoff`, and `changedAt`.
See the [inbox contract](https://tryloomup.com/docs/push) for error semantics.


## Query retained history

`resource(...).queryHistory()` and `from(...).queryHistory()` find retained
historical rows by field values, including removed rows whose IDs are unknown.

```ts
const options = { anyOf: [{ field: "issue_id", equals: issueId }], limit: 50 };
const page = await client.resource("issue_label_assignments").queryHistory(options);
if (page.meta.next_before_sequence !== null) {
  const next = await client.resource("issue_label_assignments").queryHistory({
    ...options, throughSequence: page.meta.through_sequence,
    beforeSequence: page.meta.next_before_sequence,
  });
}
```

Use one to eight scalar equality predicates on existing fields. Each historical
state is authorized under current policy before matching. A redacted UPDATE
remains UPDATE. Calls scan at most 2000 global journal events; an empty data page
can continue, so stop only at null `next_before_sequence`. Keep predicates and
the inclusive `through_sequence` fixed across pages. Metadata also reports the
earliest retained sequence. This read neither advances consumers nor sends
notifications. See [resource contracts](https://tryloomup.com/docs/resources).
