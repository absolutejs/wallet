import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  createDrizzleWalletStore,
  createPostgresWalletStore,
  walletAgentTenantInventoryPostgresSchemaSql,
  walletDrizzleSchema,
  walletPostgresSchemaSql,
  type WalletSqlClient,
} from "../src";
import { queryClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.WALLET_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_wallet" };

/** Every table and column the Drizzle schema names, as the SQL made them. */
const expectTablesMatch = async (sql: SQL, tables: PgTable[], own: string) => {
  for (const table of tables) {
    const { columns, name, schema } = getTableConfig(table);
    expect(schema).toBeUndefined();
    const made =
      await sql`select column_name from information_schema.columns where table_schema = ${own} and table_name = ${name}`;
    const names = made.map((row: { column_name: string }) => row.column_name);
    for (const column of columns) expect(names).toContain(column.name);
  }
};

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its ledger under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql, own) => {
      const schema =
        walletPostgresSchemaSql(namespace) +
        walletAgentTenantInventoryPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      await expectTablesMatch(
        sql,
        Object.values(walletDrizzleSchema(namespace)),
        own,
      );
      const client: WalletSqlClient = {
        ...queryClientOf(sql),
        transaction: (work) =>
          sql.begin((inner) =>
            work({ ...queryClientOf(inner), transaction: client.transaction }),
          ),
      };
      const stores = [
        createPostgresWalletStore({ client, namespace }),
        createDrizzleWalletStore(drizzle({ client: sql }), { namespace }),
      ];
      for (const [index, store] of stores.entries()) {
        const id = (name: string) => `${name}-${index}`;
        for (const name of ["from", "to"])
          await store.createAccount({
            allowNegative: name === "from",
            createdAt: new Date().toISOString(),
            currency: "USD",
            id: id(name),
            ownerId: null,
            status: "active",
          });
        await store.commit({
          entries: [
            { accountId: id("from"), amountCents: -500 },
            { accountId: id("to"), amountCents: 500 },
          ],
          idempotencyKey: id("pay"),
          kind: "adjustment",
          metadata: {},
        });
        expect(await store.history(id("to"))).toHaveLength(1);
        // The database itself refuses money from nowhere, under a prefix too.
        await expect(
          (async () =>
            sql.begin(async (inner) => {
              await inner`insert into app_wallet_transactions (id, idempotency_key, kind) values (${id("bad")}, ${id("bad")}, 'x')`;
              await inner`insert into app_wallet_entries (transaction_id, position, account_id, amount_cents) values (${id("bad")}, 0, ${id("to")}, 900)`;
            }))(),
        ).rejects.toThrow();
      }
    }),
);
