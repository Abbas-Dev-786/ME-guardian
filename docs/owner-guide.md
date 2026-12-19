# Owner guide: setting up and keeping control of a vault

Guardian runs on the ME testnet (chain 400) with test MEC only.

## Set up

The owner page shows a checklist for the selected vault and links to the next step.

1. **Connect your wallet.** You sign a message. It moves no funds.
2. **Check your ME ID.** Guardian records that your wallet has an ME ID association. It
   does not show your ME ID data to anyone.
3. **Create your vault.** One wallet transaction to the Guardian factory. Your wallet
   becomes the vault's owner, permanently.
4. **Set limits:** the most one payment can send, and the most per UTC day. Optionally a
   review threshold: payments at or above it wait for your approval.
5. **Approve a supplier.** The supplier signs a proof with their key; you approve the payout
   address in your wallet after reading it in full.
6. **Enroll your agent** with its signing address, a name and a mandate length. See
   `agent-integration.md`.
7. **Fund the vault** (Vault and limits → Deposit). The balance shown is read from the chain.

## What only your wallet can do

| Action | Where |
| --- | --- |
| Change limits or the review threshold | Vault and limits |
| Approve or revoke suppliers | Approve suppliers |
| Enroll, replace or revoke agents | Agent access, Agent mandates |
| Approve or decline held payments | Vault and limits |
| Freeze and unfreeze the vault | Vault and limits |
| Recover funds to any address | Vault and limits |

Guardian, the relayer and your agent cannot do any of these. The agent can only ask for
payments to suppliers you approved, within your limits.

## When something goes wrong

| Situation | Do this |
| --- | --- |
| A payment you did not expect | Freeze the vault. Revoke the agent. Check the transaction in the public verifier. Recover funds if needed. |
| The agent key is lost or may be exposed | Revoke the agent, enroll a new key. Funds are not affected. |
| More than one agent is active | Guardian stops paying until you revoke all but one (Agent mandates). An active mandate can still pay through a direct contract call until it is revoked. |
| A supplier changes their payout address | Revoke the supplier and approve the new proof. |
| Guardian is unavailable | Your vault keeps working on chain. You can freeze, revoke and recover from any wallet that can call the contract. |

## Your wallet is the only key to the vault

The vault owner cannot be changed. **If you lose the owner wallet, nobody can recover the
vault's funds or change its rules, including Guardian.** Keep the owner wallet's recovery
phrase safe, or use a hardware wallet. On testnet, losing it only loses test MEC.

## What is recorded about you

Guardian keeps your wallet address, your vaults, your agents' public addresses and names,
your payment requests and their on-chain results. Private ME ID evidence is deleted 61 days
after the check (its digest stays); expired sessions after 7 days; supplier signatures 90
days after their approval stops being current; invoice proposals 90 days after their last
update. Payment records stay, because they describe public on-chain transactions.
