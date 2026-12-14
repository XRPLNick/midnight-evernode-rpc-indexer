#!/usr/bin/env node
/**
 * Provisions a funded Evernode Testnet (Xahau Hooks Testnet v3) tenant wallet
 * with test XAH and beta EVR using Evernode's official testnet faucet flow.
 *
 * Saves credentials with mode 0600 to `.evernode-testnet-wallet.json` (gitignored).
 */

import fs from "node:fs";
import path from "node:path";
import xrpl from "xrpl";
import { initEvernodeNetwork, parseArgs } from "./lib/evernode.mjs";

const { args } = parseArgs(process.argv.slice(2));
const outFile = path.resolve(process.cwd(), String(args.out || ".evernode-testnet-wallet.json"));

const { evernode, xrplApi } = await initEvernodeNetwork("testnet");
const rippledServer = evernode.Defaults.values.rippledServer;
const faucetBase = rippledServer.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");

try {
  const wallet = xrpl.Wallet.generate("secp256k1");
  console.log(`Generated Evernode Testnet wallet: ${wallet.address}`);
  console.log(`Requesting test XAH from ${faucetBase}/newcreds...`);

  const faucetRes = await fetch(`${faucetBase}/newcreds?account=${wallet.address}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  if (!faucetRes.ok) {
    const txt = await faucetRes.text().catch(() => "");
    throw new Error(`Faucet HTTP ${faucetRes.status}: ${txt}`);
  }

  // Wait for XAH balance on Xahau Testnet
  const acc = new evernode.XrplAccount(wallet.address, wallet.seed, { xrplApi });
  let xah = null;
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const info = await acc.getInfo();
      if (info?.Balance) {
        xah = (Number(info.Balance) / 1_000_000).toFixed(2);
        break;
      }
    } catch {
      // account not funded yet
    }
  }
  if (!xah) {
    throw new Error("Timed out waiting for XAH testnet funding.");
  }
  console.log(`Funded with ${xah} XAH.`);

  // Establish EVR trustline and request beta EVR gift from Evernode Testnet foundation
  const tenant = new evernode.TenantClient(wallet.address, wallet.seed);
  await tenant.connect();

  console.log(`Setting EVR trustline (issuer: ${tenant.config.evrIssuerAddress})...`);
  await tenant.xrplAcc.setTrustLine(
    evernode.EvernodeConstants.EVR,
    tenant.config.evrIssuerAddress,
    "99999999999999"
  );

  console.log(`Requesting beta EVR from foundation (${tenant.config.foundationAddress})...`);
  await tenant.xrplAcc.makePayment(
    tenant.config.foundationAddress,
    evernode.XrplConstants.MIN_XRP_AMOUNT,
    evernode.XrplConstants.XRP,
    null,
    [{ type: "giftBetaEvr", format: "", data: "" }]
  );

  let evrBalance = "0";
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    evrBalance = String(await tenant.getEVRBalance());
    if (Number(evrBalance) > 0) break;
  }

  await tenant.disconnect();

  const record = {
    network: "testnet",
    rippledServer,
    address: wallet.address,
    secret: wallet.seed,
    xah,
    evr: evrBalance,
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(outFile, JSON.stringify(record, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(outFile, 0o600);
  } catch {
    // ignore
  }

  console.log(`EVR balance : ${evrBalance} EVR`);
  console.log(`Saved testnet wallet (0600) to: ${outFile}`);
} finally {
  await xrplApi.disconnect();
}
process.exit(0);
