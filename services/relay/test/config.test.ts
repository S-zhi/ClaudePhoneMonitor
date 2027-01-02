import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig, RELAY_CONFIG_FAIL_CLOSED_ERROR } from "../src/config.js";

test("loadConfig fails closed when bootstrap secret and development opt-in are both missing", () => {
  assert.throws(() => loadConfig({}), { message: RELAY_CONFIG_FAIL_CLOSED_ERROR });
  assert.throws(
    () => loadConfig({ RELAY_AUTH_MODE: "paired" }),
    { message: RELAY_CONFIG_FAIL_CLOSED_ERROR },
  );
  assert.throws(
    () => loadConfig({}, { authMode: "paired" }),
    { message: RELAY_CONFIG_FAIL_CLOSED_ERROR },
  );
  assert.throws(
    () => loadConfig({ RELAY_HOST: "127.0.0.1" }, { port: 8787 }),
    { message: RELAY_CONFIG_FAIL_CLOSED_ERROR },
  );
});

test("loadConfig allows development mode only with an explicit opt-in", () => {
  assert.equal(loadConfig({ RELAY_AUTH_MODE: "development" }).authMode, "development");
  assert.equal(loadConfig({}, { authMode: "development" }).authMode, "development");
  assert.equal(
    loadConfig({ RELAY_AUTH_MODE: "development" }, { host: "127.0.0.1" }).authMode,
    "development",
  );
});

test("loadConfig stays paired when a bootstrap secret is configured", () => {
  const fromEnv = loadConfig({ RELAY_BOOTSTRAP_SECRET: "bootstrap-secret-for-relay-tests-123456" });
  assert.equal(fromEnv.authMode, "paired");
  assert.equal(fromEnv.bootstrapSecret, "bootstrap-secret-for-relay-tests-123456");

  const overrideCannotDowngrade = loadConfig(
    { RELAY_BOOTSTRAP_SECRET: "bootstrap-secret-for-relay-tests-123456", RELAY_AUTH_MODE: "development" },
    { authMode: "development" },
  );
  assert.equal(overrideCannotDowngrade.authMode, "paired");
  assert.equal(overrideCannotDowngrade.bootstrapSecret, "bootstrap-secret-for-relay-tests-123456");

  const fromOverride = loadConfig({}, { bootstrapSecret: "bootstrap-secret-for-relay-tests-123456" });
  assert.equal(fromOverride.authMode, "paired");
});
