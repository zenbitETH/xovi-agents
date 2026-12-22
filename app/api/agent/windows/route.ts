import { NextResponse } from "next/server";
import { applyEmbargo as applyEmbargoAtServe } from "~~/lib/windows/embargo";
import { BOARD_SPECIES, SnapshotUnavailable, type BoardWindow, cellState, loadSnapshot } from "~~/lib/windows/snapshot";
import { RETENTION_DAYS, authorizationFrom, recordSettlement, takeFreeRead } from "~~/lib/human/cap";
import { now as clockNow } from "~~/lib/human/clock";
import { nonceStoreFrom } from "~~/lib/human/nonces";
import { clientKeyOf, freeReadAdmitted } from "~~/lib/human/throttle";
import {
  decodePaymentHeader,
  freeReadRefusal,
  ruledValue,
  sameAddress,
  signedAuthorizationFrom,
  signerOf,
} from "~~/lib/human/free-read";
import { PaymentMisconfigured, WINDOWS_ROUTE, adapterFor, buildServer, paymentHeaderFrom, readConfig } from "~~/lib/x402";

export const dynamic = "force-dynamic";

/** Paid responses are per-caller and must never be stored by a shared cache: the
 *  body is what was bought, and a CDN holding it would serve the next caller for
 *  free. Applied to the refusals too, so a 402 challenge is never cached either. */
const NO_STORE = { "Cache-Control": "private, no-store" } as const;

function refuse(status: number, error: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error, ...extra }, { status, headers: NO_STORE });
}

/** The windows for one request, or the refusal that stands in for them. */
type Served = { payload: Record<string, unknown>; error: null } | { payload: null; error: NextResponse };

/**
 * Sell a look at where something moved.
 *
 * What is sold is the derivation, not the footage: a window is a span of a
 * livestream anyone can already watch, so serving one discloses nothing new. The
 * product is that a detector looked and decided this span was worth a person's
 * attention, and declined to say what caused the motion.
 *
 * The endpoint does not claim behaviour, and the wording matters because the
 * detector cannot tell an animal from an operator's hand: the appearance signal
 * reads the same for both. A window may contain a person.
 */
export async function GET(request: Request) {
  /*
   * The cell is checked before the payment, so nobody pays for nothing.
   *
   * An unknown day, a species the board does not draw, or a cell with no windows
   * in it are all answers that cost nothing to give, and giving them after the
   * 402 would take a cent for an empty list. This runs before the resource server
   * is even built.
   *
   * Day and species are what a window already carries under frozen spec 02, so
   * choosing a cell adds no field to anything and no station or alias is named
   * here.
   */
  let cell: BoardWindow[] | null = null;
  const query = new URL(request.url).searchParams;
  const day = (query.get("day") ?? "").trim();
  const species = (query.get("species") ?? "").trim();
  if (day !== "" || species !== "") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return refuse(400, "name a day as YYYY-MM-DD");
    if (!(BOARD_SPECIES as readonly string[]).includes(species)) return refuse(400, "name a species the board draws");
    let state;
    try {
      // Read once. The gate runs here, in front of the payment, so the cell's
      // answer is settled before anybody is asked for a cent.
      state = cellState(loadSnapshot(), day, species);
    } catch (err) {
      return refuse(503, err instanceof SnapshotUnavailable ? err.message : "the snapshot is unavailable");
    }
    if (state.kind === "empty") {
      return refuse(404, "no windows are on offer for that day and species", { day, species });
    }
    if (state.kind === "unscreened") {
      /*
       * The committed file loses something to the gate, so it was never screened
       * against the list now in force. Serving what is left would sell a subset
       * while the board said the cell was on offer, and the difference between
       * the file and the answer is the withheld set. The cell refuses instead,
       * and the fix is to re-screen and re-commit the file.
       */
      return refuse(503, "this cell is not screened against the embargo list in force", { day, species });
    }
    cell = state.windows;
  }

  const { header, sentV1Only } = paymentHeaderFrom(request);
  if (sentV1Only) {
    // v2 would ignore X-PAYMENT silently and answer 402 as though nothing had
    // been sent, leaving a correctly built v1 client with no way to learn why.
    return refuse(402, "Este servidor habla x402 v2: la firma viaja en PAYMENT-SIGNATURE, no en X-PAYMENT", {
      hint: "x402 v2",
    });
  }

  /*
   * THE FREE READ, PROVED LOCALLY AND SETTLED BY NOBODY.
   *
   * The facilitator refuses an authorization the wallet cannot fund, and this used
   * to run after it, so a registered person with an empty wallet was answered 402
   * on every read and never reached the free reads their allowance grants. The
   * ordering below keeps the only thing the old ordering was protecting: the payer
   * address is client supplied and worth nothing until something proves the signer
   * owns it. Verification was that proof; recovering the signer here is the same
   * proof, and it spends nothing and asks nobody.
   *
   * Above `buildServer`, which contacts the facilitator once at startup and fails
   * closed: a free read that a facilitator outage refuses is a free read that
   * depends on the facilitator, which is the thing this path exists not to do.
   *
   * In order, and each step is refused before the next is reached: the signature
   * recovers to the address the authorization names, the authorization is for this
   * route's asset, recipient, price and validity window, the free read throttle
   * admits the client, its nonce has not already bought a free read, the windows
   * can be built, and only then is the allowance asked, keyed on the recovered
   * signer and never on the body's `from`.
   */
  /**
   * The windows this request is for, built once because two paths serve them.
   *
   * It sat between verification and settlement so that a failure in it could not
   * be paid for, and it still does: the free path reaches it before either
   * allowance is asked, and the settling path reaches it before
   * `processSettlement`. Neither pays, in money or in a free read, for a snapshot
   * that could not be read.
   */
  const buildPayload = (): Served => {
    try {
      // Already read and already gated where a cell was named, which is also the
      // answer to reading the snapshot twice on one request.
      const chosen = cell ?? loadSnapshot();
      /*
       * Where a cell was named the gate has already run, in front of the payment,
       * and a cell that lost anything to it refused there rather than arriving
       * here smaller. What reaches this point is the whole of the cell or the
       * whole of the snapshot, so there is nothing left to drop.
       */
      const { kept } = cell !== null ? { kept: cell } : applyEmbargoAtServe(chosen);
      return {
        payload: {
          schema: "xovi/candidate-window/v1",
          windows: kept,
          // Deliberately not a count of what was withheld. Publishing "3 dropped"
          // tells a caller who knows the roster exactly how many embargoed animals
          // were active, which is the thing the embargo exists to withhold.
          served: kept.length,
          note: "A window marks where something moved and a person should look. It is not a claim that a behaviour occurred, that an animal was identified, or that confidence is a probability.",
        },
        error: null,
      };
    } catch (err) {
      const why = err instanceof SnapshotUnavailable ? err.message : "unexpected";
      // Payment was verified and is NOT settled: the caller keeps their money
      // because they did not get what they paid for.
      return { payload: null, error: refuse(503, "No hay instantánea de ventanas disponible", { detail: why }) };
    }
  };
  let built: Served | undefined;
  const servePayload = (): Served => (built ??= buildPayload());

  const now = clockNow();
  /*
   * The free question is asked at most once a request, and only for a client the
   * free read throttle admits.
   *
   * Once: where the local proof put the question to its nonce store, the answer is
   * in, whether the allowance said no or the nonce had already bought a free read.
   * Asking again after verification would read the registry and both counters a
   * second time to hear the same no, and for a header replayed after its free read
   * it would hand the person's next free read to whoever holds the header, which is
   * the replay the nonce store exists to refuse. Admitted: past the throttle the
   * read goes the paid way, as it does on every other no. The throttle is asked
   * lazily, so a request that never reaches the question spends nothing of it.
   */
  let freeAnswered = false;
  let admitted: boolean | undefined;
  const freeMayBeAsked = (): boolean => !freeAnswered && (admitted ??= freeReadAdmitted(clientKeyOf(request), now));

  const freeAuthorization = header === undefined ? null : signedAuthorizationFrom(decodePaymentHeader(header));
  if (freeAuthorization !== null) {
    const signer = await signerOf(freeAuthorization);
    // Compared, never caught: recovery over a wrong domain or a wrong message
    // answers with a different, perfectly well formed address rather than raising.
    if (signer !== null && sameAddress(signer, freeAuthorization.from)) {
      const cfg = readConfig(process.env);
      const want = { payTo: cfg.payTo, network: cfg.network, value: ruledValue(cfg.price) };
      // A free read settles nothing, so the token never burns this nonce and the
      // same header stays presentable. Taking it here is what makes a free read
      // cost something; without a store there is no free path here at all, because
      // an unspendable nonce is a replay nobody can refuse.
      const nonces = nonceStoreFrom();
      if (freeReadRefusal(freeAuthorization, want, now) === null && nonces !== null && freeMayBeAsked()) {
        freeAnswered = true;
        const first = await nonces.take(freeAuthorization.nonce, signer, now).catch(() => false);
        if (first) {
          // Built before the allowance is asked, as on the verified path, so a
          // snapshot that cannot be read costs neither allowance.
          const free = servePayload();
          if (free.error !== null) return free.error;
          if (await takeFreeRead(signer, process.env, now)) {
            void nonces.forgetOlderThan(RETENTION_DAYS, now).catch(() => undefined);
            return NextResponse.json(free.payload, { headers: NO_STORE });
          }
        }
      }
    }
  }

  let server;
  try {
    server = await buildServer();
  } catch (err) {
    if (err instanceof PaymentMisconfigured) {
      // Fails closed. An endpoint that cannot charge does not become free.
      return refuse(503, "El cobro no está configurado, así que esta ruta no atiende");
    }
    // The facilitator was unreachable at startup. Also closed, and distinguished
    // from a rejection so an operator can tell an outage from an attack.
    return refuse(503, "El facilitador no está disponible");
  }

  const result = await server.processHTTPRequest({
    adapter: adapterFor(request),
    path: new URL(request.url).pathname,
    method: "GET",
    paymentHeader: header,
    routePattern: WINDOWS_ROUTE,
  });

  // The 402 challenge, or a rejected payment. Returned verbatim: the protocol
  // owns this response, including the empty object body that v2 specifies.
  if (result.type === "payment-error") {
    return NextResponse.json(result.response.body ?? {}, {
      status: result.response.status,
      headers: { ...result.response.headers, ...NO_STORE },
    });
  }

  // The work happens HERE, between verification and settlement, so that a failure
  // in it cannot be paid for. Nothing below this line settles unless it returns.
  const served = servePayload();
  if (served.error !== null) return served.error;
  const payload = served.payload;

  if (result.type === "no-payment-required") {
    return NextResponse.json(payload, { headers: NO_STORE });
  }

  // The allowance, and the reason it sits exactly here.
  //
  // The payer address comes out of the payload the client signed, which is client
  // supplied data. It is trustworthy at this line and nowhere above it, because
  // verification has happened and verification is a signature recovery against
  // that same address: a caller who wrote somebody else's address there never got
  // this far. Looking the human up before verifying would let anyone spend anyone
  // else's free reads simply by naming them.
  //
  // A free read is served through the same branch as a read nothing was owed for,
  // because that is what it is. The authorization is left alone and expires.
  //
  // Not asked again where the local proof already asked it on this request, and
  // not asked of a client the throttle has stopped admitting (see `freeMayBeAsked`).
  const authorization = authorizationFrom(result.paymentPayload);
  if (authorization && freeMayBeAsked() && (await takeFreeRead(authorization.from))) {
    return NextResponse.json(payload, { headers: NO_STORE });
  }

  const settled = await server.processSettlement(
    result.paymentPayload,
    result.paymentRequirements,
    result.declaredExtensions,
    { request: { adapter: adapterFor(request), path: new URL(request.url).pathname, method: "GET" } },
    undefined,
    result.beforeHandlerSettlement,
  );

  if (!settled.success) {
    // The content is withheld when settlement fails. Serving it anyway would make
    // the payment optional in practice, whatever the 402 said.
    //
    // The receipt goes back with it. Without those headers the caller sees a 402
    // that is neither a challenge nor a receipt, and cannot tell a refusal it should
    // stop on from one it should retry later. That distinction is the whole of what
    // a delegated agent needs in order to behave.
    return NextResponse.json(
      { error: "El pago no se liquidó", reason: settled.errorReason },
      { status: 402, headers: { ...settled.headers, ...NO_STORE } },
    );
  }

  // Written after the charge succeeded and never in a way that can change the
  // answer: the caller has paid and is owed the content, so losing the bookkeeping
  // is a smaller wrong than refusing them.
  if (authorization) {
    await recordSettlement({
      nonce: authorization.nonce,
      transactionHash: settled.transaction,
      payer: authorization.from,
      payTo: authorization.to,
      amount: authorization.value,
      network: settled.network,
      source: "route",
    });
  }

  return NextResponse.json(payload, { headers: { ...settled.headers, ...NO_STORE } });
}
