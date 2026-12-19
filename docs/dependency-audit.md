# Dependency audit

`npm audit --omit=dev` reports 20 advisories (5 low, 4 moderate, 11 high), checked on 2026-12-17 and again on 2026-12-19 with the same counts. None is critical, and `npm audit --omit=dev --audit-level=critical` exits 0. This note records where they come from, whether Guardian can reach them, and what CI enforces.

## Source of the high advisories

All of them come from `meta-earth-js-sdk`, the official ME Network SDK, which Guardian vendors as `vendor/meta-earth-js-sdk-1.0.0-a56f3e9.tgz`. The SDK pins old transitive versions:

| Package | Versions | Advisory |
| --- | --- | --- |
| `axios` | 0.21.4, 0.27.2 | Cross-site request forgery; SSRF and credential leakage through an absolute URL |
| `protobufjs` | 6.11.6 | Code injection through generated `toObject` code; denial of service from crafted field names |
| `secp256k1` | 3.8.0 | Private key extraction through ECDH |
| `elliptic` | 6.6.1 | Risky cryptographic primitive implementation |
| `@cosmjs/*`, `@confio/ics23`, `cosmjs-types`, `@keplr-wallet/types` | various | Inherit the packages above |

The moderate advisories (`@opennextjs/aws`, `terser`, `@node-minify/terser`) are build-time tools in the Cloudflare adapter. `npm audit` proposes `@opennextjs/cloudflare@0.2.1` as the fix, which is a downgrade from the pinned 1.20.19 and is not a usable fix.

## Why Guardian does not reach them

- The SDK runs server-side only: `web/next.config.ts` lists it in `serverExternalPackages`, and it is loaded by `web/server/identity/sdk.mjs` (inside the identity lookup process and the identity Worker). It is never bundled for the browser, so the browser-side `axios` CSRF case does not apply.
- Guardian calls only read methods: `identity.getMeIdByAddress` and `identity.getMeIdBySubAccount` (`web/server/identity/me-lookup.mjs`). It never uses the SDK's wallet, signing, ECDH or transaction functions, so the `secp256k1` and `elliptic` advisories have no call path.
- The SDK talks to fixed ME node URLs chosen by Guardian (`createMeSdk` sets `restfulUrl` itself). The only caller-supplied value is a wallet address, validated before the lookup. No attacker-controlled absolute URL reaches `axios`.
- `protobufjs` decodes messages from the ME node with the SDK's pre-generated types. Guardian never loads `.proto` files or descriptors from outside input.

## What was tried

Forcing patched `axios` (1.22.0) and `protobufjs` (7.6.6) with npm `overrides` did not take effect on the packages inside the vendored tarball. `npm ls` kept reporting the old versions as invalid, so the change was reverted. A real fix needs a new SDK release or a repacked tarball whose own dependencies are updated and tested against the identity lookups.

## What CI enforces

CI runs `npm audit --omit=dev --audit-level=critical`, so a new critical advisory in any production dependency fails the build. The high advisories above are accepted because of the reachability analysis in this file. See also [`security.md`](security.md). Revisit this note when the SDK is upgraded or when Guardian starts using any SDK write or signing method.
