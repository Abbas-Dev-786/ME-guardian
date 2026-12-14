// Lets plain `node --test` import Next.js server modules: "@/" maps to web/,
// "server-only" becomes an empty module, and the OpenNext context is a stub.
const web = new URL("../../web/", import.meta.url);
const empty = new URL("./empty.mjs", import.meta.url).href;
const opennext = new URL("./opennext-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === "server-only") return { url: empty, shortCircuit: true };
  if (specifier === "@opennextjs/cloudflare")
    return { url: opennext, shortCircuit: true };
  if (specifier.startsWith("@/"))
    return next(new URL(specifier.slice(2), web).href, context);
  return next(specifier, context);
}
