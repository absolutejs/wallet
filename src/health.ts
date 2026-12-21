/**
 * `@absolutejs/wallet/health` — the health checks of wallets, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createWalletHealthChecks() });
 *
 * Nothing to wire: `createWallet` and `createAgentWallet` record their store,
 * funding events, mandate signer and approval agency. The wallet refusing (a
 * balance too low, a limit reached, an account frozen, an agency saying no)
 * is the ledger working. No message holds an account, amount or reference.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  walletCounts,
  walletFundingPolicies,
  walletHealthEvents,
  type WalletFailureKind,
  type WalletHealthEvent,
  type WalletHealthSeries,
} from "./healthLog";

export { clearWalletHealthLog, type WalletHealthEvent } from "./healthLog";

export type WalletHealthCheckName =
  | "wallet_store"
  | "wallet_funding"
  | "wallet_integrity"
  | "wallet_funding_policy"
  | "wallet_signer"
  | "wallet_approvals";

export type WalletHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A refused database login or a ledger integrity error fails at once. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. Integrity errors are never graced. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly WalletHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<WalletHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/wallet";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* These stay until something changes, so one is enough. */
const LASTING: readonly WalletHealthEvent["kind"][] = [
  "credentials",
  "integrity",
  "readonly",
];
const REASONS: Partial<Record<WalletFailureKind, string>> = {
  busy: ": the database is busy (lock waits or serialization conflicts)",
  conflict: ": a retried event's terms differ from the recorded ones",
  credentials: ": the database refuses the login",
  down: ": it can't be reached",
  full: ": the database is out of connections, memory or disk",
  readonly: ": the database is read-only",
  rejected: ": it refuses what is sent",
  signature: ": mandate signatures don't verify (a changed signing key?)",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly WalletHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly WalletHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createWalletHealthChecks = (options: WalletHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: WalletHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
    settings: { grace?: boolean } = {},
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () =>
        settings.grace === false ? check() : graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: WalletHealthSeries,
    words: { failed: string; working: string },
    settings: { share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = walletHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = walletCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = parts.find(
      ({ failures, share }) => failures.length > 0 && share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "wallet_store",
    {
      impact: "major_outage",
      summary:
        "The ledger's database fails, so balances can't be read and nothing can be paid, funded or refunded. The wallet refusing a payment is the ledger working and doesn't count.",
      title: "Wallet ledger",
    },
    () =>
      judge("store", {
        failed: "The wallet ledger failed",
        working: "The wallet ledger answers",
      }),
  );

  add(
    "wallet_funding",
    {
      impact: "partial_outage",
      summary:
        "Payments, refunds or disputes from the payment provider can't be applied, so money paid in isn't credited yet. A retried event whose terms differ from the recorded ones warns.",
      title: "Wallet funding",
    },
    () =>
      judge("funding", {
        failed: "Applying a funding event failed",
        working: "Funding events are applied",
      }),
  );

  add(
    "wallet_integrity",
    {
      impact: "major_outage",
      summary:
        "The ledger disagrees with itself: an unbalanced journal, balances that don't match it, a lost account or an amount too large to hold. It stays failed for the window, since the books need a person.",
      title: "Ledger integrity",
    },
    () => {
      const since = now() - windowMs;
      const errors = walletHealthEvents("integrity").filter(
        (event) => event.at >= since && !event.ok,
      );
      const observed = {
        errors: errors.length,
        where: [...new Set(errors.map((event) => event.key))],
        windowMs,
      };
      return errors.length > 0
        ? verdict(
            "fail",
            `The ledger found ${plural(errors.length, "integrity error", "integrity errors")} ${inWindow}`,
            observed,
          )
        : verdict("pass", "The ledger is consistent", observed);
    },
    { grace: false },
  );

  add(
    "wallet_funding_policy",
    {
      summary:
        "A wallet store checks funding limits outside the transaction that applies the funding, so two events at once can pass a maximum balance. Give the store `withFundingTransaction` or `atomicFundingPolicy`.",
      title: "Funding limits",
    },
    () => {
      const unsupported = walletFundingPolicies().filter(
        (outcome) => outcome === "unsupported",
      ).length;
      const observed = {
        stores: walletFundingPolicies().length,
        unsupported,
      };
      return unsupported > 0
        ? verdict(
            "warn",
            `${plural(unsupported, "wallet store checks", "wallet stores check")} funding limits outside the funding transaction`,
            observed,
          )
        : verdict("pass", "Funding limits are checked atomically", observed);
    },
  );

  add(
    "wallet_signer",
    {
      impact: "partial_outage",
      summary:
        "Agent spend mandates can't be signed, or their signatures stop verifying (usually a changed signing key), so agents can't spend or capture.",
      title: "Mandate signing",
    },
    () =>
      judge("signer", {
        failed: "Signing or verifying a spend mandate failed",
        working: "Spend mandates are signed and verify",
      }),
  );

  add(
    "wallet_approvals",
    {
      summary:
        "The approval agency can't be reached, so agent spends above the auto-approve amount can't be requested or carried out. Its denials are it working.",
      title: "Spend approvals",
    },
    () =>
      judge("approvals", {
        failed: "Calling the approval agency failed",
        working: "The approval agency answers",
      }),
  );

  return checks;
};
