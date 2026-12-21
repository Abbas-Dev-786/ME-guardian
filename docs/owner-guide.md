# Owner guide

How to set up a vault, approve suppliers, enroll an agent, pay, and stay in control. Guardian runs on the ME Hub testnet (chain 400) with test MEC only.

The owner console is at `/owner`. It needs a browser wallet whose account has an ME ID. Without a wallet you can still use [`/demo`](https://guardian-verifier.abbasbhp787.workers.dev/demo) and [`/verify`](https://guardian-verifier.abbasbhp787.workers.dev/verify).

## Set up

1. **Connect your wallet.** Choose a wallet provider and select **Connect owner wallet**. You sign a message. It moves no funds.
2. **Check ME ID.** Select **Check ME ID**. Guardian looks up whether your wallet has an ME ID association and records the result. You need it to enroll an agent. The agent section appears after a successful check. Your ME ID data is not shown to anyone.
3. **Pick or create a vault.** One vault is chosen automatically. If you own several, pick one in the vault picker. With no vault, **Create vault** sends one wallet transaction to the Guardian factory. Your wallet becomes the vault's owner for good.
4. **Follow the checklist.** The setup checklist reads the chain and shows what is left: ME ID, limits, supplier, agent, funds, first payment.

The console then shows four tabs.

## Vault and limits tab

- **Fund the vault.** Enter an amount, select **Review deposit**, and confirm in your wallet. The balance shown is read from the chain.
- **Spending limits.** Set the most one payment can send and the most per UTC day. The day resets at midnight UTC. Pending and denied requests do not count as spend. Changing limits advances the policy version, so older signed intents are denied.
- **Pause or remove agent access.** **Freeze** stops all vault payments until you unfreeze. **Revoke agent** removes the current mandate. Revoking works while frozen.
- **Revoke supplier approval.** Enter the supplier name to review and revoke its approved address.
- **Withdraw vault funds.** Send funds from the vault to an address you choose. This works while the vault is frozen and when Guardian is unavailable.
- **Advanced: owner review and held payments** (collapsed). Set a review threshold. A payment that passes every check but is at or above the threshold is held instead of paid. Approve or decline a held payment by its request hash (the payment shows it as **Signed request**). Approving does not pay: after **Review approval**, select **Review finalization** to pay it. Act before the request expires, 10 minutes after it was prepared; after that the hold can no longer pay. Until someone closes it on chain, the payment shows **Expired: the hold reached its deadline before it was paid**; select **Close expired hold** with its request hash (anyone can close it). The payment then shows as executed (with a link to the paying transaction), declined or expired. Approval moves no funds. After approval anyone can finalize it, and the vault re-checks mandate, supplier, policy, balance, freeze state, deadline and daily cap at that moment. Setting the threshold to 0 turns holds off. Vaults created before this feature do not have holds, including the original demo vault.

## Suppliers tab

You approve a payout address in three steps.

1. **Enter the supplier.** Give a short unique **supplier name** and the **payout address**. The name becomes the supplier's ID (the keccak256 hash of the name). You type the same name when you pay. If the supplier will sign with a different wallet than the one that receives payments, tick the box and enter the **supplier signing address**.
2. **The supplier signs.** Select **Copy signing request** and send it to the supplier. They sign it with the payout key (and with the separate signing key, if you set one). Paste the signature or signatures back.
3. **You approve.** Review the full payout address. Your wallet signs the approval. The vault stores the address and a version. Any later approval or revocation advances that version.

The signed proof is bound to your vault and expires at its deadline. An approval signed before a supplier state change, or mined after the deadline, reverts. If a supplier changes its address, revoke it and approve the new proof.

## Agent tab

The list shows every mandate on your vault with its state, recent requests and outcomes, and a **Revoke** button. Guardian pays only when exactly one mandate is active. If more than one is active, it stops preparing payments until you revoke the extras. An active mandate can still pay through a direct contract call until it is revoked.

**Connect a coding agent (MCP).** The tab has a step-by-step guide with copyable commands: add Guardian to Codex, Cursor, Kiro or Claude Code (`npx -y guardian-agent-mcp@3.1.1 install`), sign in from the agent (`login`), approve the device on `/connect/mcp`, and disconnect (`logout`) or revoke it from the connected agents list. You paste no keys or tokens; the agent keeps its own key.

**Enroll an agent** (needs a successful ME ID check):

1. Choose **Mandate lasts**: 1, 7, 14 or 30 days.
2. Enter **your agent's wallet address**, the public address of the key your agent approves each payment with. The agent keeps the key. Guardian never holds it.
3. **More options** (collapsed): an agent name that only you see, and the ID of an existing mandate to replace. Replacing revokes the old mandate and creates a new agent ID.
4. Select **Prepare enrollment**, review it, and confirm in your wallet. Guardian signs a one-hour ME ID claim first. Your wallet then signs the enrollment.

**Agent credentials.** To connect an external agent through the API or the MCP server, issue a credential here. It is shown once, lasts 1 to 30 days, never outlives the mandate, and can be revoked or rotated. Details: [`agent-api.md`](agent-api.md) and [`agent-integration.md`](agent-integration.md).

## Pay tab

1. **Supplier.** Type the supplier name you used when you approved it. The approved payout address appears under **Pays to**. If the supplier is not approved yet, approve it on the Suppliers tab.
2. **Invoice.** Choose a file or drop it on the upload area. Accepted: a PDF with text, a scanned PDF, a JPG, PNG or WebP photo, or a `.txt` file, up to 10 MB. Your browser reads the file. Text PDFs are read directly. Scans and photos go through OCR that runs in your browser from files served by Guardian itself (no third-party CDN). Wallet addresses are re-read in a hex-only pass and repaired for look-alike characters. Only the extracted text is sent to the model, never the file. You can also select **Paste invoice text instead**, or open **View or edit the text we read** to correct it.
3. **Read invoice.** The model proposes an amount, purpose and payout address, or refuses. The proposal only fills the form.
4. **Check the form.** Edit the amount and purpose if needed. If the proposed address differs from the approved one, a warning shows the address. The vault is then expected to deny the payment.
5. **Review payment** and confirm. For a vault from the factory, the request then waits for your agent to confirm it with its own key; you do not need to do anything or copy anything. An agent using Guardian's MCP server sees it with `list_pending_payments` and pays it with `confirm_pending_payment`. Technical details for the agent's developer are under **For your agent's developer**. The status updates as the payment is signed, relayed and decided. If the agent does not sign within 10 minutes, the payment ends as **Expired**: nothing was sent and no money moved. Select **Start a new payment** to try again.
6. **Check the result.** The status links to the public verifier page for the decision.

**Test a changed address (simulate an attack)** is collapsed. It lets you set the proposed address to a different one and send the payment to see the vault deny it with reason 10.

Limits to know:

- The model reads about 3,000 characters of invoice text. A longer invoice is refused with a message. Upload only the invoice page, without terms and conditions.
- OCR is English only and reads at most 3 pages.
- A scan can be misread. The vault denies a mismatching recipient, but an incorrect amount or another approved supplier can still be paid within policy. Review all fields.

## ME Pass account check (optional)

When your Guardian deployment has ME Pass enabled, the wallet step shows **Check account with ME Pass**. It is optional. **Continue with wallet** always works and you can ignore the check.

- It tells you which ME Pass account you use, so you can pick the matching wallet. Guardian compares it with the wallet you connect (0x and `me1` forms) and warns if they differ.
- It is a hint only. It does not connect a wallet, create a session, approve an agent or move funds.
- It does not prove vault ownership. Only your signed wallet message does. It does not replace **Check ME ID**.
- The hint expires on its own and only the hint is dropped. Pairing codes and wallet sessions keep their own expiry.
- On `/connect/mcp`, you still compare the code and signer and approve yourself.

## What only your wallet can do

| Action | Where |
| --- | --- |
| Change limits or the review threshold | Vault and limits |
| Approve or revoke suppliers | Suppliers, Vault and limits |
| Enroll, replace or revoke agents | Agent |
| Approve or decline held payments | Vault and limits (Advanced) |
| Freeze and unfreeze the vault | Vault and limits |
| Withdraw funds to any address | Vault and limits |

Guardian, the relayer and your agent cannot do any of these. The agent can only ask for payments to suppliers you approved, within your limits.

## When something goes wrong

| Situation | Do this |
| --- | --- |
| A payment you did not expect | Freeze the vault. Revoke the agent. Check the transaction in the public verifier. Withdraw funds if needed. |
| The agent key is lost or may be exposed | Revoke the agent and enroll a new key. Funds are not affected. |
| More than one agent is active | Revoke all but one on the Agent tab. |
| A supplier changes its payout address | Revoke the supplier and approve the new proof. |
| Guardian is unavailable | Your vault keeps working on chain. You can freeze, revoke and withdraw from any wallet that can call the contract. |
| A scanned invoice is denied | Check the address against the approved one. Edit the text the console read, or paste it. |

## Recovery and your wallet

The vault owner cannot be changed. If you lose the owner wallet, nobody can recover the vault's funds or change its rules, including Guardian. Keep the wallet's recovery phrase safe or use a hardware wallet. On testnet, losing it only loses test MEC.

## What Guardian records about you

Guardian keeps your wallet address, your vaults, your agents' public addresses and names, your payment requests and their on-chain results. Private ME ID evidence is cleared 61 days after the check (its digest stays). Expired sessions are deleted after 7 days. Supplier signatures are deleted 90 days after their approval stops being current. Invoice proposals are deleted 90 days after their last update. Invoice files are not stored. The browser retains extracted invoice text in local storage to resume a draft until you remove the invoice or start a new payment. The jobs Worker stores only its hash. Payment records stay, because they describe public on-chain transactions. The rules are in [`data-model.md`](data-model.md).
