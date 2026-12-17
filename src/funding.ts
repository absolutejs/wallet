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

export type FundingOperations = Pick<
  WalletStore,
  "transactionByIdempotencyKey" | "snapshot" | "applyFundingEvent" | "commit"
>;
export type FundingTransaction = <T>(
  scope: Readonly<
    Pick<
      WalletFundingEvent,
      "accountId" | "clearingAccountId" | "idempotencyKey"
    >
  >,
  run: (operations: FundingOperations) => Promise<T>,
) => Promise<T>;

export function inspectWalletFundingPolicy(store: WalletStore) {
  const outcome =
    typeof store.withFundingTransaction === "function"
      ? "transaction"
      : store.atomicFundingPolicy === true
        ? "native"
        : "unsupported";
  return {
    package: "@absolutejs/wallet",
    kind: "wallet-funding-policy",
    contract: 1,
    observedAt: Date.now(),
    outcome,
  } as const;
}

export async function applyWalletFunding(
  store: WalletStore,
  input: WalletFundingEvent,
  limits: WalletPolicy,
  direct: boolean,
) {
  const event = Object.freeze({ ...input });
  const policy = Object.freeze({ ...limits });
  fundingTerms(event);
  if (typeof store.withFundingTransaction === "function") {
    const { accountId, clearingAccountId, idempotencyKey } = event;
    return store.withFundingTransaction(
      { accountId, clearingAccountId, idempotencyKey },
      async (tx) => {
        const existing = await tx.transactionByIdempotencyKey(idempotencyKey);
        if (existing) assertFundingMatch(event, existing);
        const before = await tx.snapshot(accountId);
        if (!before) throw new Error("wallet: account not found");
        if (before.id !== accountId)
          throw new Error("wallet: incorrect funding account");
        if (existing) return { account: before, transaction: existing };
        if (event.kind === "funding") {
          checkFundingLimit(event, policy, before);
          if (before.status !== "active")
            throw new Error("wallet: funding account is not active");
        }
        const clearing = await tx.snapshot(clearingAccountId);
        if (
          !clearing ||
          clearing.status !== "active" ||
          before.status === "closed"
        )
          throw new Error("wallet: funding account is unavailable");
        if (
          direct &&
          !clearing.allowNegative &&
          clearing.availableCents < event.amountCents
        )
          throw new Error("wallet: insufficient available balance");
        if (
          clearing.id !== clearingAccountId ||
          clearing.currency !== before.currency ||
          before.currency !== policy.currency
        )
          throw new Error("wallet: funding account or currency mismatch");
        const initialBalance = before.balanceCents,
          initialClearing = clearing.balanceCents;
        const written = direct
          ? await tx.commit({
              idempotencyKey,
              kind: "funding",
              metadata: { paymentRef: event.paymentRef },
              entries: [
                { accountId, amountCents: event.amountCents },
                {
                  accountId: clearingAccountId,
                  amountCents: -event.amountCents,
                },
              ],
            })
          : (await tx.applyFundingEvent(event)).transaction;
        assertFundingMatch(event, written);
        const recorded = await tx.transactionByIdempotencyKey(idempotencyKey);
        if (!recorded || recorded.id !== written.id)
          throw new Error("wallet: missing funding journal entry");
        assertFundingMatch(event, recorded);
        const account = await tx.snapshot(accountId);
        const after = await tx.snapshot(clearingAccountId);
        const { amount } = fundingTerms(event);
        if (
          !account ||
          !after ||
          account.id !== accountId ||
          after.id !== clearingAccountId ||
          !Number.isSafeInteger(account.balanceCents) ||
          !Number.isSafeInteger(after.balanceCents) ||
          account.balanceCents !== initialBalance + amount ||
          after.balanceCents !== initialClearing - amount
        )
          throw new Error("wallet: funding balances do not match the journal");
        return { account, transaction: recorded };
      },
    );
  }
  if (store.atomicFundingPolicy !== true)
    throw new Error(
      "wallet: atomic funding required. Supply withFundingTransaction or a native atomic store.",
    );
  const result = await store.applyFundingEvent(event, { policy, direct });
  assertFundingMatch(event, result.transaction);
  return result;
}

/** Bind a custom Postgres store to the locked connection for each operation. */
export function postgresFundingTransaction(
  client: import("./postgres").WalletSqlClient,
  bind: (connection: import("./postgres").WalletSqlClient) => FundingOperations,
): FundingTransaction {
  return (scope, run) =>
    client.transaction(async (db) => {
      const keys = [
        "account:" + scope.accountId,
        "account:" + scope.clearingAccountId,
        "operation:" + scope.idempotencyKey,
      ].sort();
      for (const key of keys)
        await db.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
          ["absolutejs:wallet:" + key],
        );
      return run(bind(db));
    });
}
