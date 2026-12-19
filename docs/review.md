
# 4. The problems that could cost you the hackathon

## 🔴 Critical 1 — Your demo mandate expires before judging

I verified this directly on your live application.

| Event | Date |
|---|---|
| Submission deadline | December 21, 2026 |
| Your current demo mandate expires | December 22, 2026, 05:28 UTC |
| Official judging | December 24, 2026 |
| Demo Day | January 15, 2027 |

Your demo page explicitly tells visitors that the current authorization page shows Active.

By judging day, that statement will be wrong unless you take action.

The historical receipts remain valid, but imagine a judge opening your application and seeing an expired agent immediately after your demonstration promises an active one.

Fix this before submission. Enroll a replacement mandate covering the judging period and remove the hardcoded assumption about its status.

———

## 🔴 Critical 2 — Owner review holds are broken across the application lifecycle

This is a significant finding.

Your Solidity implementation supports held payments, and the contract tests pass. However, I ran an additional local integration scenario using your existing Anvil and D1 setup.

The results were:

| Step | Observed result |
|---|---|
| Payment requiring owner review with 400,000 gas ceiling | HTTP 503 |
| Same scenario with higher simulated gas ceiling | Successful |
| Actual gas consumed | 457,589 |
| Blockchain receipt | PaymentHeld |
| Agent API operation status | submitted |
| Repeated status checks | Still submitted |
| Owner approval and finalization | Successful on chain |
| Verifier lookup for finalization | Invalid payment request |
| Original operation after finalization | Still submitted |

The relevant code includes:

- cloudflare-owner-route.mjs:680
- relayer-queue.mjs:56
- payment-receipt.mjs:234
- payment-console.jsx:35

Your staging preparation script also specifies a 300,000 gas ceiling. I haven't verified the current production gas configuration.

The application recognizes executed and denied outcomes in several places while overlooking held payments.

My recommendation: Fix this end to end and add integration coverage.

A judge discovering an indefinitely pending payment could undermine confidence in the entire system.

———

## 🔴 Critical 3 — Your MCP payment retry guarantee is misleading

I tested two identical payment requests with the same supplier, recipient, amount and invoice purpose, omitting the optional operation ID.

Both executed successfully with different operation IDs.

Your MCP implementation currently declares:

operationId: uuid.optional()

And:

idempotentHint: true

The underlying client generates a new UUID when one is missing.

See mcp.mjs:97–103 and client.mjs:167.

This creates a real product concern. An AI agent could retry after a timeout and initiate another payment.

Your existing protection works when the same operation ID is reused. The interface makes that optional.

Fix the MCP retry semantics. Require a stable operation ID for payment requests, or implement durable request tracking that preserves it across retries.

Also distinguish duplicate invoice detection from signed-request replay protection. Your security documentation already acknowledges that distinction.

———

# 5. Your biggest competitive weakness — Innovation

I am going to be particularly blunt here.

AI agents with programmable spending restrictions are already an established product category.

For example:

- Safe already demonstrates AI agents operating under treasury spending limits.
- Coinbase provides AI wallet integrations with spending controls and MCP support.

A technically experienced judge may immediately ask:

> Why would someone use Guardian instead of an existing smart-account permission system?

Your current presentation does not answer this strongly enough.

Your best differentiation is the combination of:

| Capability | Competitive significance |
|---|---|
| ME ID-backed agent enrollment | Ecosystem-specific accountability |
| Supplier payout ownership proofs | Stronger supplier onboarding |
| Versioned payout addresses | Protection against stale approvals |
| Recorded on-chain denials | Independently inspectable rejected requests |
| Historical authorization evidence | Merchant and auditor verification |
| Agent-independent MCP integration | Reusable external agent infrastructure |

That combination is interesting.

I would position Guardian around verifiable payment authorization for autonomous agents, with invoice redirection as the demonstration.

Your current positioning makes it relatively easy for someone to dismiss the project as another AI invoice application.

———

# 6. Your ME Network integration is strong, but judges will challenge it

You have implemented authentic ME integration.

- Native MEC custody and settlement.
- ME Hub EVM contracts.
- ME ID association lookup through the official SDK.
- On-chain identity attestations.
- Agent passport registration.
- Public transaction evidence.

I reviewed me-lookup.mjs, and the identity integration involves meaningful association checks.

However, I would ask you the following during judging:

> If I moved Guardian to another EVM chain tomorrow, what essential part of the product would I lose?

You need a convincing answer.

Much of the vault logic is portable. Your strongest ME-specific distinction is the identity-backed enrollment and accountability mechanism.

You also depend on a trusted off-chain issuer, and that issuer's observation is different from native on-chain identity verification.

Be precise about this.

I would demonstrate the identity dependency explicitly:

1. Attempt enrollment without a valid ME ID association.
2. Show the refusal.
3. Demonstrate successful enrollment with an associated owner.
4. Show the resulting on-chain mandate.
5. Demonstrate the mandate's revocation and subsequent payment denial.

That would help justify the 25 points available for ME application.

———

# 7. Your user experience is holding you back

I visited the live application using a headless browser at mobile width.

The landing page communicates the problem well. The verifier is readable, and the separation between historical decisions and current agent authority is good.

But the experience has two major weaknesses.

### The guided demo is passive

Your guided demo consists primarily of three descriptions and links to recorded transactions.

It works. It is credible.

It is also less memorable than it could be.

Your closed arena represents one of the best opportunities for a memorable judging experience.

Imagine a judge being able to:

1. Select a malicious invoice.
2. Change its proposed payout address.
3. Observe the model's proposal.
4. See the approved address beside it.
5. Watch the authorization decision.
6. Inspect the resulting evidence.

That is an experience judges would remember.

If opening your actual arena introduces operational risk, provide a clearly labeled interactive simulation backed by the existing genuine transaction records.

### The owner workflow is too technical

A small-business owner currently needs to understand:

- Wallet connections.
- ME ID associations.
- Vault creation.
- Supplier signing requests.
- Supplier signatures.
- Agent signing addresses.
- Agent credentials.
- Payment intent signatures.
- Transaction confirmation.

At payment-console.jsx:972, the interface explains how an agent should submit an EIP-712 signature to an HTTP endpoint.

That is developer documentation appearing inside a business owner's payment workflow.

Your technical users may understand it. Your stated small-business audience probably will not.

I would prioritize AI agent developers and businesses already using crypto payments as the initial target market. That audience better matches your current product.

———

# 8. Several claims need correction

These are credibility issues that a careful judge could catch.

| Current claim or behavior | What I found |
|---|---|
| OCR errors can never cause a wrong payment | A misread amount within the spending caps could still be paid. |
| The recorded invoice said its bank details changed | The two recorded text fixtures differ only in the payout address. |
| The demo demonstrates prompt injection | The recorded evidence demonstrates invoice redirection. It does not establish a successful instruction-based prompt injection. |
| Supplier identity is verified | Signature verification establishes key control. It does not establish legal business identity. |
| Every payment request produces an on-chain decision | Invalid signatures, reused nonces and some invalid requests revert before a decision event. |
| Invoice privacy | The owner console persists extracted invoice text in browser localStorage. Document this and provide clearing controls. |
| Older integration instructions | agent-integration.md omits the now-required agent credential in its examples. |

The OCR claim particularly concerns me because security.md correctly acknowledges that an incorrect amount within permitted limits can be paid, then later makes the stronger OCR guarantee.

Correct these contradictions before submission.

———

# 9. You haven't demonstrated sufficient product demand

This is where I would deduct the most points after technical quality.

Your release acceptance checklist explicitly states that real beta participants remain an open item.

You have evidence of:

- Two test owners.
- Multi-tenant isolation.
- Independently implemented agent integration.
- Successful on-chain payments.
- Operational recovery drills.

That establishes technical feasibility.

I still want evidence that someone would actually choose this product.

A judge could ask:

- How many businesses have tried Guardian?
- How many operators completed onboarding without assistance?
- Why would a supplier accept MEC?
- How long does onboarding take?
- What happens when a supplier changes its legitimate payout address?
- How does Guardian prevent duplicate invoices?
- Who pays for the relayer and model calls?

You need stronger answers.

Even three genuine usability sessions before submission would help. Record completion times, points of confusion and whether participants can correctly explain the payment decision.

Do not manufacture testimonials or adoption statistics.

———

# 10. What I would do before the deadline

You have limited time. Stop expanding the architecture.

## Priority 0 — Absolutely essential

| Task | Importance |
|---|---|
| Record the required demo video | Critical |
| Renew the demo mandate through judging | Critical |
| Fix or limit exposure of the held-payment workflow | Critical |
| Correct MCP retry semantics | Critical |
| Complete team details and final submission commit | Critical |
| Run a fresh end-to-end payment on the latest deployment | Critical |
| Correct exaggerated documentation claims | Critical |

## Priority 1 — Highest competitive return

| Task | Impact |
|---|---|
| Make the no-wallet demo interactive | Very high |
| Demonstrate a real external MCP agent | Very high |
| Show ME ID enrollment failure and success | Very high |
| Conduct three genuine usability sessions | High |
| Add a concise competitive differentiation section | High |
| Simplify the owner-to-agent signing handoff | High |

## Priority 2 — Only if time remains

- Improve visual presentation of the payment decision.
- Provide stronger invoice privacy controls.
- Add a short architecture diagram.
- Improve supplier onboarding guidance.
- Add a downloadable sample invoice pair.

### What I would avoid building now

- Another blockchain integration.
- Additional AI providers.
- A custom Rollapp.
- A brand-new smart contract architecture.
- A token.
- More dashboards.
- A complete frontend rewrite.
- Additional infrastructure unrelated to the demonstration.

You already have enough technical scope.

Your remaining work should make the existing product easier to understand, easier to experience and harder to dismiss.

———

# 11. The demo video I would submit

Your current video outline spends too much time walking through features.

I would structure the four minutes around a single compelling incident.

| Time | Demonstration |
|---|---|
| 0:00–0:20 | An AI agent proposes paying the wrong address. Show the denial immediately. |
| 0:20–0:45 | Explain the invoice redirection problem and the owner's approved rules. |
| 0:45–1:15 | Show ME ID-backed enrollment, supplier approval and spending limits. |
| 1:15–1:45 | Process a legitimate invoice and demonstrate successful payment. |
| 1:45–2:25 | Change the invoice address. Show the AI proposal and contract denial. |
| 2:25–2:55 | Verify the denial independently through the public verifier and chain record. |
| 2:55–3:25 | Demonstrate a separate MCP agent requesting payment. |
| 3:25–3:45 | Revoke the agent and demonstrate its loss of authority. |
| 3:45–4:00 | Explain the ecosystem opportunity and close with your live application. |

### Suggested opening narration

> Our AI agent just tried to send money to an attacker's wallet.
>
> The model accepted the altered invoice. The agent signed the payment request.
>
> But the money never moved.
>
> ME Guardian enforced the owner's authorization rules directly on ME Network, and anyone can independently verify the decision.

That immediately gives judges a reason to continue watching.

———

# 12. Questions I would ask you during judging

Prepare convincing answers to every one of these.

1. Why does this require blockchain?
2. Why specifically ME Network?
3. How is Guardian different from Safe spending allowances?
4. What happens if the AI agent itself is malicious?
5. Can a malicious agent pay another approved supplier?
6. Can the same invoice be paid twice?
7. What happens if Guardian's identity issuer is compromised?
8. Can an owner recover funds when Guardian's servers are offline?
9. What prevents someone from registering a fraudulent supplier?
10. Who pays for infrastructure and transaction fees as adoption grows?
11. Have any real businesses used this product?
12. Why should a developer integrate Guardian instead of implementing a basic allowlist?

Your current implementation gives you strong answers to several of these. The product validation and competitive differentiation questions need the most preparation.

———

# Final verdict

If I were submitting a private judging evaluation, I would write:

> ME Guardian demonstrates strong technical execution, meaningful ME Network integration and credible on-chain evidence. Its separation of AI proposals from financial authorization is particularly compelling. The reusable agent infrastructure and independently verifiable rejection records strengthen its ecosystem potential. Significant onboarding complexity, incomplete product validation and inconsistencies in the payment lifecycle currently limit its ranking. Recommended for serious award consideration.

### My honest assessment

| Question | Answer |
|---|---|
| Is the idea good enough to win? | Yes |
| Is the engineering good enough to win? | Yes |
| Is the ME integration meaningful? | Yes |
| Is the product sufficiently differentiated today? | Partially |
| Is the current submission first-prize ready? | No |
| Should you continue improving it? | Absolutely |
| Would I shortlist it? | Yes |
| Would I award it first place today? | No |

You have spent considerable effort building infrastructure, handling edge cases, isolating services and documenting operational procedures. That effort is visible in the repository.

But a judge will experience only a fraction of it during evaluation.

Your biggest risk is that you have built a technically impressive infrastructure product and are presenting it as an invoice-reading application with three recorded examples.

Fix the payment lifecycle issues. Make the demonstration memorable. Establish the importance of ME ID. Show external agents actually using the infrastructure. Give judges a reason to believe people will adopt it.

You have a legitimate shot at winning this hackathon. I would take that opportunity seriously.