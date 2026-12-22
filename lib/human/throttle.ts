/**
 * How often one caller may hit a route, held in this process.
 *
 * A fixed window per key: so many calls in a window, then 429 with the seconds
 * left. In memory, so on a platform that runs several instances the count is
 * per instance and the ceiling is that many times higher. That is stated rather
 * than hidden because the routes this guards call a third party's verifier, and
 * a limit that looks like ten and is really ten times the instance count is the
 * kind of number a reviewer should meet here and not in a bill.
 *
 * It bounds abuse of a public route; it does not authenticate anyone. What
 * authenticates an enrollment is the result the verifier accepts, and what
 * authenticates a read is the payment.
 */
export type Throttle = {
  take(key: string, at: Date): { ok: true } | { ok: false; retryAfterSeconds: number };
  reset(): void;
};

export function throttleFrom(limit: number, windowMs: number): Throttle {
  const windows = new Map<string, { start: number; used: number }>();
  return {
    take(key, at) {
      const t = at.getTime();
      const w = windows.get(key);
      if (!w || t - w.start >= windowMs) {
        windows.set(key, { start: t, used: 1 });
        return { ok: true };
      }
      if (w.used < limit) {
        w.used++;
        return { ok: true };
      }
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)) };
    },
    reset() {
      windows.clear();
    },
  };
}

/** Per wallet per minute, on the two enrollment routes. Ten covers a person who
 *  opens the widget, cancels, and tries again a few times; it does not cover a
 *  loop. A check holds it under `ENROLLMENT_CALLS_CEILING`, because the cap is
 *  per wallet and wallets are free, so the number is what bounds how often one
 *  fresh address can have a result forwarded to the verifier. */
export const ENROLLMENT_CALLS_PER_MINUTE = 10;
export const ENROLLMENT_CALLS_CEILING = 20;
export const ENROLLMENT_WINDOW_MS = 60_000;

/** One instance for both routes, so a caller cannot spend the request route's
 *  allowance and the verify route's allowance separately. */
export const enrollmentThrottle = throttleFrom(ENROLLMENT_CALLS_PER_MINUTE, ENROLLMENT_WINDOW_MS);

/** Per client per minute on the ENS gateway. A record lookup is one GET per record
 *  through the universal resolver's batch, and a page asks for two or three, so
 *  sixty covers a reader and not a loop. Keyed on the client, since the sender in
 *  the url is the resolver and the same for everyone. */
export const ENS_GATEWAY_CALLS_PER_MINUTE = 60;
export const ENS_GATEWAY_WINDOW_MS = 60_000;
export const ensGatewayThrottle = throttleFrom(ENS_GATEWAY_CALLS_PER_MINUTE, ENS_GATEWAY_WINDOW_MS);

/**
 * How often the windows route may ask whether a read is free: per client, and for
 * every client together, per minute and per instance.
 *
 * Every wallet's first read of the day is free and a keypair costs nothing, so the
 * free question is one a stranger can make the database answer as fast as they can
 * sign: each answer is a registry lookup, a handful of deletes and up to three
 * inserts. Past either number the question is not asked and the read goes the paid
 * way, which is the direction every other failure of the allowance already takes,
 * so nothing a payment would have bought is refused. Ten a minute from one client is
 * more free questions than one person's wallets have free reads in a day; the shared
 * number bounds the database's write budget when the farming comes from many clients,
 * and like every number in this file it is per instance.
 */
export const FREE_READ_ASKS_PER_CLIENT_PER_MINUTE = 10;
export const FREE_READ_ASKS_PER_MINUTE = 120;
export const FREE_READ_WINDOW_MS = 60_000;
export const freeReadClientThrottle = throttleFrom(FREE_READ_ASKS_PER_CLIENT_PER_MINUTE, FREE_READ_WINDOW_MS);
export const freeReadSharedThrottle = throttleFrom(FREE_READ_ASKS_PER_MINUTE, FREE_READ_WINDOW_MS);

/** One answer from both: the client's own first, so a client already past its number
 *  does not spend the shared one. */
export function freeReadAdmitted(client: string, at: Date): boolean {
  if (!freeReadClientThrottle.take(client, at).ok) return false;
  return freeReadSharedThrottle.take("every client", at).ok;
}

/** The first hop of x-forwarded-for, which the host sets, else one shared bucket. */
export function clientKeyOf(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for") ?? "";
  return forwarded.split(",")[0]?.trim() || "unknown";
}
