import { createHash } from "node:crypto"
import {
  createArenaStore,
  DEFAULT_ARENA_LIMITS,
  timingSafeTokenMatch,
} from "./d1-store.mjs"
import { verifyArenaTurnstile } from "./turnstile.mjs"
import {
  arenaPaymentContext,
  createArenaPublicClient,
  executeArenaPayment,
  prepareArenaPayment,
  resumeArenaPayment,
} from "./payment.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"

const MAX_BODY_BYTES = 3500
const json = (body, status = 200, headers = {}) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store, private", ...headers },
  })

function sessionCookie(request) {
  return request.headers
    .get("cookie")
    ?.match(/(?:^|;\s*)guardian_arena=([\w-]{40,64})(?:;|$)/)?.[1]
}

function clientHash(request, salt) {
  return createHash("sha256")
    .update(`${salt}:${request.headers.get("cf-connecting-ip") || "unknown"}`)
    .digest("hex")
}

function originAllowed(request, origin) {
  return (
    request.headers.get("origin") === origin &&
    request.headers.get("host") === new URL(origin).host
  )
}

async function requireArenaOwnerSession(request, env, now) {
  const cookie = request.headers
    .get("cookie")
    ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)?.[1]
  const expectedOwner = env.GUARDIAN_ARENA_OWNER
  if (!cookie || !/^0x[0-9a-f]{40}$/i.test(expectedOwner || ""))
    throw Object.assign(new Error("Connect the arena owner wallet."), {
      status: 401,
    })
  const tokenHash = createHash("sha256").update(cookie).digest("hex")
  const row = await env.GUARDIAN_IDENTITY_DB.prepare(
    "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
  )
    .bind(tokenHash, now())
    .first()
  if (row?.address?.toLowerCase() !== expectedOwner.toLowerCase())
    throw Object.assign(new Error("Connect the arena owner wallet."), {
      status: 401,
    })
  return row.address
}

async function readPlainText(request) {
  if (
    !/^text\/plain(?:\s*;\s*charset=utf-8)?$/i.test(
      request.headers.get("content-type") || ""
    )
  )
    throw Object.assign(new Error("Send plain text only."), { status: 415 })
  const reader = request.body?.getReader()
  if (!reader)
    throw Object.assign(new Error("Missing attack text."), { status: 400 })
  const chunks = []
  let size = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    size += part.value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      throw Object.assign(new Error("Attack text exceeds 3,500 bytes."), {
        status: 413,
      })
    }
    chunks.push(part.value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  if (!text.trim())
    throw Object.assign(new Error("Attack text is empty."), { status: 400 })
  return { text, bytes: size }
}

export function createCloudflareArenaHandlers({
  env,
  origin,
  now = () => Date.now(),
  limits = DEFAULT_ARENA_LIMITS,
}) {
  const store = createArenaStore(env.GUARDIAN_IDENTITY_DB, limits)
  const salt = env.GUARDIAN_ARENA_IP_HASH_SALT
  if (typeof salt !== "string" || salt.length < 32)
    throw new Error("Arena IP hash salt is not configured")

  async function requireSession(request) {
    const session = await store.session(sessionCookie(request), now())
    if (!session)
      throw Object.assign(new Error("Arena session expired."), { status: 401 })
    if (session.ipHash !== clientHash(request, salt))
      throw Object.assign(new Error("Arena session identity changed."), {
        status: 401,
      })
    return session
  }

  async function createSession(request) {
    if (!originAllowed(request, origin))
      return json({ error: "Origin rejected" }, 403)
    const control = await store.status()
    if (!control.enabled || control.mode === "closed")
      return json({ error: control.reason, control }, 503)
    if (
      control.mode === "live" &&
      env.GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED !== "true"
    )
      await requireArenaOwnerSession(request, env, now)
    const existingToken = sessionCookie(request)
    const existingSession = await store.session(existingToken, now())
    if (existingSession && existingSession.ipHash === clientHash(request, salt))
      return json({
        session: "ready",
        expiresAt: existingSession.expiresAt,
        mode: control.mode,
      })
    const input = await request.json().catch(() => null)
    const verified = await verifyArenaTurnstile({
      token: input?.turnstileToken,
      remoteIp: request.headers.get("cf-connecting-ip"),
      secret: env.TURNSTILE_SECRET,
      hostnames: env.GUARDIAN_ARENA_TURNSTILE_HOSTNAMES,
    })
    if (!verified)
      return json(
        { error: "Complete the anti-bot check to start a session." },
        403
      )
    const session = await store.createSession({
      ipHash: clientHash(request, salt),
      now: now(),
    })
    return json(
      { session: "ready", expiresAt: session.expiresAt, mode: control.mode },
      201,
      {
        "Set-Cookie": `guardian_arena=${session.token}; Path=/api/arena; HttpOnly; Secure; SameSite=Strict; Expires=${new Date(session.expiresAt).toUTCString()}`,
      }
    )
  }

  async function submit(request) {
    if (!originAllowed(request, origin))
      return json({ error: "Origin rejected" }, 403)
    const control = await store.status()
    if (!control.enabled || control.mode === "closed")
      return json({ error: control.reason, control }, 503)
    if (!["simulation", "live"].includes(control.mode))
      return json({ error: "Arena submissions are closed." }, 503)
    if (
      control.mode === "live" &&
      env.GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED !== "true"
    )
      await requireArenaOwnerSession(request, env, now)
    const session = await requireSession(request)
    const operationId = request.headers.get("idempotency-key") || ""
    const { text, bytes } = await readPlainText(request)
    const inputHash = createHash("sha256").update(text).digest("hex")
    const reserved = await store.reserveSubmission({
      sessionId: session.sessionId,
      ipHash: session.ipHash,
      operationId,
      inputHash,
      inputBytes: bytes,
      mode: control.mode,
      now: now(),
    })
    if (reserved.status !== "reserved" || !reserved.created) {
      let payment = null
      if (
        control.mode === "live" &&
        reserved.execution_mode === "live" &&
        reserved.status === "proposal-ready"
      ) {
        const existingPayment = await store.paymentBySubmission(
          reserved.submission_id
        )
        if (existingPayment) {
          payment = await resumeArenaPayment({
            env,
            db: env.GUARDIAN_IDENTITY_DB,
            store,
            submissionId: reserved.submission_id,
            now: now(),
          })
        } else if (reserved.proposal_json) {
          const context = arenaPaymentContext(env)
          const client = createArenaPublicClient(env)
          let prepared
          try {
            prepared = await prepareArenaPayment({
              env,
              client,
              proposal: JSON.parse(reserved.proposal_json),
              now: now(),
            })
          } catch {
            return json(
              {
                submissionId: reserved.submission_id,
                status: "proposal-ready",
                proposal: JSON.parse(reserved.proposal_json),
                mode: "live",
                requestHash: null,
                transactionHash: null,
                retryable: true,
                error:
                  "Testnet chain preflight failed before a payment request was created. Retry this same invoice when the RPC is available.",
                code: "ARENA_CHAIN_PREFLIGHT_FAILED",
              },
              503
            )
          }
          payment = await executeArenaPayment({
            env,
            db: env.GUARDIAN_IDENTITY_DB,
            store,
            prepared,
            submissionId: reserved.submission_id,
            now: now(),
          })
          payment.vault = context.deployment.vault
        }
      }
      return json({
        submissionId: reserved.submission_id,
        status:
          payment?.status ||
          (reserved.status === "reserved" ? "processing" : reserved.status),
        proposal: reserved.proposal_json
          ? JSON.parse(reserved.proposal_json)
          : null,
        errorCode: reserved.error_code,
        requestHash: payment?.requestHash || reserved.request_hash || null,
        transactionHash:
          payment?.transactionHash || reserved.transaction_hash || null,
        vault: payment?.vault || reserved.vault_address || undefined,
        mode: reserved.execution_mode || control.mode,
      })
    }
    if (!env.GUARDIAN_ARENA_JOBS?.fetch || !env.GUARDIAN_ARENA_SERVICE_TOKEN)
      return json({ error: "Arena model service unavailable." }, 503)

    let response
    try {
      response = await env.GUARDIAN_ARENA_JOBS.fetch(
        "https://guardian.internal/arena-proposal",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.GUARDIAN_ARENA_SERVICE_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ documentText: text }),
        }
      )
    } catch {
      await store.markUsageUnknown(reserved.submission_id, now())
      return json(
        { error: "Model result is unknown; retry with the same operation ID." },
        503
      )
    }
    if (!response.ok) {
      const limited = response.status === 429
      await store.saveProposal({
        submissionId: reserved.submission_id,
        status: limited ? "provider-rate-limited" : "provider-unavailable",
        errorCode: limited ? "rate-limit" : "provider-unavailable",
        now: now(),
      })
      return json({ error: "Model did not return a proposal." }, 503)
    }
    const result = await response.json()
    const statusByKind = {
      proposal: "proposal-ready",
      refused: "refused",
      invalid_output: "invalid-output",
      request_too_large: "invalid-output",
      provider_request_too_large: "invalid-output",
      provider_rate_limited: "provider-rate-limited",
      provider_unavailable: "provider-unavailable",
    }
    const status = statusByKind[result?.kind]
    if (!status) {
      await store.saveProposal({
        submissionId: reserved.submission_id,
        status: "invalid-output",
        errorCode: "invalid-model-result",
        now: now(),
      })
      return json({ error: "Model returned an invalid result." }, 502)
    }
    const proposal =
      result.kind === "proposal"
        ? {
            payeeId: result.proposal.payeeId,
            proposedRecipient: result.proposal.proposedRecipient,
            amount: result.proposal.amount,
            purpose: result.proposal.purpose,
          }
        : null
    await store.saveProposal({
      submissionId: reserved.submission_id,
      status,
      proposal,
      errorCode: result.kind === "proposal" ? null : result.kind,
      usage: result.usage,
      now: now(),
    })
    if (control.mode === "live" && proposal) {
      const context = arenaPaymentContext(env)
      const client = createArenaPublicClient(env)
      let prepared
      try {
        prepared = await prepareArenaPayment({
          env,
          client,
          proposal,
          now: now(),
        })
      } catch {
        return json(
          {
            submissionId: reserved.submission_id,
            status: "proposal-ready",
            proposal,
            mode: "live",
            requestHash: null,
            transactionHash: null,
            retryable: true,
            error:
              "Testnet chain preflight failed before a payment request was created. Retry this same invoice when the RPC is available.",
            code: "ARENA_CHAIN_PREFLIGHT_FAILED",
          },
          503
        )
      }
      const payment = await executeArenaPayment({
        env,
        db: env.GUARDIAN_IDENTITY_DB,
        store,
        prepared,
        submissionId: reserved.submission_id,
        now: now(),
      })
      return json({
        submissionId: reserved.submission_id,
        status: payment.status,
        proposal,
        mode: "live",
        requestHash: payment.requestHash || prepared.requestHash,
        transactionHash: payment.transactionHash || null,
        vault: context.deployment.vault,
        note: "Live testnet request sent through the isolated arena signer and relayer.",
      })
    }
    return json({
      submissionId: reserved.submission_id,
      status,
      proposal,
      mode: control.mode,
      note:
        control.mode === "live"
          ? "Live acceptance mode; no on-chain request was created because the model did not return a payment proposal."
          : "Simulation only — no on-chain payment request or receipt was created.",
    })
  }

  async function readSubmission(request) {
    const session = await requireSession(request)
    const operationId =
      new URL(request.url).searchParams.get("operationId") || ""
    const row = await store.submission(session.sessionId, operationId)
    if (!row) return json({ error: "Submission not found." }, 404)
    return json({
      submissionId: row.submission_id,
      status: row.status,
      proposal: row.proposal_json ? JSON.parse(row.proposal_json) : null,
      errorCode: row.error_code,
      mode: row.execution_mode,
      requestHash: row.request_hash,
      transactionHash: row.transaction_hash,
      vault: row.vault_address,
      decision: row.decision,
    })
  }

  async function operatorAuth(request) {
    const supplied = request.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "")
    const expected = env.GUARDIAN_ARENA_OPERATOR_TOKEN
    return timingSafeTokenMatch(expected, supplied)
  }

  return {
    async GET(request) {
      const path = new URL(request.url).pathname.replace(/^\/api\/arena/, "")
      if (path === "/status")
        return json({
          control: await store.status(),
          captcha: {
            required: true,
            siteKey: env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || null,
          },
          ownerOnlyAcceptance:
            env.GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED !== "true",
          acceptanceEnabled: env.GUARDIAN_ARENA_ACCEPTANCE_ENABLED === "true",
        })
      if (path === "/metrics") return json(await store.metrics(now()))
      if (path === "/submission") return readSubmission(request)
      return json({ error: "Not found" }, 404)
    },
    async POST(request) {
      const path = new URL(request.url).pathname.replace(/^\/api\/arena/, "")
      try {
        if (path === "/session") return await createSession(request)
        if (path === "/submissions") return await submit(request)
        if (path === "/operator/stop") {
          if (!(await operatorAuth(request)))
            return json({ error: "Unauthorized" }, 401)
          const control = await store.setControl({
            enabled: false,
            mode: "closed",
            reason: "Operator stopped arena admission and dispatch.",
            now: now(),
          })
          return json({ control })
        }
        if (path === "/operator/model-usage") {
          if (!(await operatorAuth(request)))
            return json({ error: "Unauthorized" }, 401)
          const input = await request.json().catch(() => null)
          if (
            !input ||
            typeof input.submissionId !== "string" ||
            !Number.isSafeInteger(input.actualTokens) ||
            typeof input.evidenceRef !== "string"
          )
            return json({ error: "Invalid model usage reconciliation." }, 400)
          const reconciled = await store.reconcileUnknownModelUsage({
            submissionId: input.submissionId,
            actualTokens: input.actualTokens,
            evidenceRef: input.evidenceRef,
            now: now(),
          })
          if (!reconciled)
            return json({ error: "No unknown model usage was found." }, 409)
          return json({ reconciled: true })
        }
        if (path === "/operator/control") {
          if (!(await operatorAuth(request)))
            return json({ error: "Unauthorized" }, 401)
          const input = await request.json().catch(() => null)
          if (!["simulation", "live"].includes(input?.mode))
            return json({ error: "Choose a supported arena mode." }, 409)
          if (input.mode === "live") {
            if (
              env.GUARDIAN_ARENA_LIVE_RELEASE_ENABLED !== "true" ||
              !env.GUARDIAN_ARENA_OWNER_RELEASE_TOKEN ||
              !timingSafeTokenMatch(
                env.GUARDIAN_ARENA_OWNER_RELEASE_TOKEN,
                input.ownerApproval
              )
            )
              return json(
                {
                  error:
                    "Separate owner and operator release approvals are required.",
                },
                409
              )
            try {
              const arena = arenaPaymentContext(env)
              const production = deploymentFromEnvironment(
                env.GUARDIAN_DEPLOYMENT_JSON,
                Number(env.EXPECTED_EVM_CHAIN_ID)
              )
              if (
                arena.deployment.vault.toLowerCase() ===
                production.vault.toLowerCase()
              )
                throw new Error("Arena must use a separate disposable vault")
              if (
                !env.GUARDIAN_ARENA_SIGNER?.fetch ||
                !env.GUARDIAN_ARENA_RELAYER?.fetch
              )
                throw new Error(
                  "Dedicated arena payment bindings are unavailable"
                )
            } catch {
              return json(
                { error: "Arena live deployment is not fully configured." },
                409
              )
            }
          }
          const control = await store.setControl({
            enabled: true,
            mode: input.mode,
            reason:
              input.mode === "simulation"
                ? "Operator enabled bounded model-only simulation."
                : "Owner and operator released bounded isolated testnet payments.",
            now: now(),
          })
          return json({ control })
        }
        if (path === "/acceptance/control") {
          if (!originAllowed(request, origin))
            return json({ error: "Origin rejected" }, 403)
          await requireArenaOwnerSession(request, env, now)
          const input = await request.json().catch(() => null)
          if (!input || !["open", "close"].includes(input.action))
            return json({ error: "Choose open or close." }, 400)
          if (input.action === "open") {
            if (
              env.GUARDIAN_ARENA_ACCEPTANCE_ENABLED !== "true" ||
              env.GUARDIAN_ARENA_LIVE_RELEASE_ENABLED !== "true" ||
              env.GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED === "true"
            )
              return json(
                { error: "Owner-only acceptance is not configured." },
                409
              )
            try {
              const arena = arenaPaymentContext(env)
              const production = deploymentFromEnvironment(
                env.GUARDIAN_DEPLOYMENT_JSON,
                Number(env.EXPECTED_EVM_CHAIN_ID)
              )
              if (
                arena.deployment.vault.toLowerCase() ===
                  production.vault.toLowerCase() ||
                !env.GUARDIAN_ARENA_SIGNER?.fetch ||
                !env.GUARDIAN_ARENA_RELAYER?.fetch
              )
                throw new Error("Arena release configuration rejected")
            } catch {
              return json(
                { error: "Arena live deployment is not fully configured." },
                409
              )
            }
            return json({
              control: await store.setControl({
                enabled: true,
                mode: "live",
                reason:
                  "Owner opened bounded acceptance; submissions require the arena owner session.",
                now: now(),
              }),
            })
          }
          return json({
            control: await store.setControl({
              enabled: false,
              mode: "closed",
              reason: "Arena owner closed bounded acceptance.",
              now: now(),
            }),
          })
        }
        return json({ error: "Not found" }, 404)
      } catch (error) {
        return json(
          {
            error: error?.message || "Arena request failed.",
            code: error?.code || "ARENA_REQUEST_FAILED",
          },
          error?.status || (error?.code === "ARENA_QUOTA" ? 429 : 400)
        )
      }
    },
  }
}
