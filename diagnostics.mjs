// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createAgentWallet",
    from: "@absolutejs/wallet",
    fields: {
      now: "function",
      resolveMerchantAccount: "function",
      revenueAccountId: "string",
    },
  },
  {
    name: "createWallet",
    from: "@absolutejs/wallet",
    fields: {
      createAccount: "function",
      account: "function",
      snapshot: "function",
      history: "function",
      listAccounts: "function",
      transactionByIdempotencyKey: "function",
      reservation: "function",
      commit: "function",
      reserve: "function",
      release: "function",
      atomicFundingPolicy: "boolean",
      withFundingTransaction: "function",
      applyFundingEvent: "function",
      reviewAccountStatus: "function",
    },
  },
];
function inspectWallet(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (["revenueAccountId"].includes(key) && !(value.trim().length > 0))
      errors.add("Use nonblank text for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "wallet diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectWallet);
  },
};
