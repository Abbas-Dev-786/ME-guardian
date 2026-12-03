# ME SDK build

`meta-earth-js-sdk-1.0.0-a56f3e9.tgz` is compiled from the official
[Meta Earth SDK repository](https://github.com/openmetaearth/meta-earth-js-sdk)
at commit `a56f3e936396de8689c2fc8667ad7306765eee9f`. Its SHA-256 is
`8636994559ba4718cf5a232e0889bd8fca3f1f98d36dda2518f1cadf720d5bb5`.
The upstream package declares the MIT license. The tarball is the dependency
referenced by the workspace lockfile.

The build used Node 24, `npm install --ignore-scripts --legacy-peer-deps`,
`npm run build` and `npm pack --ignore-scripts`. The upstream source does not
commit a dependency lockfile, so a fresh build may resolve different versions
and produce different bytes. The checked-in tarball and npm lockfile pin the
artifact used by Guardian. Node code imports the SDK's CommonJS entry through
`web/server/identity/sdk.mjs`.

The SDK's production dependency tree has npm security advisories. On December 2,
2026, `npm audit --omit=dev` reported 16 affected packages, including 11
high-severity findings. These include upstream cryptographic dependencies.
Review those findings before relying on the SDK for key handling. Guardian's
current wrapper uses it for address conversion and identity lookup.
