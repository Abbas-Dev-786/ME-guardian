// Test double for @opennextjs/cloudflare. Tests set globalThis.__cloudflareEnv.
export async function getCloudflareContext() {
  return { env: globalThis.__cloudflareEnv };
}
