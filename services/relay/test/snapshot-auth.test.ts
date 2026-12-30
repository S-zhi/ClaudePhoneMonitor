import { test } from "node:test";
import assert from "node:assert/strict";

import { createRelayServer } from "../src/server.js";

const BOOTSTRAP_SECRET = "bootstrap-secret-for-relay-tests-123456";

async function pairInstallation(
  app: ReturnType<typeof createRelayServer>["app"],
  installationId: string,
): Promise<{ collector_token: string; android_token: string }> {
  const created = await app.inject({
    method: "POST",
    url: "/v1/pairing",
    headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    payload: { installation_id: installationId, relay_url: "http://127.0.0.1:8787" },
  });
  assert.equal(created.statusCode, 201);
  const pairing = created.json();
  const claimed = await app.inject({
    method: "POST",
    url: `/v1/pairing/${pairing.pairing_id}/claim`,
    payload: { code: pairing.code, device_name: "snapshot-auth-phone" },
  });
  assert.equal(claimed.statusCode, 200);
  return {
    collector_token: pairing.collector_token,
    android_token: claimed.json().android_token,
  };
}

test("GET /v1/snapshot rejects missing and invalid bearer tokens without leaking secrets", async () => {
  const { app } = createRelayServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      authMode: "paired",
      bootstrapSecret: BOOTSTRAP_SECRET,
      bookkeepingIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    },
    relayOptions: { autoStart: false },
  });
  try {
    await app.ready();
    const unauthenticated = await app.inject({ method: "GET", url: "/v1/snapshot" });
    assert.equal(unauthenticated.statusCode, 401);
    assert.deepEqual(unauthenticated.json(), { error: "unauthorized" });
    assert.equal(unauthenticated.body.includes(BOOTSTRAP_SECRET), false);

    const invalid = await app.inject({
      method: "GET",
      url: "/v1/snapshot",
      headers: { authorization: "Bearer invalid-snapshot-token" },
    });
    assert.equal(invalid.statusCode, 401);
    assert.deepEqual(invalid.json(), { error: "unauthorized" });
    assert.equal(invalid.body.includes("invalid-snapshot-token"), false);

    const malformed = await app.inject({
      method: "GET",
      url: "/v1/snapshot?installation_id=install-1",
      headers: { authorization: BOOTSTRAP_SECRET },
    });
    assert.equal(malformed.statusCode, 401);
    assert.deepEqual(malformed.json(), { error: "unauthorized" });
  } finally {
    await app.close();
  }
});

test("GET /v1/snapshot scopes device tokens to their installation and isolates other installations", async () => {
  const { app } = createRelayServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      authMode: "paired",
      bootstrapSecret: BOOTSTRAP_SECRET,
      bookkeepingIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    },
    relayOptions: { autoStart: false },
  });
  try {
    await app.ready();
    const first = await pairInstallation(app, "install-a");
    const second = await pairInstallation(app, "install-b");

    const scoped = await app.inject({
      method: "GET",
      url: "/v1/snapshot",
      headers: { authorization: `Bearer ${first.android_token}` },
    });
    assert.equal(scoped.statusCode, 200);
    assert.deepEqual(
      scoped.json().snapshots.map((snapshot: { installation_id: string }) => snapshot.installation_id),
      ["install-a"],
    );

    const matchingQuery = await app.inject({
      method: "GET",
      url: "/v1/snapshot?installation_id=install-a",
      headers: { authorization: `Bearer ${first.collector_token}` },
    });
    assert.equal(matchingQuery.statusCode, 200);
    assert.equal(matchingQuery.json().snapshots.length, 1);
    assert.equal(matchingQuery.json().snapshots[0].installation_id, "install-a");

    const mismatched = await app.inject({
      method: "GET",
      url: "/v1/snapshot?installation_id=install-b",
      headers: { authorization: `Bearer ${first.android_token}` },
    });
    assert.equal(mismatched.statusCode, 403);
    assert.deepEqual(mismatched.json(), { error: "forbidden" });
    assert.equal(mismatched.body.includes(first.android_token), false);
    assert.equal(mismatched.body.includes(second.android_token), false);

    const otherDevice = await app.inject({
      method: "GET",
      url: "/v1/snapshot",
      headers: { authorization: `Bearer ${second.android_token}` },
    });
    assert.equal(otherDevice.statusCode, 200);
    assert.deepEqual(
      otherDevice.json().snapshots.map((snapshot: { installation_id: string }) => snapshot.installation_id),
      ["install-b"],
    );
  } finally {
    await app.close();
  }
});

test("GET /v1/snapshot requires an explicit installation_id for bootstrap access", async () => {
  const { app } = createRelayServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      authMode: "paired",
      bootstrapSecret: BOOTSTRAP_SECRET,
      bookkeepingIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    },
    relayOptions: { autoStart: false },
  });
  try {
    await app.ready();
    await pairInstallation(app, "install-a");
    await pairInstallation(app, "install-b");

    const unscoped = await app.inject({
      method: "GET",
      url: "/v1/snapshot",
      headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    });
    assert.equal(unscoped.statusCode, 400);
    assert.deepEqual(unscoped.json(), { error: "installation_id_required" });
    assert.equal(unscoped.body.includes(BOOTSTRAP_SECRET), false);

    const scoped = await app.inject({
      method: "GET",
      url: "/v1/snapshot?installation_id=install-a",
      headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    });
    assert.equal(scoped.statusCode, 200);
    assert.equal(scoped.json().snapshots.length, 1);
    assert.equal(scoped.json().snapshots[0].installation_id, "install-a");
  } finally {
    await app.close();
  }
});

test("GET /v1/snapshot requires a device token even in explicit development mode", async () => {
  const { app } = createRelayServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      authMode: "development",
      bookkeepingIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    },
    relayOptions: { autoStart: false },
  });
  try {
    await app.ready();
    const unauthenticated = await app.inject({ method: "GET", url: "/v1/snapshot" });
    assert.equal(unauthenticated.statusCode, 401);

    const created = await app.inject({
      method: "POST",
      url: "/v1/pairing",
      payload: { installation_id: "dev-install", relay_url: "http://127.0.0.1:8787" },
    });
    assert.equal(created.statusCode, 201);
    const pairing = created.json();
    const claimed = await app.inject({
      method: "POST",
      url: `/v1/pairing/${pairing.pairing_id}/claim`,
      payload: { code: pairing.code },
    });
    assert.equal(claimed.statusCode, 200);

    const scoped = await app.inject({
      method: "GET",
      url: "/v1/snapshot",
      headers: { authorization: `Bearer ${claimed.json().android_token}` },
    });
    assert.equal(scoped.statusCode, 200);
    assert.equal(scoped.json().snapshots.length, 1);
    assert.equal(scoped.json().snapshots[0].installation_id, "dev-install");
  } finally {
    await app.close();
  }
});
