import type {
  WalletFundingEvent,
  WalletPolicy,
  WalletSnapshot,
  WalletStore,
  WalletTransaction,
} from "./core";

export function fundingTerms(input: WalletFundingEvent) {
  if (!input.idempotencyKey.trim() || !input.paymentRef.trim())
    throw new Error(
      "wallet: funding needs an idempotency key and payment reference",
    );
  if (
    !input.accountId ||
    !input.clearingAccountId ||
    input.accountId === input.clearingAccountId
  )
    throw new Error("wallet: funding needs distinct accounts");
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0)
    throw new Error(
      "wallet: funding event amount must be positive safe integer cents",
    );
  const kinds = {
    funding: "funding",
    refund: "refund",
    dispute: "chargeback",
    "dispute-reversal": "adjustment",
  } as const;
  if (!Object.hasOwn(kinds, input.kind))
    throw new Error("wallet: invalid funding event kind");
  const credit = input.kind === "funding" || input.kind === "dispute-reversal";
  return {
    transactionKind: kinds[input.kind],
    amount: credit ? input.amountCents : -input.amountCents,
  };
}

export function assertFundingMatch(
  input: WalletFundingEvent,
  tx: WalletTransaction,
) {
  const { transactionKind, amount } = fundingTerms(input);
  const [account, clearing] = tx.entries;
  if (
    tx.idempotencyKey !== input.idempotencyKey ||
    tx.kind !== transactionKind ||
    tx.metadata.paymentRef !== input.paymentRef ||
    (tx.metadata.fundingEventKind !== undefined &&
      tx.metadata.fundingEventKind !== input.kind) ||
    tx.entries.length !== 2 ||
    account?.accountId !== input.accountId ||
    account.amountCents !== amount ||
    clearing?.accountId !== input.clearingAccountId ||
    clearing.amountCents !== -amount
  )
    throw new Error(
      "wallet: funding idempotency key was reused with different input",
    );
}

// Called after replay detection, under the store's write lock.
export function checkFundingLimit(
  input: WalletFundingEvent,
  policy: WalletPolicy,
  account: WalletSnapshot | null,
) {
  if (!account) throw new Error("wallet: account not found");
  if (input.amountCents < policy.minimumFundingCents)
    throw new Error("wallet: funding is below the configured minimum");
  if (account.balanceCents + input.amountCents > policy.maximumBalanceCents)
    throw new Error("wallet: maximum balance would be exceeded");
}

/** Read only the selected journal entry. No identifiers or amounts leave this check. */
export async function inspectWalletFunding(
  store: Pick<WalletStore, "transactionByIdempotencyKey">,
  event: WalletFundingEvent,
) {
  const input = { ...event };
  const observedAt = Date.now();
  const report = (
    outcome: "matched" | "missing" | "conflict" | "unavailable" | "invalid",
  ) =>
    ({
      package: "@absolutejs/wallet",
      contract: 1,
      kind: "wallet-funding",
      observedAt,
      outcome,
    }) as const;
  try {
    fundingTerms(input);
  } catch {
    return report("invalid");
  }
  try {
    const tx = await store.transactionByIdempotencyKey(input.idempotencyKey);
    if (!tx) return report("missing");
    try {
      assertFundingMatch(input, tx);
    } catch {
      return report("conflict");
    }
    return report("matched");
  } catch {
    return report("unavailable");
  }
}

// Older Bun SQL bindings could store serialized JSON as a JSONB string.
// Decode once for existing rows without changing the append-only journal.
export function journalMetadata(value: unknown): Record<string, string> {
  const data = typeof value === "string" ? JSON.parse(value) : value;
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("wallet: invalid journal metadata");
  return data as Record<string, string>;
}
