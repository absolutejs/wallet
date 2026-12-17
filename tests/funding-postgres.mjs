// Opt-in integration test. Launch a fresh database and exercise both built-in SQL paths.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  createBunSqlWalletClient,
  createPostgresWalletStore,
  createDrizzleWalletStore,
  createWallet,
  inspectWalletFunding,
  inspectWalletFundingPolicy,
  postgresFundingTransaction,
  walletPostgresSchemaSql,
} from "../dist/index.js";
const password = crypto.randomUUID();
function docker(...args) {
  const result = Bun.spawnSync(["docker", ...args], {
    env: { ...process.env, POSTGRES_PASSWORD: password },
  });
  assert.equal(result.exitCode, 0, result.stderr.toString().slice(-250));
  return result.stdout.toString().trim();
}
const cid = docker(
  "run",
  "--rm",
  "-d",
  "--memory=320m",
  "--cpus=0.75",
  "--pids-limit=90",
  "-p",
  "127.0.0.1::5432",
  "-e",
  "POSTGRES_PASSWORD",
  "--tmpfs",
  "/var/lib/postgresql/data:rw,size=150m",
  "postgres:17-alpine",
);
try {
  const port = docker("port", cid, "5432/tcp").split(":")[1];
  for (let i = 0; i < 40; i++) {
    try {
      docker("exec", cid, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
      break;
    } catch {
      await Bun.sleep(500);
    }
  }
  const sql = new SQL(
    "postgres://postgres:" + password + "@127.0.0.1:" + port + "/postgres",
  );
  try {
    for (const namespace of [
      "native_wallet",
      "drizzle_wallet",
      "custom_wallet",
    ]) {
      await sql.unsafe(walletPostgresSchemaSql(namespace)).simple();
      let store =
        namespace !== "drizzle_wallet"
          ? createPostgresWalletStore({
              client: createBunSqlWalletClient(sql),
              namespace,
            })
          : createDrizzleWalletStore(drizzle({ client: sql }), { namespace });
      let corrupt = false;
      const custom = () => ({
        ...store,
        atomicFundingPolicy: undefined,
        withFundingTransaction: postgresFundingTransaction(
          createBunSqlWalletClient(sql),
          (client) => {
            const bound = createPostgresWalletStore({ client, namespace });
            return {
              ...bound,
              applyFundingEvent: async (input) => {
                const result = await bound.applyFundingEvent(input);
                if (corrupt) result.transaction.entries[1].amountCents = 0;
                return result;
              },
            };
          },
        ),
      });
      const wallet = createWallet(
        namespace === "custom_wallet" ? custom() : store,
      );
      const other = createWallet(
        namespace === "custom_wallet" ? custom() : store,
      );
      if (namespace === "custom_wallet")
        assert.equal(
          inspectWalletFundingPolicy(wallet.store).outcome,
          "transaction",
        );

      await wallet.createAccount("buyer");
      await store.createAccount({
        id: "clearing",
        ownerId: null,
        allowNegative: true,
        currency: "USD",
        createdAt: new Date().toISOString(),
        status: "active",
      });
      const input = {
        accountId: "wallet:buyer",
        clearingAccountId: "clearing",
        idempotencyKey: "one",
        amountCents: 110000,
        kind: "funding",
        paymentRef: "private",
      };
      if (namespace === "custom_wallet") {
        corrupt = true;
        await assert.rejects(
          wallet.applyFundingEvent(input),
          /different input/,
        );
        assert.equal((await wallet.snapshot(input.accountId)).balanceCents, 0);
        assert.equal(
          (await inspectWalletFunding(store, input)).outcome,
          "missing",
        );
        corrupt = false;
      }
      const credits = await Promise.all([
        wallet.applyFundingEvent(input),
        other.applyFundingEvent(input),
      ]);
      assert.equal(credits[0].transaction.id, credits[1].transaction.id);
      const [stored] = await sql.unsafe(
        "SELECT jsonb_typeof(metadata) AS kind FROM " +
          namespace +
          ".transactions",
      );
      assert.equal(stored.kind, "object");

      assert.equal(
        (await inspectWalletFunding(store, input)).outcome,
        "matched",
      );
      await assert.rejects(
        wallet.applyFundingEvent({ ...input, clearingAccountId: "different" }),
        /different input/,
      );
      await assert.rejects(
        wallet.applyFundingEvent({ ...input, idempotencyKey: "two" }),
        /maximum balance/,
      );
      const results = await Promise.allSettled(
        ["three", "four"].map((idempotencyKey, i) =>
          (i ? other : wallet).fund({
            ...input,
            amountCents: 90000,
            idempotencyKey,
          }),
        ),
      );
      assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
      assert.equal(
        (await wallet.snapshot(input.accountId)).balanceCents,
        200000,
      );
      assert.equal((await wallet.snapshot("clearing")).balanceCents, -200000);
      assert.equal((await wallet.history(input.accountId)).length, 2);
      // Reproduce the legacy representation in this disposable fixture.
      await sql.unsafe(
        "UPDATE " +
          namespace +
          ".transactions SET metadata=to_jsonb(metadata::text) WHERE idempotency_key='one'",
      );
      assert.equal(
        (await inspectWalletFunding(store, input)).outcome,
        "matched",
      );
      console.log(
        namespace,
        "passed concurrent credits, retries and journal verification",
      );
    }
  } finally {
    await sql.close();
  }
} finally {
  docker("stop", "-t", "2", cid);
}
