import assert from "node:assert/strict";
import test from "node:test";
import {
  subscribeWalletProviders,
  verifyWalletNetwork,
} from "../web/app/owner/wallet-providers.mjs";

test("discovers and distinguishes MetaMask from the default Coinbase wallet", () => {
  const browser = new EventTarget();
  const coinbase = { isCoinbaseWallet: true, request() {} };
  const metamask = { isMetaMask: true, request() {} };
  browser.ethereum = coinbase;
  browser.addEventListener("eip6963:requestProvider", () => {
    browser.dispatchEvent(
      new CustomEvent("eip6963:announceProvider", {
        detail: {
          info: { uuid: "metamask-id", name: "MetaMask" },
          provider: metamask,
        },
      }),
    );
  });
  const found = [];
  const unsubscribe = subscribeWalletProviders(browser, (provider) =>
    found.push(provider),
  );
  assert.equal(
    found.find((item) => item.name === "MetaMask").provider,
    metamask,
  );
  assert.equal(
    found.find((item) => item.name === "Coinbase Wallet").provider,
    coinbase,
  );
  unsubscribe();
});

test("chain ID collisions cannot pass a different block checkpoint", async () => {
  const checkpoint = { number: "0x10", hash: `0x${"11".repeat(32)}` };
  const wallet = {
    async request({ method }) {
      if (method === "eth_chainId") return "0x190";
      return { hash: `0x${"22".repeat(32)}` };
    },
  };
  await assert.rejects(
    verifyWalletNetwork(wallet, 400, checkpoint),
    /does not match/,
  );
  wallet.request = async ({ method }) =>
    method === "eth_chainId" ? "0x1" : null;
  await assert.rejects(verifyWalletNetwork(wallet, 400, checkpoint), /chain 1/);
  wallet.request = async ({ method }) =>
    method === "eth_chainId" ? "0x190" : { hash: checkpoint.hash };
  await verifyWalletNetwork(wallet, 400, checkpoint);
});
