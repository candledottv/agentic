import { closeSync, constants, openSync } from "node:fs";
export type ApiKeyFileCode = "API_KEY_SOURCE_CONFLICT" | "API_KEY_FILE_UNSUPPORTED" | "API_KEY_FILE_UNREADABLE" | "API_KEY_FILE_INVALID";
/** Only fixed, local messages cross this boundary; filesystem errors and paths never do. */
export declare class ApiKeyFileError extends Error {
    readonly code: ApiKeyFileCode;
    constructor(code: ApiKeyFileCode, message: string);
}
export declare function hasApiKeyFile(env: Record<string, string | undefined>): boolean;
export declare function assertApiKeySources(env: Record<string, string | undefined>): void;
export declare const apiKeyFileIo: {
    platform: string;
    effectiveUid: () => number | undefined;
    constants: typeof constants;
    open: typeof openSync;
    stat: (fd: number) => import("fs").BigIntStats;
    read: (fd: number, buffer: Buffer, offset: number, length: number) => number;
    close: typeof closeSync;
};
export type ApiKeyFileIo = typeof apiKeyFileIo;
/** Synchronous and bounded (4 KiB) so existing synchronous MCP construction stays compatible.
 * Node/libuv opens descriptors close-on-exec. Never reopen the path after descriptor validation. */
export declare function readApiKeyFile(path: string, io?: ApiKeyFileIo): string;
/** Captures the original path/cwd and memoizes both success and failure in private memory. */
export declare function apiKeyFileSnapshot(env: Record<string, string | undefined>, load?: (path: string) => string | Promise<string>, cwd?: string): () => Promise<string | undefined>;
//# sourceMappingURL=api-key-file.d.ts.map