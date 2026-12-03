import { WalletChallenge } from "./wallet-challenge"

export default function OwnerPage() {
  return (
    <main className="mx-auto max-w-xl space-y-6 p-6">
      <h1 className="text-2xl font-semibold">Connect your wallet</h1>
      <p>Sign a one-time message to prove control of your account.</p>
      <WalletChallenge />
    </main>
  )
}
