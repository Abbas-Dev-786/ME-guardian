import { defineConfig, globalIgnores } from "eslint/config"
import nextVitals from "eslint-config-next/core-web-vitals"
import nextTypescript from "eslint-config-next/typescript"

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  { settings: { next: { rootDir: "web/" } } },
  globalIgnores([
    "web/.next/**",
    "web/.open-next/**",
    "web/.wrangler/**",
    "web/cloudflare/.wrangler/**",
    "web/cloudflare/.open-next/**",
    "web/next-env.d.ts",
    "contracts/lib/**",
    "contracts/out/**",
    "contracts/cache/**",
    ".guardian/**",
    "node_modules/**",
    "web/node_modules/**",
  ]),
])
