For Guardian, use the Meta Earth Hub testnet. Its faucet gives you 2 test MEC per address per day. If you already have a test wallet with a public address starting with me1, skip to step 3. Official Meta Earth faucet

1. Create a test account. Open MetaMask, click the account selector at the top, and add a new account. Name it Guardian Test, select it, and copy its public Ethereum address starting with 0x. Keep your recovery phrase and private key private. MetaMask account guide
2. Get the me1 address for that same account. Open PowerShell in C:\Users\abbas\Desktop\guardian and run these two lines. Paste your public 0x address when prompted. The second line prints the me1... address to use in the faucet.

   $walletAddress = Read-Host "Paste your public 0x address"
node web/scripts/convert-me-address.mjs $walletAddress
3. Claim your tokens. Open the faucet, select Faucet → Hub, and paste your me1... address into Wallet Address. Enter your email, click Code, enter the verification code from your inbox, then click Claim. Open the faucet
4. Check your balance. After the claim confirms, search for the same me1... address in the testnet explorer and check its Hub balance. Open the testnet explorer

If you’re also testing Guardian’s identity check, the faucet page has a separate Testnet ME ID tab. The token claim funds your account. Use that tab when you need a test identity as well. Meta Earth Developer Center

me1gygt9qlldvd7x8zglj4cfar4ztkh4d25ghw68c

## Guardian identity check

Completing the faucet's Testnet ME ID application creates or verifies the ME ID record. It does not by itself prove that the funded EVM account is attached as that ID's sub-account. Guardian checks this relationship with `getMeIdBySubAccount` on the Hub testnet.

The testnet ME ID was issued directly to the converted MetaMask address as a primary account. Guardian now checks that primary address as well as linked sub-accounts. The live ID-02 lookup passed on December 3, 2026; rerun it after changing the owner or identity environment:

```powershell
node --env-file-if-exists=.env web/scripts/gate1.mjs ID-02
```

Do not share a recovery phrase, private key, identity documents, or verification codes.
