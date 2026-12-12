const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify"

export async function verifyArenaTurnstile({
  token,
  remoteIp,
  secret,
  hostnames,
  fetchImpl = fetch,
  signal = AbortSignal.timeout(10_000),
}) {
  const allowedHostnames = new Set(
    (hostnames || "")
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean)
  )
  if (
    typeof secret !== "string" ||
    secret.length < 1 ||
    typeof token !== "string" ||
    token.length < 1 ||
    token.length > 2048 ||
    allowedHostnames.size === 0
  )
    return false

  try {
    const response = await fetchImpl(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip: remoteIp || "",
      }),
      signal,
    })
    if (!response.ok) return false
    const result = await response.json()
    return (
      result?.success === true &&
      result.action === "arena_session" &&
      typeof result.hostname === "string" &&
      allowedHostnames.has(result.hostname.toLowerCase())
    )
  } catch {
    return false
  }
}
