// Solflare through the Wallet Standard: the extension and the Solflare app's
// browser both register here, so there is no wallet adapter library to ship.
import { getWallets } from "@wallet-standard/app";
import { getBase58Decoder } from "@solana/kit";

interface Account {
  address: string;
  publicKey: Uint8Array;
  chains: readonly string[];
  features: readonly string[];
}

interface StandardWallet {
  name: string;
  features: Record<string, any>;
}

export interface Connected {
  wallet: StandardWallet;
  account: Account;
}

const CHAIN = "solana:mainnet";

function findSolflare(): StandardWallet | null {
  const wallets = getWallets().get() as readonly StandardWallet[];
  return (
    wallets.find(
      (w) => /solflare/i.test(w.name) && "standard:connect" in w.features && "solana:signAndSendTransaction" in w.features,
    ) ?? null
  );
}

export const hasSolflare = () => findSolflare() !== null;

export async function connectSolflare(): Promise<Connected> {
  const wallet = findSolflare();
  if (!wallet) throw new Error("Solflare isn't in this browser. Install the Solflare extension, or open this page in the browser inside the Solflare app.");
  let accounts: Account[];
  try {
    ({ accounts } = await wallet.features["standard:connect"].connect());
  } catch {
    throw new Error("Solflare did not connect. Approve the request in the wallet to continue.");
  }
  if (!accounts?.length) throw new Error("Solflare connected without an account. Unlock the wallet and try again.");
  return { wallet, account: accounts[0] };
}

// The wallet signs and sends; the page only ever sees the signature.
export async function signAndSend(c: Connected, tx: Uint8Array): Promise<string> {
  const [out] = await c.wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({
    account: c.account,
    transaction: tx,
    chain: CHAIN,
  });
  return getBase58Decoder().decode(out.signature);
}
