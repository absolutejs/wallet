import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createAgentWallet,
  createHmacSpendMandateSigner,
  createMemoryAgentWalletStore,
  createMemoryWalletStore,
  createWallet,
  type WalletStore,
} from "../src";
import {
  clearWalletHealthLog,
  createWalletHealthChecks,
  type WalletHealthCheckName,
  type WalletHealthOptions,
} from "../src/health";

beforeEach(() => clearWalletHealthLog());
afterEach(() => clearWalletHealthLog());

const run = async (
  name: WalletHealthCheckName,
  options: WalletHealthOptions = {},
) => {
  const check = createWalletHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

/** A memory store whose chosen methods throw, as a database would. */
const failing = (
  store: WalletStore,
  methods: Partial<Record<keyof WalletStore, () => Error>>,
): WalletStore =>
  new Proxy(store, {
    get: (target, property) => {
      const make = methods[property as keyof WalletStore];
      if (make)
        return async () => {
          throw make();
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

const ready = async (store: WalletStore = createMemoryWalletStore()) => {
  const wallet = createWallet(store);
  await wallet.createAccount("buyer");
  await store.createAccount({
    allowNegative: true,
    createdAt: new Date().toISOString(),
    currency: "USD",
    id: "platform:clearing",
    ownerId: null,
    status: "active",
  });
  return wallet;
};

const fund = (wallet: Awaited<ReturnType<typeof ready>>, key: string) =>
  wallet.fund({
    accountId: "wallet:buyer",
    amountCents: 1_000,
    clearingAccountId: "platform:clearing",
    idempotencyKey: key,
    paymentRef: key,
  });

const postgresError = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

describe("wallet health", () => {
  test("quiet is never broken: with no wallet, every check passes", async () => {
    const checks = createWalletHealthChecks({ graceMs: 0 });
    expect(checks).toHaveLength(6);
    for (const check of checks) {
      const result = await check.check();
      expect([check.name, result.status]).toEqual([check.name, "pass"]);
      expect(check.describe?.source).toBe("@absolutejs/wallet");
    }
  });

  test("a working wallet passes, and refusals are the ledger working", async () => {
    const wallet = await ready();
    await fund(wallet, "one");
    await expect(
      wallet.reserve({
        accountId: "wallet:buyer",
        amountCents: 999_999,
        idempotencyKey: "too-much",
        purpose: "test",
      }),
    ).rejects.toThrow("insufficient available balance");
    const store = await run("wallet_store");
    expect(store.status).toBe("pass");
    expect(store.observed?.failures).toBe(0);
    expect((await run("wallet_funding")).status).toBe("pass");
    expect((await run("wallet_funding_policy")).status).toBe("pass");
  });

  test("a database that can't be reached warns, then fails three in a row", async () => {
    const wallet = await ready(
      failing(createMemoryWalletStore(), {
        snapshot: () => new Error("Connection terminated unexpectedly"),
      }),
    );
    for (let index = 0; index < 3; index += 1)
      await expect(wallet.snapshot("wallet:buyer")).rejects.toThrow();
    const result = await run("wallet_store");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "The wallet ledger failed 3 times in a row: it can't be reached",
    );
  });

  test("a read-only database fails at once", async () => {
    const wallet = await ready(
      failing(createMemoryWalletStore(), {
        reserve: () =>
          postgresError(
            "25006",
            "cannot execute INSERT in a read-only transaction",
          ),
      }),
    );
    await expect(
      wallet.reserve({
        accountId: "wallet:buyer",
        amountCents: 100,
        idempotencyKey: "r",
        purpose: "test",
      }),
    ).rejects.toThrow();
    const result = await run("wallet_store");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "The wallet ledger failed: the database is read-only",
    );
  });

  test("funding that can't be applied is recorded: money paid but not credited", async () => {
    const wallet = await ready(
      failing(createMemoryWalletStore(), {
        applyFundingEvent: () =>
          postgresError("40001", "could not serialize access"),
      }),
    );
    await expect(fund(wallet, "paid")).rejects.toThrow();
    const result = await run("wallet_funding");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("the database is busy");
  });

  test("an integrity error fails at once and is never graced", async () => {
    const wallet = await ready(
      failing(createMemoryWalletStore(), {
        applyFundingEvent: () =>
          new Error("wallet: funding balances do not match the journal"),
      }),
    );
    await expect(fund(wallet, "broken")).rejects.toThrow();
    const check = createWalletHealthChecks().find(
      (entry) => entry.name === "wallet_integrity",
    );
    const result = await check!.check();
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "The ledger found 1 integrity error in the last 15 min",
    );
  });

  test("a store without atomic funding limits warns", async () => {
    const store = createMemoryWalletStore();
    createWallet({ ...store, atomicFundingPolicy: undefined });
    const result = await run("wallet_funding_policy");
    expect(result.status).toBe("warn");
    expect(result.observed?.unsupported).toBe(1);
  });

  test("mandates that stop verifying fail the signer check", async () => {
    const wallet = await ready();
    await fund(wallet, "agent-funding");
    const store = createMemoryAgentWalletStore();
    await store.saveAllowance({
      accountId: "wallet:buyer",
      agentId: "agent-1",
      allowanceId: "allowance-1",
      allowedActions: ["purchase"],
      allowedCategories: ["software"],
      allowedMerchants: ["merchant-1"],
      autoApproveUpToCents: 500,
      currency: "USD",
      dailyLimitCents: 2_000,
      lifetimeLimitCents: 5_000,
      maximumOpenReservations: 5,
      ownerId: "buyer",
      perTransactionLimitCents: 500,
      requireRefundable: false,
      status: "active",
      tenantId: "project-1",
      weeklyLimitCents: 3_000,
    });
    const options = {
      resolveMerchantAccount: () => "wallet:buyer",
      revenueAccountId: "platform:clearing",
      store,
      wallet,
    };
    const signing = createAgentWallet({
      ...options,
      signer: createHmacSpendMandateSigner(
        new TextEncoder().encode("first-signing-secret-32-bytes-ok"),
      ),
    });
    // The key changes, as after a careless rotation.
    const rotated = createAgentWallet({
      ...options,
      signer: createHmacSpendMandateSigner(
        new TextEncoder().encode("other-signing-secret-32-bytes-ok"),
      ),
    });
    for (let index = 0; index < 3; index += 1) {
      const { mandate } = await signing.requestSpend({
        action: "purchase",
        agentId: "agent-1",
        allowanceId: "allowance-1",
        amountCents: 100,
        cartHash: `cart-${index}`,
        category: "software",
        currency: "USD",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        idempotencyKey: `spend-${index}`,
        merchantId: "merchant-1",
        refundable: false,
      });
      await expect(
        rotated.captureSpend({
          amountCents: 100,
          assetId: "asset",
          cartHash: `cart-${index}`,
          currency: "USD",
          mandateId: mandate.mandateId,
          merchantId: "merchant-1",
        }),
      ).rejects.toThrow("invalid spend mandate signature");
    }
    const result = await run("wallet_signer");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Signing or verifying a spend mandate failed 3 times in a row: mandate signatures don't verify (a changed signing key?)",
    );
  });

  test("checks can be left out and described differently", () => {
    const checks = createWalletHealthChecks({
      describe: { wallet_store: { audience: "public", title: "Balances" } },
      exclude: ["wallet_approvals"],
      group: "Payments",
    });
    expect(checks.map((check) => check.name)).not.toContain("wallet_approvals");
    expect(
      checks.find((check) => check.name === "wallet_store")?.describe,
    ).toMatchObject({
      audience: "public",
      group: "Payments",
      title: "Balances",
    });
  });
});
