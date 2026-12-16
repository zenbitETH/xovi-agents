/**
 * Where the count and the receipts live.
 *
 * An interface rather than a client, because the checks need a store whose
 * uniqueness they can watch, and because the real one talks over http to a
 * database that does not exist yet.
 */
export type Receipt = {
  /** From the payment authorization. Unique: a replayed authorization is one payment. */
  nonce: string;
  /** From the settlement. Unique for the same reason, by a different route. */
  transactionHash: string;
  payer: string;
  payTo: string;
  amount: string;
  network: string;
  /** Which surface earned it: the paid read, the paid query, or a chain sweep.
   *  Named rather than inferred, because two rails settle to one recipient and a
   *  ledger that cannot tell them apart cannot answer which demo produced a row. */
  source: "route" | "chain" | "mcp";
};

/**
 * A settlement as a reader is allowed to see it.
 *
 * The written shape and the served shape are two types on purpose. `Receipt` is
 * what the pay path hands the ledger; this is the projection a route may return,
 * and the difference between them is the only thing standing between the receipts
 * table and whatever a column added later happens to hold. A route that spread a
 * row would serve the new column the day it appears; a route that builds this
 * object field by field cannot.
 *
 * `settledAt` is an ISO instant rather than the driver's own value, so the wire
 * shape does not change with the driver. Nothing from `human_usage` belongs here:
 * that table holds a keyed derivation of a World ID nullifier, and the ruling that
 * treats it as personal data is the reason it is in another table at all.
 */
export type Settlement = {
  source: string;
  payer: string;
  payTo: string;
  amount: string;
  network: string;
  nonce: string;
  txHash: string;
  settledAt: string;
};

/**
 * The transaction hash the fake facilitator settles with.
 *
 * It lives here rather than in `test/facilitator.ts` because the party that must
 * recognise it is the write path, not the fake. A local demo run settles against
 * that facilitator and is handed this hash; if the process serving that run holds
 * a real `DATABASE_URL`, the receipt is written to the real ledger and the ledger
 * then carries a settlement that never happened.
 *
 * That is not hypothetical. A row in the production ledger carries it, written on
 * 2026-09-11 by a local demo run, because `next start` loads `.env.local` itself
 * and so gains the database after `bin/local.ts` has finished deciding what the
 * child may have. While this constant lived in the test tree the fake was the only
 * party that knew what a fabricated settlement looks like, and the ledger had no
 * way to refuse one.
 */
export const FABRICATED_TX = `0x${"11".repeat(32)}`;

export class FabricatedReceipt extends Error {}

/**
 * Refuses a receipt whose settlement never happened.
 *
 * A property of the data rather than of the environment, which is the point. The
 * row that reached production got there because a demo process held a real
 * connection string, and every attempt to keep the demo away from the database is
 * a thing somebody can plumb wrong once. This cannot be plumbed wrong: the hash
 * itself is the evidence, and it is the same hash whichever database is on the
 * other end.
 *
 * It throws rather than returning false because `recordReceipt` already answers
 * false for "this receipt was already here", and a fabricated settlement is not a
 * replay. Reporting one as the other would file the loudest thing in the ledger's
 * life under its quietest.
 */
export function assertNotFabricated(receipt: Receipt): void {
  if (receipt.transactionHash === FABRICATED_TX) {
    throw new FabricatedReceipt(
      `refusing a receipt carrying the fake facilitator's transaction hash ${FABRICATED_TX}: that settlement happened on no chain, so a demo run is writing to a real ledger`,
    );
  }
}

export type HumanStore = {
  /**
   * Take one free read, or refuse. **One operation, and that is the point.**
   *
   * Reading the count and then incrementing it is two operations, and two requests
   * from one person arriving at the limit minus one both read the same number,
   * both pass the comparison and both go free. The cap would then hold in every
   * sequential test and fail exactly when somebody uses it properly.
   *
   * The database form is one statement whose WHERE clause carries the limit, so
   * the comparison and the increment cannot be separated by anything. The identifier
   * is a World ID nullifier: it is stored, never logged whole.
   */
  tryTakeFreeRead(identifier: string, window: string, limit: number): Promise<boolean>;

  /**
   * Take one of a wallet's own free reads, or refuse, under the same rule and for
   * the same reason as the person's: one statement, with the limit inside it.
   *
   * A separate counter in a separate table, because it answers another question.
   * The person's counter is keyed on who stands behind a wallet and this one on the
   * wallet, and a row in one never stands for a row in the other. What it is given
   * is a keyed digest of the address, never the address.
   */
  tryTakeWalletRead(walletDigest: string, window: string, limit: number): Promise<boolean>;

  /**
   * Delete the person's usage rows older than the retention period.
   *
   * On the write path rather than on a schedule, because a schedule is a thing that
   * can be switched off without anybody noticing and this one is a declared period
   * in a privacy notice. A row is per person per day and is useless the moment its
   * day has passed, so the period is an outer bound rather than a need.
   */
  forgetOlderThan(days: number, now: Date): Promise<void>;

  /**
   * The same, for the wallet's rows, and a method of its own rather than a second
   * statement in the one above. A statement that names a table fails when the table
   * is missing, so a deployment whose code is ahead of its schema would have failed
   * the person's retention, and with it every free read, on the wallet's account.
   * Apart, the wallet's retention fails where the wallet's take does, and costs
   * what that costs: the wallet's read.
   */
  forgetWalletReadsOlderThan(days: number, now: Date): Promise<void>;
  /**
   * Records a settlement, once. Returns false when the receipt was already there,
   * which is what makes a replay observable rather than merely harmless.
   */
  recordReceipt(receipt: Receipt): Promise<boolean>;
};

/** The window a count belongs to. UTC so it does not move with whoever is watching. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The free reads a day, as ruled, and the one place either number is written.
 *
 * Two allowances, counted apart. Every wallet's first read of the UTC day is free,
 * whoever stands behind it, counted against the wallet. Past it, a wallet a person
 * stands behind draws on that person's allowance, counted against the person, so a
 * second wallet of one person gets its own first read and no second allowance.
 * Every read after both settles.
 *
 * The wallet's number is a constant and not a variable: the page tells somebody who
 * skips World ID that the first read of the day is still free, and that sentence
 * would be false under any other value. The person's number is the default of
 * `HUMAN_FREE_READS_PER_DAY`, which is what an unset or empty one means.
 */
export const FREE_READS_PER_WALLET = 1;
export const FREE_READS_PER_PERSON = 1;

/**
 * The person's allowance, read from the environment.
 *
 * Empty is unset. It used to be read through `Number`, which turns an empty string
 * into zero, so the empty assignment `.env.example` carries switched the allowance
 * off for anyone who copied the file, while every other empty variable in it means
 * its default. Zero is still a count and still the switch it was, but it has to be
 * written as `0`.
 *
 * Anything that is not a plain count of up to six digits falls back to the ruled
 * number rather than becoming one. Six digits is far above any allowance anybody
 * would set and far below the database integer the limit is cast to, so a typo can
 * neither hand out a fortune nor reach the statement as a value it cannot hold.
 *
 * A fallback nobody hears about is a setting somebody believes is in force, so a
 * value that was written and could not be read says so, once a process, by its
 * length alone: a log is no place to start copying configuration values into.
 */
export function freeReadsPerPerson(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.HUMAN_FREE_READS_PER_DAY ?? "").trim();
  if (/^\d{1,6}$/.test(raw)) return Number(raw);
  if (raw !== "" && !unreadableCountWarned) {
    unreadableCountWarned = true;
    console.warn(`HUMAN_FREE_READS_PER_DAY holds a value of length ${raw.length} that is not a plain count, so a person gets the ruled ${FREE_READS_PER_PERSON} a day`);
  }
  return FREE_READS_PER_PERSON;
}
let unreadableCountWarned = false;

/**
 * The store, or null when none is configured.
 *
 * Null is not a failure and not a stub: with no database there is no allowance, so
 * every read settles, which is exactly what this endpoint did before the cap
 * existed. The Postgres backed implementation lands with the schema.
 */
export function storeFrom(env: Record<string, string | undefined> = process.env): HumanStore | null {
  if (!env.DATABASE_URL) return null;
  // Required lazily so the module can be imported, and the checks run, without the
  // driver reaching for a connection string that is not there.
  const { postgresStore } = require("./postgres") as typeof import("./postgres");
  return postgresStore(env.DATABASE_URL);
}
