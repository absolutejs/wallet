# @absolutejs/wallet

Closed-loop, dollar-denominated wallets for AbsoluteJS applications. Balances are
integer cents, every movement is a balanced journal transaction, retries are
idempotent, and bids/auctions reserve funds before settlement.

```ts
import { createMemoryWalletStore, createWallet } from "@absolutejs/wallet";

const wallet = createWallet(createMemoryWalletStore());
await wallet.createAccount("user_123");
```

The bundled policy starts with the AbsoluteJS marketplace decisions: USD display,
$5 minimum funding, $2,000 maximum balance, $1,800 maximum transaction, 10%
seller-paid market fee, and a $0.25 fee per direct-trade participant.

The package does not process cards, custody crypto, or promise cash redemption.
Payment adapters fund the clearing side of a journal entry after a verified webhook;
applications provide a transactional persistent `WalletStore` for production.
For Bun/PostgreSQL hosts, pass one `createBunSqlWalletClient(sql)` instance to
both PostgreSQL stores. Its async transaction context makes nested core Wallet
operations join the allowance transaction, including with a one-connection
pool.

## Agent allowances

`createAgentWallet` grants an agent narrowly bounded spend authority: per-item,
daily, weekly, and lifetime caps; merchant/category/action allowlists; expiry;
refundability; and a maximum number of open reservations. Requests reserve the
exact amount and produce a signed mandate bound to the merchant, cart hash,
currency, amount, agent, allowance, reservation, and expiration.

Amounts above `autoApproveUpToCents` become an `@absolutejs/agency` action.
Capture cannot proceed until current policy accepts the approval, and it then
executes through a single-use agency lease. The model never receives a raw
balance mutation tool.

Agency is a required host peer (`>=0.7.1 <0.8.0`) and is externalized from the
Wallet build. Allowances and every other agent surface therefore share the
host's one approval ledger. This package tests against exactly `0.7.1`; a new
Agency minor requires an explicit compatibility release.

External provider effects use `captureExternalSpend()` only after the provider
has succeeded or conclusive reconciliation evidence proves it succeeded. The
purchase atomically captures the exact reservation into a provider clearing
account and binds retries to the provider and payment reference. A successfully
compensated provider effect uses `refundExternalSpend()` to reverse that exact
journal boundary; both operations are safe to retry after a host crash.

The package also exports structural AP2 intent/payment mandate adapters and a
UCP extension payload. Those evolving protocols remain adapters; the wallet's
allowance and accounting contracts do not depend on them.

`walletPostgresSchemaSql()` supplies a production PostgreSQL journal with a
deferred database constraint that rejects unbalanced transactions at commit.

## Health checks

`@absolutejs/wallet/health` gives `@absolutejs/health` six described checks. All are for the team.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createWalletHealthChecks } from "@absolutejs/wallet/health";

const checker = createHealthChecker({ checks: createWalletHealthChecks() });
```

Nothing to wire: `createWallet` and `createAgentWallet` record their store, funding events, mandate signer and approval agency. The wallet refusing (a balance too low, a limit reached, an account frozen, the agency saying no) is the ledger working and doesn't count. No message holds an account, amount or reference.

| Check | Fails or warns when |
| --- | --- |
| `wallet_store` | The ledger's database fails. A refused login or a read-only database fails at once; 3 in a row, or half of 5 or more, fails. |
| `wallet_funding` | Funding, refund or dispute events can't be applied, so money paid in isn't credited. |
| `wallet_integrity` | The ledger disagrees with itself (an unbalanced journal, balances that don't match it, a lost account). Fails at once for the window, with no start-up grace. |
| `wallet_funding_policy` | Warns when a store checks funding limits outside the funding transaction (no `withFundingTransaction` or `atomicFundingPolicy`). |
| `wallet_signer` | Spend mandates can't be signed, or stop verifying (usually a changed signing key). |
| `wallet_approvals` | The approval agency can't be reached. |

Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `exclude`, `describe` and `group`. `@absolutejs/health` is an optional peer.

## Funding diagnostics and retries

Run `absolute-doctor --wallet --production` to review store selection and installed funding adapters. With Doctor 0.22, save the JSON from `await inspectWalletFunding(store, event)` and run `absolute-doctor --wallet --evidence wallet.json` within one minute. Use the expected event from a verified provider action. This reads a single journal transaction by idempotency key and checks both accounts, both signed amounts, the transaction kind and payment reference. It omits all identifiers, amounts and error text. A match establishes the local journal entry only.

The memory, Postgres and Drizzle stores now check balance limits under the write lock after detecting retries. As of 0.12, custom stores without atomic funding support reject funding writes before touching the journal. Existing native implementations can keep their atomic policy declaration. For other stores, implement `withFundingTransaction(scope, run)` with serializable access to both accounts and the operation key, transaction-bound reads and writes, and rollback on rejection. All writers must use compatible locking. A process-local mutex is insufficient across replicas.

```ts
const store = {
  ...customStore,
  withFundingTransaction: postgresFundingTransaction(client, db => bindMyStore(db)),
};
const wallet = createWallet(store);
```

The Postgres helper uses transaction-scoped advisory locks and requires that the bound store use the supplied connection. Direct funding uses commit and provider events use applyFundingEvent. Wallet verifies the journal and both balance changes before the transaction commits. Save `inspectWalletFundingPolicy(store)` as JSON and use `absolute doctor --wallet --evidence policy.json` to check which path is selected. The report describes capabilities, not a concurrency test. Set `atomicFundingPolicy` only when your implementation enforces the supplied policy under lock, including direct funding's clearing balance checks. Run `bun tests/funding-postgres.mjs` after building to test both SQL paths against a disposable Docker database.

## Migration to 0.14.0

Use Agency 0.9 with a tenant-bound instance, operation authorization, trusted live policy revision and protected results. Review legacy pending actions offline and reissue approvals. Reuse a stable business key and exact inputs. Never automatically resubmit uncertain work.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "wallet" };

walletPostgresSchemaSql(tables);
// and `namespace: tables` when you create a store
```

The tables are then made in the connection's own schema, as `wallet_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
