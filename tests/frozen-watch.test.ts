import { expect, test } from "bun:test";
import { watchWalletCalls } from "../src/healthLog";

/* Apps often pass frozen stores (Object.freeze). A proxy over a frozen object
 * must return its non-configurable methods unchanged, so watching one used to
 * throw a TypeError on the first call. */
test("a frozen dependency keeps working when watched", async () => {
  const frozen = Object.freeze({
    load: (value: string) => Promise.resolve(value),
    size: () => 1,
  });
  const watched = watchWalletCalls("store", frozen);
  expect(await watched.load("value")).toBe("value");
  expect(watched.size()).toBe(1);
  expect(watchWalletCalls("store", watched)).toBe(watched);
});
