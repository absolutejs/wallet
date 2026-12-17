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
    for (const namespace of ["native_wallet", "drizzle_wallet"]) {
      await sql.unsafe(walletPostgresSchemaSql(namespace)).simple();
      const store =
        namespace === "native_wallet"
          ? createPostgresWalletStore({
              client: createBunSqlWalletClient(sql),
              namespace,
            })
          : createDrizzleWalletStore(drizzle({ client: sql }), { namespace });
      const wallet = createWallet(store);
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
      const credits = await Promise.all([
        wallet.applyFundingEvent(input),
        wallet.applyFundingEvent(input),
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
        ["three", "four"].map((idempotencyKey) =>
          wallet.fund({ ...input, amountCents: 90000, idempotencyKey }),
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
