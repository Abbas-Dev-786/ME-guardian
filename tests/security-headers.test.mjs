import assert from "node:assert/strict";
import test from "node:test";
import { securityHeaders } from "../web/next.config.ts";

test("every page forbids framing and sniffing without restricting scripts", () => {
  const headers = Object.fromEntries(
    securityHeaders.map(({ key, value }) => [key, value]),
  );
  assert.equal(headers["Content-Security-Policy"], "frame-ancestors 'none'");
  assert.equal(headers["X-Frame-Options"], "DENY");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.match(headers["Strict-Transport-Security"], /max-age=\d{7,}/);
  assert.ok(headers["Referrer-Policy"]);
  // A script-src or connect-src rule would break wallets and chain reads.
  assert.doesNotMatch(
    headers["Content-Security-Policy"],
    /script-src|connect-src/,
  );
  assert.equal(
    new Set(securityHeaders.map(({ key }) => key)).size,
    securityHeaders.length,
  );
});
