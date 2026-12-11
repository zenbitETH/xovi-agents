import type { EnvLike } from "../agent/pay";
import { deriveIdentifier, deriveWallet } from "./derive";
import { type HumanRegistry, UNREGISTERED, humanBehind, registryFrom } from "./registry";
import {
  FREE_READS_PER_WALLET,
  FabricatedReceipt,
  type HumanStore,
  type Receipt,
  assertNotFabricated,
  freeReadsPerPerson,
  storeFrom,
  utcDay,
} from "./store";
import { type Standing, type VerificationStore, verificationStoreFrom } from "./verifications";

/**
 * The allowance, and the one thing that makes it safe.
 *
 * The address this keys on comes out of the payment payload, where the client put
 * it. That is only trustworthy because the payment has already been verified: the
 * facilitator recovers the EIP-3009 signature against that same address, so a
 * caller who wrote somebody else's address there fails verification and never
 * reaches this code. Looking the human up before verifying would let anyone spend
 * anyone's free reads by naming them, which is why the order in the route is not
 * a matter of taste.
 */
/** Declared in the privacy notice, and enforced on the write path. */
export const RETENTION_DAYS = 30;

export type Cap = {
  registry: HumanRegistry;
  store: HumanStore | null;
  /** The second source of a person behind a wallet: enrollments made from the
   *  page. Null when there is no database, in which case AgentBook is the only
   *  source, which is what this was before the enrollment existed. */
  verifications: VerificationStore | null;
  /** Free reads a day for every wallet, counted against the wallet. */
  freePerWallet: number;
  /** Free reads a day beyond each wallet's own, for a person who stands behind a
   *  wallet, counted against the person. */
  freePerPerson: number;
};

let override: Cap | null = null;

/** The same seam the resource server uses, for the same reason: these paths are
 *  only interesting when something is wrong, and a chain and a database are poor
 *  ways to arrange that. Both numbers are required here, so a check that isolates
 *  one allowance says so with a zero rather than inheriting a value nobody chose. */
export function setCapForTest(cap: Cap | null): void {
  override = cap;
}

export function capFrom(env: EnvLike = process.env): Cap {
  if (override) return override;
  return {
    registry: registryFrom(env),
    store: storeFrom(env),
    verifications: verificationStoreFrom(env),
    freePerWallet: FREE_READS_PER_WALLET,
    freePerPerson: freeReadsPerPerson(env),
  };
}

/**
 * Who stands behind a wallet, from either source, as the digest the counter is
 * keyed on.
 *
 * AgentBook first and the table second, and a wallet in both answers AgentBook.
 * The two sources hold different values for one person: AgentBook keeps the
 * nullifier of the registration tool's own action, and the table keeps a digest
 * of the nullifier World scopes to this relying party and action, so the two
 * cannot be joined and a person holding both a registration and an enrollment
 * holds two digests. That is a limit of the identifiers rather than of this code,
 * and it is why the table refuses a second wallet per person on its own key.
 *
 * For the AgentBook source the digest is derived here; for the table it is the
 * stored value, read back and never derived again, since the derivation already
 * happened when the row was written and doing it twice would be two places to
 * get it wrong.
 */
export type StandingBehind = { digest: string; source: "agentbook" | "worldid"; credential: string | null };

export async function standingBehind(payer: string, cap: Cap, env: EnvLike, at: Date): Promise<StandingBehind | null> {
  const identifier = await humanBehind(payer as `0x${string}`, cap.registry);
  if (identifier !== null) return { digest: deriveIdentifier(identifier, env), source: "agentbook", credential: null };
  if (!cap.verifications) return null;
  const standing = await tableStanding(cap.verifications, payer, at);
  return standing ? { digest: standing.nullifierDigest, source: "worldid", credential: standing.credential } : null;
}

/**
 * The table, asked. Lapsed rows are deleted before the read, every time the
 * table is consulted and not only when a row is found: a wallet whose enrollment
 * lapsed and who reads again is the request that must delete its own row, or the
 * declared thirty days hold only while somebody else keeps enrolling. It runs
 * here rather than in the callers so the AgentBook path, which never reaches the
 * table, never writes to it either.
 */
async function tableStanding(table: VerificationStore, payer: string, at: Date): Promise<Standing | null> {
  await table.forgetExpired(at);
  return table.standingOf(payer.toLowerCase(), at);
}

/**
 * What the registration route answers, in three states and with the source named.
 *
 * Unread is kept apart from not registered, as before: it is an answer about a
 * read and not about the wallet. It is answered only when NO source could say
 * yes and at least one could not be asked; a table that holds a row answers
 * registered whatever the chain did, because the row is the fact.
 */
export type Registration = {
  state: "registered" | "not-registered" | "unread";
  source: "agentbook" | "worldid" | null;
  credential: string | null;
};

export async function registrationOf(payer: string, cap: Cap, at: Date): Promise<Registration> {
  let onChain: bigint | "unread";
  try {
    onChain = await cap.registry(payer as `0x${string}`);
  } catch {
    onChain = "unread";
  }
  if (onChain !== "unread" && onChain !== UNREGISTERED) return { state: "registered", source: "agentbook", credential: null };

  let inTable: Standing | null | "unread" = null;
  if (cap.verifications) {
    try {
      inTable = await tableStanding(cap.verifications, payer, at);
    } catch {
      inTable = "unread";
    }
  }
  if (inTable !== null && inTable !== "unread") return { state: "registered", source: "worldid", credential: inTable.credential };
  if (onChain === "unread" || inTable === "unread") return { state: "unread", source: null, credential: null };
  return { state: "not-registered", source: null, credential: null };
}

/** The authorization the client signed. Its shape is the exact scheme's, read from
 *  the implementation rather than assumed. */
export type Authorization = { from: string; to: string; value: string; nonce: string };

export function authorizationFrom(paymentPayload: { payload?: unknown }): Authorization | null {
  const inner = (paymentPayload.payload ?? {}) as { authorization?: Partial<Authorization> };
  const a = inner.authorization;
  // All four or nothing. Filling a missing field with an empty string would put a
  // receipt in the ledger recording a payment to nobody of no amount, which is
  // worse than the missing row: a wrong record is believed, an absent one is not.
  if (!a || typeof a.from !== "string" || typeof a.nonce !== "string") return null;
  if (typeof a.to !== "string" || typeof a.value !== "string") return null;
  return { from: a.from, to: a.to, value: a.value, nonce: a.nonce };
}

/**
 * Take one free read for this payer, or say no.
 *
 * Two allowances, in a fixed order. The wallet's own first read of the day comes
 * first, whoever stands behind the wallet or nobody. Past it, the allowance of the
 * person who stands behind the wallet, if anybody does. The second is asked only
 * once the first has said no, so a person's allowance is never spent on a read the
 * wallet's own would have covered, and a second wallet of one person reaches its own
 * first read and then the allowance the first wallet already drew on.
 *
 * Every way of saying no is the same answer to the caller, which is to settle:
 * no store configured, no derivation key, an address the registry does not know, a
 * lookup that threw or timed out, both allowances already spent, or a counter that
 * would not write. Distinguishing them would offer a decision nobody has to make,
 * and each of them means only that this read cannot be given away.
 *
 * Each side fails on its own account. The wallet's read needs nothing from the
 * person's side, so it is taken first and in its own try, and nothing the person's
 * side does afterwards (a registry that hangs, an enrollment table that throws, a
 * retention that fails) can take back a read the wallet's counter already gave.
 * The reverse holds in `takeWalletRead`: a wallet counter that does not answer
 * costs only the wallet's read.
 */
export async function takeFreeRead(payer: string, env: EnvLike = process.env, now: Date = new Date()): Promise<boolean> {
  const cap = capFrom(env);
  if (!cap.store) return false;
  const day = utcDay(now);
  let wallet: string;
  try {
    // Never the raw address, as never the raw nullifier: the wallet's counter is
    // keyed on a keyed derivation of it. A missing key, or a payer that is not a
    // twenty byte address, throws here before anything is asked or written, and
    // settles: no key, no allowance of either kind.
    wallet = deriveWallet(payer, env);
  } catch {
    return false;
  }

  // Each take is one call, because the comparison and the increment must not be
  // separable. Asking how many are left and then taking one is two operations,
  // and two requests at the limit minus one would both be told there was one
  // left. The limit travels into the statement instead.
  const walletGave = await takeWalletRead(cap.store, wallet, day, cap.freePerWallet, now);

  // The person's side runs whatever the wallet answered, because asking who stands
  // behind a wallet is also what deletes a lapsed enrollment, and the person's
  // retention is what keeps the declared period: a wallet whose own read covers it
  // every day must still be the request that forgets its row. Only the person's
  // take waits on the wallet's no.
  const standing = await standingOrNull(payer, cap, env, now);
  const personGave = await takePersonRead(cap.store, walletGave ? null : standing, day, cap.freePerPerson, now);
  return walletGave || personGave;
}

/**
 * Who stands behind the wallet, or null when nobody does or the question could not
 * be answered. The person's allowance is the configured number for either source:
 * version 4 of World ID offers no credential below proof of human, so there is no
 * lower tier to give fewer reads to.
 */
async function standingOrNull(payer: string, cap: Cap, env: EnvLike, at: Date): Promise<StandingBehind | null> {
  try {
    return await standingBehind(payer, cap, env, at);
  } catch {
    return null;
  }
}

/**
 * The person's retention, then the person's take when there is somebody to take
 * for. One try for both, so a take never runs after a retention that failed: the
 * period the notice declares is a precondition of writing a row. Retention runs
 * before the take and on the request path rather than on a schedule, so a request
 * that takes nothing still purges, and the declared period does not depend on a
 * cron somebody can switch off without anyone noticing.
 */
async function takePersonRead(store: HumanStore, standing: StandingBehind | null, day: string, limit: number, now: Date): Promise<boolean> {
  try {
    await store.forgetOlderThan(RETENTION_DAYS, now);
    if (standing === null) return false;
    return await store.tryTakeFreeRead(standing.digest, day, limit);
  } catch {
    return false;
  }
}

/**
 * The wallet's own read, where a counter that does not answer withholds only that.
 *
 * Its table arrived after the person's, so a deployment whose code is ahead of its
 * schema has a person's counter and no wallet's. Letting that failure end the whole
 * take would settle every read a verified person was owed and look exactly like a
 * world where nobody had any allowance left; so it costs the wallet's read and is
 * said once per request, by its error code alone, since a message may carry the
 * statement's values and the digest is not written to a log.
 *
 * The wallet's retention runs in here, before its take, and not beside the
 * person's: with the table missing, the first statement to name it is the one that
 * fails, and if that were the retention outside this function the person's
 * allowance would be lost on the wallet's account after all.
 */
async function takeWalletRead(store: HumanStore, wallet: string, day: string, limit: number, now: Date): Promise<boolean> {
  try {
    await store.forgetWalletReadsOlderThan(RETENTION_DAYS, now);
    return await store.tryTakeWalletRead(wallet, day, limit);
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : "no code";
    console.error(`free read: the wallet counter did not answer (${code}), so this read is not the wallet's own`);
    return false;
  }
}

/** Records a settlement, once. Nothing about the response depends on this: a
 *  receipt that cannot be written must not turn a paid read into a refusal. */
export async function recordSettlement(receipt: Receipt, env: EnvLike = process.env): Promise<void> {
  const cap = capFrom(env);
  if (!cap.store) return;
  try {
    // Before the store, so no implementation has to be trusted to carry the guard
    // and the fabricated one never becomes a query.
    assertNotFabricated(receipt);
    await cap.store.recordReceipt(receipt);
  } catch (err) {
    if (err instanceof FabricatedReceipt) {
      // A refusal, not a failure, and it must not borrow the failure's sentence.
      // Every run against the fake facilitator reaches this line, so wording it as a
      // bookkeeping error trains a reader to skim the one line they must not skim on
      // the day it appears in production, where it means a demo process is pointed at
      // the real ledger.
      console.warn(`ledger guard: refused a fabricated settlement ${receipt.transactionHash} and wrote no row. In production this means a demo run is pointed at a real database.`);
      return;
    }
    // Swallowed on purpose and never silently. The caller has been charged and
    // served, so failing their request over a bookkeeping write would be the
    // larger wrong, but a receipt that went missing has to be findable afterwards
    // or the ledger quietly disagrees with the chain and nobody knows when it
    // started.
    console.error(
      `receipt not recorded for settlement ${receipt.transactionHash}: ${err instanceof Error ? err.message : "unknown"}`,
    );
  }
}
