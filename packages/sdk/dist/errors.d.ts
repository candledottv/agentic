import type { WalletBusyDetails } from "./hood-tee";
/**
 * Structured errors for the Candle agent SDK.
 *
 * The Candle API's error contract (docs/headless-launch.md, Errors) is a structured envelope:
 * `{ success: false, error: { code, message, field?, retryable } }`. Every non-2xx response
 * that parses to that envelope throws a `CandleApiError` carrying the envelope's fields plus
 * the HTTP status. A non-2xx response that is NOT an envelope (a proxy error page, or one of
 * the legacy plain-shape endpoints like activity/report and the users routes) still throws
 * `CandleApiError`, with `code: "HTTP_" + status` and `retryable: false`, so callers always
 * catch one error type and always branch on `code`, never on `message`.
 *
 * The one-call write methods (`trade()`, `launch()`, `launchAsync()`, `selfLaunch()`,
 * `buildAtomicLaunch()`, `launchAtomic()`) also put the idempotency id they sent on every error
 * that leaves them after their first request went out: on `CandleApiError` and `JsonRpcError` as
 * extra fields, and on a `CandleOperationError` wrapped around anything else. `operationIds()`
 * reads it back from any of them. The typed outcome errors (`TradeLandedFeeLegError`,
 * `TradeLegOutcomeError`, `TradeLandedUnconfirmedError`, `SelfLaunchOutcomeError`) name the id
 * themselves and leave unwrapped.
 */
/**
 * The idempotency ids a one-call write method sent, as `operationIds()` reads them back from one
 * of its errors. The ids are not secrets and may be logged.
 */
export interface OperationIds {
    /** The id `trade()` sent. Pass it back as `clientTradeId` to replay; `getTradeJob()` reads its job. */
    clientTradeId?: string;
    /** The id a launch method sent. Pass it back as `clientLaunchId`; `getLaunchJob()` reads its job. */
    clientLaunchId?: string;
    /**
     * `launchAtomic()` only, once its build answered. Single-use and never resubmitted: it is here
     * for log correlation. The launch's identity is `clientLaunchId`.
     */
    bundleId?: string;
}
export interface CandleRoutingDetail {
    /** Open string vocabulary for compatibility with additive server reasons. */
    reason: string;
    adaptersAttempted?: string[];
    kyberAttempt?: string;
}
export interface SignedTradeLeg {
    leg: "approval" | "permit2Approval" | "trade" | "feeTransfer";
    hash?: string;
    nonce?: number;
    outcome: "landed" | "reverted" | "pending" | "lapsed" | "forwarding" | "unknown" | "refused";
}
export interface CandleErrorPayload {
    operationKind?: WalletBusyDetails["operationKind"];
    refId?: string;
    clearingCondition?: string;
    statusPath?: string;
    statusCommand?: string;
    legs?: SignedTradeLeg[];
    routing?: CandleRoutingDetail;
    discovery?: Record<string, unknown>;
    coverage?: unknown;
    uiHint?: string;
    docsPath?: string;
    code: string;
    message: string;
    field?: string;
    retryable?: boolean;
    /**
     * How far a trade got when the refusal was answered (`"executed"` / `"reverted"`). A trade that
     * is `"executed"` is on chain: do not build it again.
     */
    stage?: string;
    /** The transaction the refusal is about (the landed trade's hash or signature), when known. */
    signature?: string;
    /** A headless launch's mint, once the attempt has an identity. A retry must not launch another. */
    mint?: string;
    /** True when the server stored `signature` on the trade's row. */
    recorded?: boolean;
    /** A Hood fee refusal's payment details: raw units owed, the quote asset id, the treasury address. */
    feeRaw?: string;
    quoteAsset?: string;
    treasury?: string;
    /**
     * The named check behind a refusal whose `code` it shares with other causes. An open string.
     * On a repeat self-launch build: `prior_attempt_on_chain` (an earlier build of this
     * clientLaunchId landed: confirm it, do not build again), `prior_attempt_in_flight` (it can
     * still land: broadcast what was signed, or retry after `retryAfter`), `chain_read_failed`.
     */
    reason?: string;
    /**
     * BE-4292: on `reason: "presign_refused"`, the pre-sign check that fired (for example
     * `simulation_failed`, `fee_amount_mismatch`). Nothing was signed or sent.
     */
    refusal?: string;
    /**
     * BE-4292: the refusal's own sentence for why it fired, redacted by the server. For a
     * `simulation_failed` caused by price movement it says so and names `maxSlippageBps`.
     */
    detail?: string;
    /** Named cause of a pre-sign or preflight simulation refusal (e.g. `slippage_exceeded`). */
    refusalCause?: string;
    /** Compact serialized simulation error (`value.err` or reconstructed preflight error). */
    simulationError?: string;
    /** Redacted tail of program logs from a failed simulation. */
    programLogs?: string[];
    /** Epoch milliseconds after which a retryable refusal is worth retrying, when the server knows. */
    retryAfter?: number;
    /**
     * `INSUFFICIENT_OWNER_BALANCE` from a close-empty or a Solana bridge build: the wallet that
     * cannot pay, what it holds and what it needs, in the asset's base units (lamports for SOL).
     */
    shortfall?: {
        asset: string;
        heldRaw: string;
        neededRaw: string;
        amountRaw: string;
        networkFeeRaw: string;
        rentReserveRaw: string;
        walletAddress: string;
    };
    /**
     * The limit a refusal names, as the server names it. A perps `PERPS_UNAVAILABLE` names
     * `accountRiskWeight` (this account's own minute of risk calls) or `hyperliquidWeight` (Candle's
     * shared minute of Hyperliquid reads).
     */
    limit?: string;
    /** Milliseconds from the answer until a retryable refusal is worth retrying, when the server knows. */
    retryAfterMs?: number;
    /** The operation a sequenced Hood refusal is about. */
    operationId?: string;
    /** BE-3072: confirmed legs, in order. Never an empty-list proof that nothing landed. */
    landedLegs?: Array<{
        kind: string;
        hash: string;
    }>;
    /** BE-3072: exact per-leg evidence; `outcome` is landed, reverted, not_sent or uncertain. */
    legEvidence?: HoodLegEvidence[];
    /** `pending`: a known chain fact has not yet converged into the operation record. */
    reconciliation?: "complete" | "pending";
    /** True while the wallet is held by an unresolved or unrecorded leg. */
    recoveryRequired?: boolean;
    /** `read_status`: read the job status. Never a signal to resubmit or build a new trade. */
    safeAction?: "read_status" | "continue_original" | "none";
    /** Milliseconds to wait before the next status read. Guidance for reads only. */
    pollAfterMs?: number;
    legIndex?: number;
    legKind?: string;
    /** The job kind to read status with (`trade` for a Hood trade). */
    statusKind?: string;
}
/** One attempted Hood leg's exact evidence (BE-3072). No signed bytes, ever. */
export interface HoodLegEvidence {
    legIndex: number;
    kind: string;
    outcome: "landed" | "reverted" | "not_sent" | "uncertain";
    hash?: string;
    chainId: number;
    sender: string;
    nonce?: number;
    reason?: string;
    receipt?: {
        hash: string;
        blockHash: string;
        blockNumber: string;
        status: "success" | "reverted";
    };
}
/**
 * The codes a TEE bridge between Solana and Hood adds (Ember Phase 4c). `code` stays an open
 * string; these are named so a caller can branch on them without spelling them.
 *
 * - `BRIDGE_DESTINATION_MISSING` (400): this key has no eligible TEE wallet on the other chain, or
 *   more than one and no `toWalletId`. Promote one onto the key, or name it.
 * - `RELAY_STEP_REFUSED` (502): Relay answered with a deposit Candle will not sign. Nothing was
 *   stamped; a later quote may pass.
 * - `BRIDGE_IN_FLIGHT` (409, or 503 when the state could not be read): a bridge into or out of
 *   the wallet is still open inside its two hours, so the sweep is not recorded. Retry once
 *   `GET /api/v1/agent/swap/jobs/{clientTradeId}` shows it closed or the two hours pass.
 */
export declare const BRIDGE_ERROR_CODES: readonly ["BRIDGE_DESTINATION_MISSING", "RELAY_STEP_REFUSED", "BRIDGE_IN_FLIGHT"];
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];
/**
 * BE-2948 (owner confirm, spec 2026-11-09-owner-confirm-device-token-design.md 5.1): the codes a device-token
 * owner step and its confirm routes answer. The SDK's own requests use agent keys and never see them; they
 * are exported for anyone calling the owner routes with a `cndl_dvc_` device token.
 *
 * - `OWNER_CONFIRM_REQUIRED` (403, retryable): the step widens authority and needs the owner's browser
 *   approval; nothing changed. `error.ownerConfirm` is an {@link OwnerConfirmDetail}. After approval, resend
 *   the identical request with the `Candle-Owner-Confirm: <confirmId>` header.
 * - `OWNER_CONFIRM_NOT_FOUND` (404) and `OWNER_CONFIRM_EXPIRED` (400): the confirm routes' refusals.
 */
export declare const OWNER_CONFIRM_ERROR_CODES: readonly ["OWNER_CONFIRM_REQUIRED", "OWNER_CONFIRM_NOT_FOUND", "OWNER_CONFIRM_EXPIRED"];
export type OwnerConfirmErrorCode = (typeof OWNER_CONFIRM_ERROR_CODES)[number];
/** What `error.ownerConfirm` carries on `403 OWNER_CONFIRM_REQUIRED`. */
export interface OwnerConfirmDetail {
    /** 32 random bytes, base64url: poll `POST /api/v1/agent/device/confirm/status` and redeem with it. A secret. */
    confirmId: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    /** Seconds from creation (300); approving does not extend it. */
    expiresIn: number;
    /** Seconds between polls. */
    interval: number;
    step: string;
    /** Built by the server from the parsed request, never caller text. */
    summary: string;
    /**
     * BE-3296: the account the request was made as ({ wallet, displayName }), so a terminal can name
     * it in its approval prompt. `displayName` is null when the account row carries no username;
     * absent entirely from an older API.
     */
    account?: {
        wallet: string;
        displayName: string | null;
    };
    reason: "required" | "grant_pending" | "grant_denied" | "grant_expired" | "grant_consumed" | "grant_mismatch" | "grant_unknown";
}
/** The response header carrying the API's per-request id (BE-4297). */
export declare const REQUEST_ID_HEADER = "x-candle-request-id";
/** Reads the request id off a response's headers, when the API sent one. */
export declare function requestIdOf(res: {
    headers?: {
        get?: (name: string) => string | null;
    };
}): string | undefined;
export declare class CandleApiError extends Error {
    /**
     * BE-4297: the API's `X-Candle-Request-Id` for the response that produced this error. Quote it when
     * reporting a failed call; it finds the exact log line. Absent from an older API or a proxy page.
     */
    readonly requestId?: string;
    readonly legs?: SignedTradeLeg[];
    /** The envelope's `error.code`, or `"HTTP_" + status` for non-envelope responses. */
    readonly code: string;
    /** HTTP status of the response that produced this error. */
    readonly status: number;
    /** The envelope's retryability hint; always false for non-envelope responses. */
    readonly retryable: boolean;
    /** Present only for field-level validation errors. */
    readonly field?: string;
    readonly routing?: CandleRoutingDetail;
    readonly discovery?: Record<string, unknown>;
    readonly coverage?: unknown;
    readonly uiHint?: string;
    readonly docsPath?: string;
    /** See `CandleErrorPayload.stage`. Present when the server says how far the trade got. */
    readonly stage?: string;
    /** See `CandleErrorPayload.signature`. */
    readonly signature?: string;
    /** See `CandleErrorPayload.mint`. */
    readonly mint?: string;
    readonly recorded?: boolean;
    readonly feeRaw?: string;
    readonly quoteAsset?: string;
    readonly treasury?: string;
    /** See `CandleErrorPayload.reason`. */
    readonly reason?: string;
    /** See `CandleErrorPayload.refusal`. */
    readonly refusal?: string;
    /** See `CandleErrorPayload.detail`. */
    readonly detail?: string;
    /** See `CandleErrorPayload.refusalCause`. */
    readonly refusalCause?: string;
    /** See `CandleErrorPayload.simulationError`. */
    readonly simulationError?: string;
    /** See `CandleErrorPayload.programLogs`. */
    readonly programLogs?: string[];
    /** See `CandleErrorPayload.retryAfter`. */
    readonly retryAfter?: number;
    /** See `CandleErrorPayload.shortfall`. */
    readonly shortfall?: CandleErrorPayload["shortfall"];
    /** See `CandleErrorPayload.limit`. */
    readonly limit?: string;
    /** See `CandleErrorPayload.retryAfterMs`. */
    readonly retryAfterMs?: number;
    /** BE-3072 recovery evidence; see `CandleErrorPayload`. Present only when the server sent it. */
    readonly operationKind?: WalletBusyDetails["operationKind"];
    readonly refId?: string;
    readonly clearingCondition?: string;
    readonly statusPath?: string;
    readonly statusCommand?: string;
    readonly operationId?: string;
    readonly landedLegs?: Array<{
        kind: string;
        hash: string;
    }>;
    readonly legEvidence?: HoodLegEvidence[];
    readonly reconciliation?: "complete" | "pending";
    readonly recoveryRequired?: boolean;
    readonly safeAction?: "read_status" | "continue_original" | "none";
    readonly pollAfterMs?: number;
    readonly legIndex?: number;
    readonly legKind?: string;
    readonly statusKind?: string;
    /**
     * The idempotency id of the one-call method this error left (see `OperationIds`). Set by the
     * SDK from the request it sent, never read from the server envelope, and absent on an error
     * from any other method.
     */
    readonly clientTradeId?: string;
    /** See `clientTradeId` above: the launch methods' id. */
    readonly clientLaunchId?: string;
    /** See `OperationIds.bundleId`. */
    readonly bundleId?: string;
    constructor(args: CandleErrorPayload & {
        status: number;
        retryable: boolean;
        requestId?: string;
    });
}
/**
 * Thrown by `trade()` on Hood when the trade leg landed and the fee leg then failed or its
 * outcome is unknown. The trade is on chain, so rebuilding it would be a SECOND trade.
 *
 * `feeOutcome` says which recovery is safe:
 * - `not-broadcast` / `reverted`: the fee was not sent, or its receipt reverted. Pay the fee,
 *   then `confirmTrade({ clientTradeId, tradeTxHash, feeTxHash })` with the new payment.
 * - `unknown`: the broadcast or the receipt read did not say whether the fee landed. `feeTxHash`
 *   is that payment once it is known. Do not pay again. Re-confirm this clientTradeId with that
 *   same hash.
 */
/** A Hood leg failed after this call acquired at least one transaction hash. */
export declare class TradeLegOutcomeError extends Error {
    readonly clientTradeId: string;
    readonly leg: SignedTradeLeg["leg"];
    readonly outcome: "not-broadcast" | "reverted" | "unknown";
    readonly txHash?: string;
    readonly landedLegs: Array<{
        leg: SignedTradeLeg["leg"];
        txHash: string;
    }>;
    readonly cause: unknown;
    constructor(args: {
        clientTradeId: string;
        leg: SignedTradeLeg["leg"];
        outcome: "not-broadcast" | "reverted" | "unknown";
        txHash?: string;
        landedLegs: Array<{
            leg: SignedTradeLeg["leg"];
            txHash: string;
        }>;
        cause: unknown;
    });
}
/** All Hood legs landed, but the confirmation response was refused or lost. */
export declare class TradeLandedUnconfirmedError extends Error {
    readonly clientTradeId: string;
    readonly tradeTxHash: string;
    readonly feeTxHash?: string;
    readonly stage: "executed";
    readonly cause: unknown;
    constructor(args: {
        clientTradeId: string;
        tradeTxHash: string;
        feeTxHash?: string;
        cause: unknown;
    });
}
export declare class TradeLandedFeeLegError extends Error {
    readonly clientTradeId: string;
    readonly tradeTxHash: string;
    /** Set once the fee transaction hash is known, including when its broadcast or receipt is unknown. */
    readonly feeTxHash?: string;
    readonly feeOutcome: "not-broadcast" | "reverted" | "unknown";
    readonly stage: "executed";
    constructor(args: {
        clientTradeId: string;
        tradeTxHash: string;
        cause: unknown;
        feeOutcome: "not-broadcast" | "reverted" | "unknown";
        feeTxHash?: string;
    });
}
/** What `SelfLaunchOutcomeError` knows about the Hood fee transfer. See the class doc. */
export type SelfLaunchFeeOutcome = "not-required" | "not-broadcast" | "reverted" | "unknown" | "landed";
/**
 * `SelfLaunchOutcomeError`'s constructor arguments. A fee-transfer failure never claims the fee
 * landed, and a confirm failure names the landed fee hash or says the build had no fee leg.
 */
export type SelfLaunchOutcomeErrorArgs = {
    clientLaunchId: string;
    createCurveTxHash: string;
    cause: unknown;
} & ({
    step: "feeTransfer";
    feeOutcome: "not-broadcast" | "reverted" | "unknown";
    feeTxHash?: string;
} | {
    step: "confirm";
    feeOutcome: "landed";
    feeTxHash: string;
} | {
    step: "confirm";
    feeOutcome: "not-required";
});
/**
 * Thrown by `selfLaunch()` on Hood when the create-curve transaction was mined successfully and
 * the fee transfer or the confirm call then failed. The curve exists, so a second `selfLaunch()`
 * or `buildSelfLaunch()` for this attempt, under the same id or a new one, can create a SECOND
 * curve. Persist `clientLaunchId`, `createCurveTxHash` and `feeTxHash` before recovering.
 *
 * `stage: "executed"` means the create-curve transaction succeeded. It does not say Candle
 * recorded the launch or collected a fee: on `step: "confirm"` the answer may have been lost
 * after the launch was booked, so read `getLaunchJob(clientLaunchId)` first.
 *
 * `step` and `feeOutcome` say which recovery is safe:
 * - `confirm` with `landed` (the fee paid, `feeTxHash` is its hash) or `not-required` (the build
 *   had no fee leg, `feeTxHash` is absent): once the job read and `cause` allow it, call
 *   `confirmSelfLaunch({ clientLaunchId, signature: createCurveTxHash, feeTxHash? })` with these
 *   same hashes. Nothing is signed or sent.
 * - `feeTransfer` with `unknown`: the broadcast or the receipt read did not say whether the fee
 *   paid. Do not pay again. Check `feeTxHash` and the payer's history, then confirm with that
 *   same hash once the fee is verified.
 * - `feeTransfer` with `not-broadcast` or `reverted`: the fee did not pay. Complete only the
 *   missing fee with the original build's treasury, quote asset and raw amount, then confirm with
 *   the create-curve hash and the successful fee hash.
 *
 * `feeTxHash` is every fee hash this call learned, including a refused or reverted one. A hash
 * alone does not prove payment. There is no `retryable` field: the original error is `cause`,
 * untouched, with its own `code`, `status`, `retryable` and `reason` when it is a
 * `CandleApiError`.
 */
export declare class SelfLaunchOutcomeError extends Error {
    readonly name: "SelfLaunchOutcomeError";
    readonly chain: "hood";
    readonly clientLaunchId: string;
    /** The successfully mined create-curve transaction. */
    readonly createCurveTxHash: string;
    readonly stage: "executed";
    /** The step that failed after the curve landed. */
    readonly step: "feeTransfer" | "confirm";
    readonly feeOutcome: SelfLaunchFeeOutcome;
    /**
     * Set whenever a fee hash is known, whatever `feeOutcome` says about it. Declared, not
     * initialized: with no known hash the property is absent, not `undefined`.
     */
    readonly feeTxHash?: string;
    /** The value the failed step originally threw or was rejected with. */
    readonly cause: unknown;
    constructor(args: SelfLaunchOutcomeErrorArgs);
}
/**
 * Structured error thrown by the SDK's internal `jsonRpcCall()`/`jsonRpcCallRaw()` (client.ts)
 * when a Solana or EVM JSON-RPC endpoint responds with a JSON-RPC `error` envelope. Unlike a
 * plain `Error`, this carries the RPC error's numeric `code` and its `data` field intact -- for a
 * Solana `-32002` "Transaction simulation failed", `data` is typically `{ err, logs }`, naming
 * the actual on-chain failure (e.g. `err: "BlockhashNotFound"`) that the top-level `message`
 * alone does not surface. `broadcastSignedTransaction()` lets this propagate unchanged, and the
 * `selfLaunch()` inspects `.data.err` to decide whether a failed broadcast is a blockhash expiry
 * worth rebuilding and retrying. `trade()` no longer does: it hands broadcast to the server and
 * has no client-side rebuild loop, so nothing there reads this field. (This sentence used to
 * name both; corrected 2026-08-27 after an integrator found the pair of claims disagreed.)
 */
/**
 * The shape a Solana JSON-RPC error's `data` takes for a failed simulation or send.
 *
 * `JsonRpcError.data` stays `unknown`, deliberately: it is a third party's field and a different
 * endpoint may answer with anything. But the doc above has always told callers what to expect,
 * so the type is exported rather than left for each integration to hand-roll -- pair it with
 * `isSolanaRpcErrorData` instead of asserting.
 *
 * `logs` is the FULL array, untruncated. The preview inside `JsonRpcError.message` is three
 * lines from the tail; anything doing real diagnosis should read this.
 */
export interface SolanaRpcErrorData {
    /** The on-chain failure, e.g. `"BlockhashNotFound"` or `{ InstructionError: [3, ...] }`. */
    err: unknown;
    logs: string[];
}
/**
 * Whether a `JsonRpcError.data` carries the Solana `{ err, logs }` shape.
 *
 * Checks `logs` is an array of strings rather than trusting the key's presence, because that is
 * the field callers iterate and a non-array there would throw at the call site instead of here.
 */
export declare function isSolanaRpcErrorData(data: unknown): data is SolanaRpcErrorData;
export declare class JsonRpcError extends Error {
    /** The JSON-RPC error's numeric code, e.g. -32002. */
    readonly code: number;
    /** The JSON-RPC error's `data` field, verbatim. Solana: typically `{ err, logs }`. */
    readonly data: unknown;
    /**
     * The idempotency id of the one-call method this error left (see `OperationIds`). Set by the
     * SDK; absent when the error came from `broadcastSignedTransaction()` called directly.
     */
    readonly clientTradeId?: string;
    /** See `clientTradeId` above: the launch methods' id. */
    readonly clientLaunchId?: string;
    /** See `OperationIds.bundleId`. */
    readonly bundleId?: string;
    constructor(args: {
        code: number;
        message: string;
        data?: unknown;
    });
}
/**
 * Which of the two recovery messages a `CandleOperationError` carries. Chosen by the flow the
 * method was running, never by the stage it failed at, because agent callers act on the text.
 *
 * - `server-executed`: Candle broadcasts (`trade({ from: "main" })`, `launch()`, `launchAsync()`,
 *   `buildAtomicLaunch()`, `launchAtomic()`). A same-id call is a replay.
 * - `caller-broadcast`: the caller signs and broadcasts (`selfLaunch()`, `trade()` with a linked
 *   payer). A same-id call can sign and broadcast a second transaction (BE-1126), so the message
 *   never says to retry with the id.
 */
export type OperationFlow = "server-executed" | "caller-broadcast";
/**
 * Thrown by a one-call write method (`trade()`, `launch()`, `launchAsync()`, `selfLaunch()`,
 * `buildAtomicLaunch()`, `launchAtomic()`) when it fails, after its first request was sent, with
 * anything that is not already a `CandleApiError`, `JsonRpcError` or one of the typed outcome
 * errors (`TradeLandedFeeLegError`, `TradeLegOutcomeError`, `TradeLandedUnconfirmedError`,
 * `SelfLaunchOutcomeError`): a rejected `fetch` (a lost response, a proxy timeout, a socket reset), a 2xx body that is not
 * JSON, a plain `Error` from one of the method's own steps, or a thrown value that is not an
 * `Error`. The original is `cause`, untouched.
 *
 * The request may or may not have reached Candle, so this error carries the idempotency id the
 * method sent: without it the only retry is a call with a new id, which is a second trade or
 * launch. `message` starts with the original message, then names the id and says what to do with
 * it. It has two forms (see `OperationFlow`): a server-executed flow says to read the job or
 * retry with the same id; `selfLaunch()` and a linked `trade()` say to read the job and check the
 * wallet's recent transactions first, because a same-id call there can broadcast again.
 *
 * An error is wrapped once, at the outermost method, so `cause` is never a `CandleOperationError`.
 */
export declare class CandleOperationError extends Error {
    /** See `OperationIds.clientTradeId`. */
    readonly clientTradeId?: string;
    /** See `OperationIds.clientLaunchId`. */
    readonly clientLaunchId?: string;
    /** See `OperationIds.bundleId`. */
    readonly bundleId?: string;
    /** The value the method originally threw or was rejected with. */
    readonly cause: unknown;
    constructor(args: {
        cause: unknown;
        ids: OperationIds;
        flow: OperationFlow;
    });
}
/**
 * The idempotency ids on an error from a one-call write method, so a `catch (error: unknown)`
 * block needs no cast: `{ clientTradeId?, clientLaunchId?, bundleId? }` from a `CandleApiError`,
 * `JsonRpcError`, `TradeLandedFeeLegError`, `TradeLegOutcomeError`, `TradeLandedUnconfirmedError`,
 * `SelfLaunchOutcomeError` or `CandleOperationError`, and `{}` from anything else.
 *
 * `{}` means nothing was sent (a missing API key, for example), so there is nothing to replay.
 */
export declare function operationIds(error: unknown): OperationIds;
/**
 * SDK-internal (client.ts), not exported from the package root: the error a one-call method
 * throws for `error`, carrying `ids`. A `CandleApiError` or `JsonRpcError` is the SAME object
 * with the ids set on it as own, enumerable properties. A `TradeLandedFeeLegError` already names
 * its `clientTradeId` and passes through, as do the other typed outcome errors, among them
 * `SelfLaunchOutcomeError` with its `clientLaunchId`. Anything else is wrapped in a
 * `CandleOperationError`.
 */
export declare function withOperationIds(error: unknown, ids: OperationIds, flow: OperationFlow): unknown;
/** Builds the `CandleApiError` for a non-2xx response body (envelope-aware, see module doc). */
export declare function candleApiErrorFromResponse(status: number, bodyText: string, requestId?: string): CandleApiError;
//# sourceMappingURL=errors.d.ts.map