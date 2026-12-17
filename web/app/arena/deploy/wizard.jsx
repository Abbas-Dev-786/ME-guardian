"use client"

import { useEffect, useMemo, useState } from "react"
import {
  createPublicClient,
  createWalletClient,
  custom,
  getAddress,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem"
import artifacts from "@/shared/arena-deployment-artifacts.json"
import {
  arenaDeploymentMessage,
  arenaEnrollmentMessage,
} from "@/shared/arena-deployment.mjs"
import {
  subscribeWalletProviders,
  verifyWalletNetwork,
} from "@/app/owner/wallet-providers.mjs"

const STORAGE = "guardian-arena-deployment-v1"
export function ArenaDeployWizard() {
  const [config, setConfig] = useState(null)
  const [providers, setProviders] = useState([])
  const [providerId, setProviderId] = useState("")
  const [owner, setOwner] = useState("")
  const [deployment, setDeployment] = useState({ transactions: {} })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")

  const selected = providers.find((item) => item.id === providerId)
  const publicClient = useMemo(() => {
    if (!config?.rpcUrl || !selected?.provider) return null
    return createPublicClient({
      chain: {
        id: config.chainId,
        name: "ME Hub Testnet",
        nativeCurrency: { name: "MEC", symbol: "MEC", decimals: 18 },
        rpcUrls: { default: { http: [config.rpcUrl] } },
      },
      transport: custom(selected.provider),
    })
  }, [config, selected])

  useEffect(() => {
    const provider = selected?.provider
    if (!provider?.on) return
    const reset = () => {
      setOwner("")
      setMessage("Wallet account or network changed. Connect again.")
    }
    provider.on("accountsChanged", reset)
    provider.on("chainChanged", reset)
    return () => {
      provider.removeListener?.("accountsChanged", reset)
      provider.removeListener?.("chainChanged", reset)
    }
  }, [selected])

  useEffect(() => {
    let active = true
    fetch("/api/arena/deployment", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json()
        if (!response.ok) throw new Error(body.error || "Setup is unavailable")
        if (!active) return
        setConfig(body)
        if (body.deployment) setDeployment(body.deployment)
        else {
          try {
            const saved = JSON.parse(localStorage.getItem(STORAGE) || "null")
            if (saved?.owner?.toLowerCase() === body.owner.toLowerCase())
              setDeployment(saved)
          } catch {}
        }
      })
      .catch((cause) => active && setError(cause.message))
    const unsubscribe = subscribeWalletProviders(window, (candidate) => {
      if (active)
        setProviders((current) =>
          current.some((item) => item.id === candidate.id)
            ? current
            : [...current, candidate]
        )
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  async function connect() {
    setError("")
    if (!config || !selected?.provider?.request)
      throw new Error("Choose an available browser wallet.")
    const accounts = await selected.provider.request({
      method: "eth_requestAccounts",
    })
    if (!accounts?.[0] || getAddress(accounts[0]) !== getAddress(config.owner))
      throw new Error("Connect the configured Guardian owner account.")
    await verifyWalletNetwork(
      selected.provider,
      config.chainId,
      config.checkpoint
    )
    setOwner(getAddress(accounts[0]))
    setMessage(`Connected owner ${getAddress(accounts[0])}`)
  }

  function walletClient() {
    if (!selected?.provider || !owner)
      throw new Error("Connect the configured owner wallet first.")
    return createWalletClient({
      account: owner,
      chain: {
        id: config.chainId,
        name: "ME Hub Testnet",
        nativeCurrency: { name: "MEC", symbol: "MEC", decimals: 18 },
        rpcUrls: { default: { http: [config.rpcUrl] } },
      },
      transport: custom(selected.provider),
    })
  }

  async function assertOwnerWallet() {
    if (!selected?.provider || !owner || !config)
      throw new Error("Connect the configured owner wallet first.")
    const accounts = await selected.provider.request({ method: "eth_accounts" })
    if (!accounts?.[0] || getAddress(accounts[0]) !== getAddress(config.owner))
      throw new Error("The configured Guardian owner account is not selected.")
    await verifyWalletNetwork(
      selected.provider,
      config.chainId,
      config.checkpoint
    )
  }

  async function deploy(name, args, key) {
    setBusy(true)
    setError("")
    try {
      await assertOwnerWallet()
      const account = walletClient()
      const hash = await account.deployContract({
        abi: artifacts.contracts[name].abi,
        bytecode: artifacts.contracts[name].bytecode,
        args,
      })
      const next = {
        ...deployment,
        owner,
        transactions: { ...deployment.transactions, [key]: hash },
      }
      setDeployment(next)
      localStorage.setItem(STORAGE, JSON.stringify(next))
      setMessage(`${name} transaction submitted: ${hash}`)
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== "success" || !receipt.contractAddress)
        throw new Error(`${name} deployment did not succeed.`)
      next[
        name === "IdentityAttestationRegistry"
          ? "identityRegistry"
          : name === "AgentPassportRegistry"
            ? "passportRegistry"
            : "vault"
      ] = getAddress(receipt.contractAddress)
      next.transactions[key] = hash
      setDeployment({ ...next, transactions: { ...next.transactions } })
      localStorage.setItem(STORAGE, JSON.stringify(next))
      setMessage(`${name} confirmed at ${receipt.contractAddress}`)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Wallet transaction failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function configureRegistry(functionName, args, key) {
    setBusy(true)
    setError("")
    try {
      await assertOwnerWallet()
      const registry = getAddress(deployment.identityRegistry)
      const hash = await walletClient().writeContract({
        address: registry,
        abi: artifacts.contracts.IdentityAttestationRegistry.abi,
        functionName,
        args,
      })
      const next = {
        ...deployment,
        transactions: { ...deployment.transactions, [key]: hash },
      }
      setDeployment(next)
      localStorage.setItem(STORAGE, JSON.stringify(next))
      setMessage(`${functionName} submitted: ${hash}`)
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== "success")
        throw new Error(`${functionName} did not succeed.`)
      setMessage(`${functionName} confirmed.`)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Wallet transaction failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function saveDeployment() {
    setBusy(true)
    setError("")
    try {
      await assertOwnerWallet()
      const manifest = {
        chainId: 400,
        owner,
        identityRegistry: deployment.identityRegistry,
        passportRegistry: deployment.passportRegistry,
        vault: deployment.vault,
        issuerId: config.issuerId,
        issuerAddress: config.issuerAddress,
        agentSignerAddress: config.agentSignerAddress,
        relayerAddress: config.relayerAddress,
        payeeAddress: config.payeeAddress,
        payeeId: config.payeeId,
        transactions: deployment.transactions,
      }
      const signature = await walletClient().signMessage({
        account: owner,
        message: arenaDeploymentMessage(manifest),
      })
      const response = await fetch("/api/arena/deployment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...manifest, signature }),
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || "Could not verify deployment")
      setDeployment(body.deployment)
      localStorage.setItem(STORAGE, JSON.stringify(body.deployment))
      setMessage("Deployment verified and recorded in Cloudflare D1.")
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Deployment verification failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function enrollAgent() {
    setBusy(true)
    setError("")
    try {
      await assertOwnerWallet()
      if (tx.agentEnrollment) {
        const verified = await fetch("/api/arena/deployment/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transactionHash: tx.agentEnrollment }),
        })
        const verifiedBody = await verified.json()
        if (!verified.ok)
          throw new Error(
            verifiedBody.error || "Agent enrollment verification failed"
          )
        setDeployment(verifiedBody.deployment)
        localStorage.setItem(STORAGE, JSON.stringify(verifiedBody.deployment))
        setMessage(`Arena agent ${verifiedBody.deployment.agentId} registered.`)
        return
      }
      if (!publicClient) throw new Error("Connect the owner wallet first.")
      const nonceBytes = crypto.getRandomValues(new Uint8Array(32))
      const nonce = `0x${Array.from(nonceBytes, (value) =>
        value.toString(16).padStart(2, "0")
      ).join("")}`
      const message = arenaEnrollmentMessage({
        chainId: 400,
        owner,
        vault: deployment.vault,
        agent: config.agentSignerAddress,
        nonce,
      })
      const authorization = await walletClient().signMessage({
        account: owner,
        message,
      })
      const response = await fetch("/api/arena/deployment/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, nonce, signature: authorization }),
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || "Could not prepare the arena agent claim")
      const latest = await publicClient.getBlock({ blockTag: "latest" })
      const claim = {
        ...body.claim,
        epoch: BigInt(body.claim.epoch),
        checkedAt: BigInt(body.claim.checkedAt),
        issuedAt: BigInt(body.claim.issuedAt),
        expiresAt: BigInt(body.claim.expiresAt),
        nonce: BigInt(body.claim.nonce),
      }
      const hash = await walletClient().writeContract({
        address: getAddress(body.passportRegistry),
        abi: artifacts.contracts.AgentPassportRegistry.abi,
        functionName: "enroll",
        args: [
          getAddress(body.vault),
          getAddress(body.agentSigner),
          latest.timestamp + 7n * 86400n,
          0n,
          claim,
          body.signature,
        ],
      })
      const pending = {
        ...deployment,
        transactions: { ...tx, agentEnrollment: hash },
      }
      setDeployment(pending)
      localStorage.setItem(STORAGE, JSON.stringify(pending))
      setMessage(`Agent enrollment submitted: ${hash}`)
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== "success")
        throw new Error("Agent enrollment did not succeed.")
      const verified = await fetch("/api/arena/deployment/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transactionHash: hash }),
      })
      const verifiedBody = await verified.json()
      if (!verified.ok)
        throw new Error(
          verifiedBody.error || "Agent enrollment verification failed"
        )
      setDeployment(verifiedBody.deployment)
      localStorage.setItem(STORAGE, JSON.stringify(verifiedBody.deployment))
      setMessage(`Arena agent ${verifiedBody.deployment.agentId} registered.`)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Arena agent enrollment failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function configureVault(functionName, args, key, value = 0n) {
    setBusy(true)
    setError("")
    try {
      await assertOwnerWallet()
      const hash = await walletClient().writeContract({
        address: getAddress(deployment.vault),
        abi: artifacts.contracts.GuardianVault.abi,
        functionName,
        args,
        value,
      })
      const setup = { ...(deployment.setup || {}), [key]: hash }
      const pending = { ...deployment, setup }
      setDeployment(pending)
      localStorage.setItem(STORAGE, JSON.stringify(pending))
      setMessage(`${functionName} submitted: ${hash}`)
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== "success")
        throw new Error(`${functionName} did not succeed.`)
      setMessage(`${functionName} confirmed.`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Vault setup failed.")
    } finally {
      setBusy(false)
    }
  }

  async function finalizeVaultSetup() {
    setBusy(true)
    setError("")
    try {
      const response = await fetch("/api/arena/deployment/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setup: deployment.setup }),
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || "Could not verify the arena vault setup")
      setDeployment(body.deployment)
      localStorage.setItem(STORAGE, JSON.stringify(body.deployment))
      setMessage("Arena vault prerequisites are verified and recorded in D1.")
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Vault setup verification failed."
      )
    } finally {
      setBusy(false)
    }
  }

  const tx = deployment.transactions || {}
  const canSave = Boolean(
    deployment.identityRegistry &&
    deployment.passportRegistry &&
    deployment.vault &&
    tx.identityRegistry &&
    tx.passportRegistry &&
    tx.linkPassportRegistry &&
    tx.rotateIssuer &&
    tx.vault
  )
  const setup = deployment.setup || {}
  const canFinalizeSetup = Boolean(
    deployment.agentId && setup.caps && setup.payee && setup.funding
  )

  return (
    <section className="space-y-5 rounded-xl border border-[#d9e3de] bg-white p-5">
      <div className="space-y-2">
        <p className="text-sm text-[#60746a]">
          The current owner is{" "}
          <span className="font-mono break-all">
            {config?.owner || (error ? "unavailable" : "Loading…")}
          </span>
          . The app will verify every contract address and transaction before
          saving the manifest in D1.
        </p>
        <div className="flex flex-wrap gap-3">
          <select
            aria-label="Wallet provider"
            className="min-h-10 rounded-md border border-[#cbdaca] bg-white px-3 text-sm"
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
          >
            <option value="">Select wallet</option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <button
            className="rounded-md bg-[#214c40] px-4 py-2 text-sm text-white disabled:opacity-50"
            disabled={busy || !config}
            onClick={() => connect().catch((cause) => setError(cause.message))}
          >
            Connect existing owner
          </button>
        </div>
      </div>

      <ol className="space-y-3 text-sm">
        <Step
          label="Deploy isolated identity registry"
          done={Boolean(deployment.identityRegistry)}
          hash={tx.identityRegistry}
        />
        <Step
          label="Deploy isolated passport registry"
          done={Boolean(deployment.passportRegistry)}
          hash={tx.passportRegistry}
        />
        <Step
          label="Link the passport registry"
          done={Boolean(tx.linkPassportRegistry)}
          hash={tx.linkPassportRegistry}
        />
        <Step
          label="Register the arena-only issuer"
          done={Boolean(tx.rotateIssuer)}
          hash={tx.rotateIssuer}
        />
        <Step
          label="Deploy a new native MEC GuardianVault"
          done={Boolean(deployment.vault)}
          hash={tx.vault}
        />
        <Step
          label="Register the separate arena payment agent"
          done={Boolean(deployment.agentId)}
          hash={
            deployment.agentRegistration?.transactionHash || tx.agentEnrollment
          }
        />
      </ol>

      <div className="flex flex-wrap gap-3">
        {!deployment.identityRegistry && (
          <Action
            disabled={busy || !owner}
            onClick={() =>
              deploy("IdentityAttestationRegistry", [owner], "identityRegistry")
            }
          >
            Review identity registry deployment
          </Action>
        )}
        {deployment.identityRegistry && !deployment.passportRegistry && (
          <Action
            disabled={busy || !owner}
            onClick={() =>
              deploy(
                "AgentPassportRegistry",
                [deployment.identityRegistry],
                "passportRegistry"
              )
            }
          >
            Review passport registry deployment
          </Action>
        )}
        {deployment.passportRegistry && !tx.linkPassportRegistry && (
          <Action
            disabled={busy || !owner}
            onClick={() =>
              configureRegistry(
                "setPassportRegistry",
                [deployment.passportRegistry],
                "linkPassportRegistry"
              )
            }
          >
            Review registry link
          </Action>
        )}
        {tx.linkPassportRegistry && !tx.rotateIssuer && (
          <Action
            disabled={busy || !owner}
            onClick={() =>
              configureRegistry(
                "rotateIssuer",
                [config.issuerId, config.issuerAddress],
                "rotateIssuer"
              )
            }
          >
            Review arena issuer registration
          </Action>
        )}
        {tx.rotateIssuer && !deployment.vault && (
          <Action
            disabled={busy || !owner}
            onClick={() =>
              deploy(
                "GuardianVault",
                [owner, deployment.passportRegistry, zeroAddress],
                "vault"
              )
            }
          >
            Review arena vault deployment
          </Action>
        )}
        {canSave &&
          deployment.status !== "deployed-awaiting-agent-and-payee-setup" && (
            <Action disabled={busy || !owner} onClick={saveDeployment}>
              Verify and save deployment in D1
            </Action>
          )}
      </div>
      {deployment.status === "deployed-awaiting-agent-and-payee-setup" &&
        deployment.vault &&
        !deployment.agentId && (
          <Action disabled={busy || !owner} onClick={enrollAgent}>
            {tx.agentEnrollment
              ? "Verify submitted agent enrollment"
              : "Review arena agent enrollment"}
          </Action>
        )}
      {deployment.agentId &&
        deployment.status !== "ready-for-bounded-live-acceptance" && (
          <div className="space-y-3 border-t border-[#e4ebe6] pt-4">
            <h2 className="font-semibold">Configure the bounded test vault</h2>
            <p className="text-sm leading-6 text-[#60746a]">
              The owner will set the recorded payment and total limits, approve
              one synthetic team-controlled payee, and fund only the aggregate
              test ceiling.
            </p>
            <div className="flex flex-wrap gap-3">
              {!setup.caps && (
                <Action
                  disabled={busy || !owner}
                  onClick={() =>
                    configureVault(
                      "setSpendingCaps",
                      [
                        BigInt(config.limits.maxPaymentBaseUnits),
                        BigInt(config.limits.maxOutflowBaseUnits),
                      ],
                      "caps"
                    )
                  }
                >
                  Review spending caps
                </Action>
              )}
              {!setup.payee && (
                <Action
                  disabled={busy || !owner}
                  onClick={async () => {
                    const block = await publicClient.getBlock({
                      blockTag: "latest",
                    })
                    const proofDigest = keccak256(
                      stringToHex(
                        "Guardian Phase 05 synthetic team-controlled payee"
                      )
                    )
                    return configureVault(
                      "approvePayee",
                      [
                        config.payeeId,
                        config.payeeAddress,
                        proofDigest,
                        0n,
                        block.timestamp + 3600n,
                      ],
                      "payee"
                    )
                  }}
                >
                  Review synthetic payee approval
                </Action>
              )}
              {!setup.funding && (
                <Action
                  disabled={busy || !owner}
                  onClick={() =>
                    configureVault(
                      "depositNative",
                      [],
                      "funding",
                      BigInt(config.limits.maxOutflowBaseUnits)
                    )
                  }
                >
                  Fund the aggregate test ceiling
                </Action>
              )}
              {canFinalizeSetup && (
                <Action disabled={busy || !owner} onClick={finalizeVaultSetup}>
                  Verify setup receipts in D1
                </Action>
              )}
            </div>
          </div>
        )}
      {message && (
        <p
          aria-live="polite"
          className="rounded-md bg-[#f3f7f2] p-3 text-sm break-all"
        >
          {message}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-md bg-[#fff2f1] p-3 text-sm break-all text-[#8c302b]"
        >
          {error}
        </p>
      )}
      {deployment.status === "deployed-awaiting-agent-and-payee-setup" && (
        <p className="text-sm font-medium text-[#8d5a23]">
          Contracts are verified. Arena signing, payee registration, and
          payments remain disabled until the separate agent and synthetic payee
          setup is completed.
        </p>
      )}
      {deployment.status === "ready-for-bounded-live-acceptance" && (
        <p className="text-sm font-medium text-[#35724d]">
          Arena deployment prerequisites are verified. Public writes remain
          closed pending the stop, reconciliation, recovery, and payment checks.
        </p>
      )}
    </section>
  )
}

function Step({ label, done, hash }) {
  return (
    <li className="rounded-md bg-[#f7f9f7] p-3">
      <span className="font-medium">
        {done ? "✓" : "○"} {label}
      </span>
      {hash && (
        <span className="mt-1 block font-mono text-xs break-all text-[#60746a]">
          {hash}
        </span>
      )}
    </li>
  )
}

function Action({ children, ...props }) {
  return (
    <button
      className="rounded-md border border-[#bdcfc3] px-4 py-2 text-sm font-medium disabled:opacity-50"
      {...props}
    >
      {children}
    </button>
  )
}
