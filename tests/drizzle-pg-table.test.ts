import { describe, expect, test } from "bun:test";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { walletDrizzleSchema } from "../src";

// Typecheck-level proof: every exported table must stay assignable to
// drizzle-orm 1.0.0-rc.6's PgTable (which requires the rc.5+ `isAlias` table
// config). A stale build would fail `tsc --noEmit` on these assignments.
const tables = walletDrizzleSchema("wallet_test");
const pgTables: Record<keyof typeof tables, PgTable> = {
  accounts: tables.accounts,
  agentAllowances: tables.agentAllowances,
  entries: tables.entries,
  reservations: tables.reservations,
  spendMandates: tables.spendMandates,
  transactions: tables.transactions,
};

describe("wallet drizzle tables", () => {
  for (const [name, table] of Object.entries(pgTables)) {
    test(`${name} is a drizzle rc.6 PgTable in the configured schema`, () => {
      expect(table).toBeInstanceOf(PgTable);
      expect(getTableConfig(table).schema).toBe("wallet_test");
    });
  }
});
