/**
 * Cross-origin redirect protection for credentialed requests (`x-api-key` and `Authorization`).
 *
 * Dependency-free leaf module shared by `CandleClient` and `createCandleDataClient`.
 */
export declare class CrossOriginRedirectError extends Error {
    readonly from: string;
    readonly to: string;
    constructor(from: string, to: string);
}
/**
 * Wraps fetch so a request that carries `x-api-key` or `Authorization` (including effective headers
 * on `Request` objects and `RequestInit` overrides) never follows a redirect off its own origin.
 *
 * Explicit `redirect: "error"` and `redirect: "manual"` modes are passed through untouched so
 * Candle Data's redirect refusal and manual signed-download flow keep their exact semantics.
 *
 * For default (`"follow"`) keyed requests, every hop goes out with `redirect: "manual"`: a
 * Location on the same origin is re-issued with the same headers (303, and 301/302 after POST,
 * continue as a body-less GET), and any other origin throws {@link CrossOriginRedirectError}
 * without a request being made to it. Requests without credentials pass through untouched.
 */
export declare function keyedRedirectGuard(doFetch: typeof fetch): typeof fetch;
//# sourceMappingURL=redirect-guard.d.ts.map