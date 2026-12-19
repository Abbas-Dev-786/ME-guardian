import { defineConfig, globalIgnores } from "eslint/config"
import nextVitals from "eslint-config-next/core-web-vitals"
import nextTypescript from "eslint-config-next/typescript"

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  { settings: { next: { rootDir: "web/" } } },
  globalIgnores([
    // Written by a separate agent session as Phase 5 exit-test evidence; kept as written.
    "evidence/phase5/independent-agent/**",
    "web/.next/**",
    "web/.open-next/**",
    "web/.wrangler/**",
    "web/cloudflare/.wrangler/**",
    "web/cloudflare/.open-next/**",
    "web/next-env.d.ts",
    // Third-party OCR worker and WebAssembly core, copied from npm unmodified.
    "web/public/ocr/**",
    "contracts/lib/**",
    "contracts/out/**",
    "contracts/cache/**",
    ".guardian/**",
    "node_modules/**",
    "web/node_modules/**",
  ]),
])
