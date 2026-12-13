import assert from "node:assert/strict";
import test from "node:test";
import { explainFetchError, normalizeGatewayUrl } from "./reach";

test("a gateway URL gets a scheme and loses a trailing slash", () => {
  assert.equal(normalizeGatewayUrl("  192.168.1.147:8787/  "), "http://192.168.1.147:8787");
  assert.equal(normalizeGatewayUrl("http://192.168.1.147:8787/"), "http://192.168.1.147:8787");
  assert.equal(normalizeGatewayUrl("https://pc.local/path/"), "https://pc.local/path");
  assert.equal(normalizeGatewayUrl("   "), "http://192.168.1.147:8787");
});

test("a cleartext block is named instead of a blank network failure", () => {
  const error = new Error("CLEARTEXT communication to 192.168.1.147 not permitted by network security policy");
  assert.match(explainFetchError(error), /cleartext/);
  assert.match(explainFetchError(new Error("failed to connect")), /Network error/);
});
