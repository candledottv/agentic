import { createRequire } from "node:module";
var __defProp = Object.defineProperty;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};
var __esm = (fn, res) => () => (fn && (res = fn(fn = 0)), res);
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// src/api-key-file.ts
var exports_api_key_file = {};
__export(exports_api_key_file, {
  ApiKeyFileError: () => ApiKeyFileError,
  apiKeyFileIo: () => apiKeyFileIo,
  apiKeyFileSnapshot: () => apiKeyFileSnapshot,
  assertApiKeySources: () => assertApiKeySources,
  hasApiKeyFile: () => hasApiKeyFile,
  readApiKeyFile: () => readApiKeyFile
});
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
function hasApiKeyFile(env) {
  return Boolean(env.CANDLE_API_KEY_FILE?.trim());
}
function assertApiKeySources(env) {
  if (hasApiKeyFile(env) && (env.CANDLE_API_KEY?.trim() || env.CANDLE_AGENT_API_KEY?.trim())) {
    throw new ApiKeyFileError("API_KEY_SOURCE_CONFLICT", "CANDLE_API_KEY_FILE conflicts with CANDLE_API_KEY or CANDLE_AGENT_API_KEY. Unset the raw sources or unset CANDLE_API_KEY_FILE.");
  }
}
function requireDescriptorMetadata(stat) {
  if ([stat.uid, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].some((value) => typeof value !== "bigint")) {
    throw new ApiKeyFileError("API_KEY_FILE_UNSUPPORTED", "CANDLE_API_KEY_FILE requires POSIX descriptor metadata. Use an existing credential source or a supported host.");
  }
}
function invalid(rule) {
  throw new ApiKeyFileError("API_KEY_FILE_INVALID", `CANDLE_API_KEY_FILE ${rule}. Fix the file locally.`);
}
function readApiKeyFile(path, io = apiKeyFileIo) {
  let fd;
  let key = "";
  let failure;
  try {
    const uid = io.effectiveUid();
    if (!["linux", "darwin"].includes(io.platform) || uid === undefined || !io.constants.O_NOFOLLOW || !io.constants.O_NONBLOCK || !io.open || !io.stat || !io.read || !io.close) {
      throw new ApiKeyFileError("API_KEY_FILE_UNSUPPORTED", "CANDLE_API_KEY_FILE requires Linux or macOS with POSIX descriptor checks. Use an existing credential source or a supported host.");
    }
    fd = io.open(path, io.constants.O_RDONLY | io.constants.O_NOFOLLOW | io.constants.O_NONBLOCK);
    const before = io.stat(fd);
    requireDescriptorMetadata(before);
    const mode = Number(before.mode & 0o7777n);
    if (!before.isFile() || before.uid !== BigInt(uid) || mode !== 256 && mode !== 384) {
      invalid("must be a regular file owned by the effective user with mode 0400 or 0600");
    }
    if (before.size > 4096n)
      invalid("must be at most 4096 bytes");
    const bytes = Buffer.alloc(4097);
    let count = 0;
    while (count < bytes.length) {
      const read = io.read(fd, bytes, count, bytes.length - count);
      if (read === 0)
        break;
      count += read;
    }
    const after = io.stat(fd);
    requireDescriptorMetadata(after);
    if (!after.isFile() || count > 4096 || BigInt(count) !== before.size || before.uid !== after.uid || before.mode !== after.mode || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      invalid("must remain unchanged while being read");
    let end = count;
    if (bytes[end - 1] === 10) {
      end--;
      if (bytes[end - 1] === 13)
        end--;
    }
    if (end === 0)
      invalid("must contain one nonempty printable ASCII token, optionally followed by LF or CRLF");
    for (let i = 0;i < end; i++) {
      const byte = bytes[i] ?? 0;
      if (byte < 33 || byte > 126)
        invalid("must contain one nonempty printable ASCII token, optionally followed by LF or CRLF");
    }
    key = bytes.subarray(0, end).toString("ascii");
  } catch (error) {
    const code = error?.code;
    failure = error instanceof ApiKeyFileError ? error : code === "ELOOP" ? new ApiKeyFileError("API_KEY_FILE_INVALID", "CANDLE_API_KEY_FILE must not be a final-component symlink. Fix the file locally.") : ["ENOSYS", "ENOTSUP"].includes(String(code)) ? new ApiKeyFileError("API_KEY_FILE_UNSUPPORTED", "CANDLE_API_KEY_FILE requires POSIX descriptor checks. Use an existing credential source or a supported host.") : new ApiKeyFileError("API_KEY_FILE_UNREADABLE", "Cannot read CANDLE_API_KEY_FILE. Check the configured path and access.");
  } finally {
    if (fd !== undefined) {
      try {
        io.close(fd);
      } catch {
        failure ??= new ApiKeyFileError("API_KEY_FILE_UNREADABLE", "Cannot close CANDLE_API_KEY_FILE. Check local file access.");
      }
    }
  }
  if (failure)
    throw failure;
  return key;
}
function apiKeyFileSnapshot(env, load = readApiKeyFile, cwd = process.cwd()) {
  env = { ...env };
  const selected = hasApiKeyFile(env);
  const path = selected ? resolve(cwd, env.CANDLE_API_KEY_FILE ?? "") : undefined;
  let result;
  return () => {
    result ??= Promise.resolve().then(async () => {
      assertApiKeySources(env);
      if (path === undefined)
        return;
      try {
        return await load(path);
      } catch (error) {
        if (error instanceof ApiKeyFileError)
          throw error;
        throw new ApiKeyFileError("API_KEY_FILE_UNREADABLE", "Cannot read CANDLE_API_KEY_FILE. Check the configured path and access.");
      }
    });
    return result;
  };
}
var ApiKeyFileError, apiKeyFileIo;
var init_api_key_file = __esm(() => {
  ApiKeyFileError = class ApiKeyFileError extends Error {
    code;
    constructor(code, message) {
      super(message);
      this.code = code;
      this.name = "ApiKeyFileError";
    }
  };
  apiKeyFileIo = {
    platform: process.platform,
    effectiveUid: () => process.geteuid?.(),
    constants,
    open: openSync,
    stat: (fd) => fstatSync(fd, { bigint: true }),
    read: (fd, buffer, offset, length) => readSync(fd, buffer, offset, length, null),
    close: closeSync
  };
});

// src/agent-requests.ts
class AgentRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = "AgentRequestError";
  }
}
var enc = encodeURIComponent;
function query(pairs) {
  const params = new URLSearchParams;
  for (const [name, value] of pairs)
    if (value !== undefined)
      params.set(name, String(value));
  return params.size > 0 ? `?${params}` : "";
}
function newLpTradeId() {
  return `lp-${crypto.randomUUID()}`;
}
function newTransferId() {
  return `transfer-${crypto.randomUUID()}`;
}
function newOrderId() {
  return `order-${crypto.randomUUID()}`;
}
function newCloseEmptyId() {
  return `close-${crypto.randomUUID()}`;
}
var LP_DEFAULT_SLIPPAGE_BPS = 100;
var LP_DEFAULT_PERCENT = 100;
function lpPoolsRequest(token, page = 1) {
  return { method: "GET", path: `/api/v1/agent/lp/pools/${enc(token)}?page=${page}` };
}
function lpPositionsRequest(wallet = "embedded") {
  return {
    method: "GET",
    path: wallet === "embedded" ? "/api/v1/agent/lp/positions?wallet=embedded" : `/api/v1/agent/lp/positions?linkedWalletId=${enc(wallet.linkedWalletId)}`
  };
}
function lpAddRequest(input) {
  return {
    method: "POST",
    path: "/api/v1/agent/lp/add",
    body: {
      clientTradeId: input.clientTradeId,
      pool: input.pool,
      token: input.token,
      amountRaw: input.amountRaw,
      slippageBps: input.slippageBps ?? LP_DEFAULT_SLIPPAGE_BPS,
      ...input.position !== undefined ? { position: input.position } : {}
    }
  };
}
function lpRemoveRequest(input) {
  return {
    method: "POST",
    path: "/api/v1/agent/lp/remove",
    body: {
      clientTradeId: input.clientTradeId,
      position: input.position,
      percent: input.percent ?? LP_DEFAULT_PERCENT,
      slippageBps: input.slippageBps ?? LP_DEFAULT_SLIPPAGE_BPS
    }
  };
}
function lpClaimRequest(input) {
  return {
    method: "POST",
    path: "/api/v1/agent/lp/claim",
    body: {
      clientTradeId: input.clientTradeId,
      position: input.position,
      ...input.slippageBps !== undefined ? { slippageBps: input.slippageBps } : {}
    }
  };
}
function lpOperationRequest(clientTradeId) {
  return { method: "GET", path: `/api/v1/agent/lp/operations/${enc(clientTradeId)}` };
}
function transferRequest(input) {
  if (input.asset === undefined === (input.mint === undefined))
    throw new AgentRequestError("Pass exactly one of asset and mint. Nothing was sent.");
  return {
    method: "POST",
    path: "/api/v1/agent/transfer",
    body: {
      chain: input.chain,
      ...input.asset !== undefined ? { asset: input.asset } : { mint: input.mint },
      amountRaw: input.amountRaw,
      to: input.to,
      clientTransferId: input.clientTransferId
    }
  };
}
function transferStatusRequest(clientTransferId) {
  return { method: "GET", path: `/api/v1/agent/transfer/${enc(clientTransferId)}` };
}
function withdrawalAddressesRequest() {
  return { method: "GET", path: "/api/v1/agent/withdrawal-addresses" };
}
function closeEmptyPreviewRequest(keep = []) {
  return { method: "POST", path: "/api/v1/agent/wallets/embedded/close-empty/preview", body: { keep: [...keep] } };
}
function closeEmptyRequest(input) {
  return {
    method: "POST",
    path: "/api/v1/agent/wallets/embedded/close-empty",
    body: { clientTradeId: input.clientTradeId, keep: [...input.keep ?? []], accounts: [...input.accounts] }
  };
}
function closeEmptyJobRequest(clientTradeId) {
  return { method: "GET", path: `/api/v1/agent/wallets/embedded/close-empty/jobs/${enc(clientTradeId)}` };
}
function placeLimitOrderRequest(input) {
  const payer = input.payer ?? { type: "main" };
  return {
    method: "POST",
    path: "/api/v1/trade/agent/orders",
    body: {
      clientOrderId: input.clientOrderId,
      ...payer.type === "main" ? { payer: { type: "main" } } : { linkedWalletId: payer.linkedWalletId },
      mint: input.mint,
      side: input.side,
      amountRaw: input.amountRaw,
      ...input.amountDecimals !== undefined ? { amountDecimals: input.amountDecimals } : {},
      ...input.trigger !== undefined ? { trigger: input.trigger } : {},
      ...input.targetPrice !== undefined ? { targetPrice: input.targetPrice } : {},
      ...input.trailBps !== undefined ? { trailBps: input.trailBps } : {},
      expiresAt: input.expiresAt,
      ...input.maxSlippageBps !== undefined ? { maxSlippageBps: input.maxSlippageBps } : {},
      ...input.quoteAsset !== undefined ? { quoteAsset: input.quoteAsset } : {},
      ...input.hide === true ? { hide: true } : {}
    }
  };
}
function listLimitOrdersRequest(opts = {}) {
  return {
    method: "GET",
    path: `/api/v1/trade/agent/orders${query([
      ["status", opts.status],
      ["limit", opts.limit]
    ])}`
  };
}
function cancelLimitOrderRequest(clientOrderId) {
  return { method: "DELETE", path: `/api/v1/trade/agent/orders/${enc(clientOrderId)}` };
}
function fillLimitOrderRequest(clientOrderId, clientTradeId) {
  return {
    method: "POST",
    path: `/api/v1/trade/agent/orders/${enc(clientOrderId)}/fill`,
    body: { clientTradeId }
  };
}
function priceHistoryRequest(input) {
  return {
    method: "GET",
    path: `/api/v1/markets/${enc(input.chain ?? "solana")}/${enc(input.mint)}/candles${query([
      ["interval", input.interval],
      ["limit", input.limit],
      ["to", input.to]
    ])}`
  };
}
function forensicsRequest(chain, mint) {
  return { method: "GET", path: `/api/v1/markets/${enc(chain)}/${enc(mint)}/forensics` };
}
function copycatsRequest(input = {}) {
  return {
    method: "GET",
    path: `/api/v1/markets/vamp-candidates${query([
      ["limit", input.limit],
      ["minCopies24h", input.minCopies24h],
      ["stage", input.stage]
    ])}`
  };
}
function findTokenRequest(text, limit) {
  if (text.trim().length < 2)
    throw new AgentRequestError("Search text must be at least 2 characters.");
  return {
    method: "GET",
    path: `/api/v1/search${query([
      ["q", text],
      ["limit", limit]
    ])}`
  };
}

// src/index.ts
init_api_key_file();

// src/version.ts
var SDK_VERSION = "0.6.88";

// src/auth.ts
var AUTH_DEFAULT_API_URL = "https://api.alpha.candle.tv";
var CLI_KEYCHAIN_SERVICE = "tv.candle.cli";
var KEYCHAIN_READ_TIMEOUT_MS = 2000;
var MAX_DEVICE_CLIENT_NAME_LENGTH = 64;
var DEVICE_CODE_PATH = "/api/v1/agent/device/code";
var DEVICE_TOKEN_PATH = "/api/v1/agent/device/token";
var VALID_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
var UNSAFE_KEYCHAIN_REF_RE = /["\\\n\r]/;
var DEVICE_BRAND_WORDS = ["candle", "security", "support", "official"];

class CandleAuthError extends Error {
  code;
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
    this.name = "CandleAuthError";
  }
}

class ProfileFleetOnlyError extends Error {
  profile;
  code = "ACCOUNTS_FLEET_RUNNER_REQUIRED";
  constructor(profile) {
    super(`Profile ${profile} is a public fleet record. Its credentials may be read only by the reviewed fleet runner under the runner lock and custody guards.`);
    this.profile = profile;
    this.name = "ProfileFleetOnlyError";
  }
}
function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost"))
    return true;
  if (host === "::1" || host === "[::1]")
    return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}
function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(".") && !host.includes(":"))
    return true;
  if (/\.(local|internal|home\.arpa)$/.test(host))
    return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host))
    return true;
  return /^fe[89ab][0-9a-f]:/.test(host);
}
function assertAuthTransportSecurity(apiUrl, allowInsecureHttp = false) {
  let parsed;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new CandleAuthError("INSECURE_API_URL", `apiUrl is not a valid URL: ${JSON.stringify(apiUrl)}`);
  }
  if (parsed.protocol === "https:")
    return apiUrl.trim().replace(/\/+$/, "");
  if (parsed.protocol !== "http:") {
    throw new CandleAuthError("INSECURE_API_URL", `apiUrl must use http or https, got ${parsed.protocol.replace(":", "")}`);
  }
  if (isLoopbackHost(parsed.hostname))
    return apiUrl.trim().replace(/\/+$/, "");
  if (allowInsecureHttp && isPrivateHost(parsed.hostname))
    return apiUrl.trim().replace(/\/+$/, "");
  throw new CandleAuthError("INSECURE_API_URL", `Refusing to send credentials in the clear to ${parsed.origin}. Use https://.` + (isPrivateHost(parsed.hostname) ? " Pass allowInsecureHttp: true if this really is a trusted local endpoint." : " allowInsecureHttp covers private networks only, and this is a public address."));
}
function foldForBrandCheck(raw) {
  const map = {
    "0": "o",
    "1": "l",
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "@": "a",
    $: "s",
    "!": "i"
  };
  return Array.from(raw.normalize("NFKC").toLowerCase(), (ch) => map[ch] ?? ch).join("").replace(/[^a-z]/g, "");
}
function containsBrandWord(raw) {
  const folded = foldForBrandCheck(raw);
  return DEVICE_BRAND_WORDS.some((word) => folded.includes(word));
}
function buildDefaultDeviceClientName(prefix, version, host) {
  const base = `${prefix}/${version}`.slice(0, MAX_DEVICE_CLIENT_NAME_LENGTH);
  const trimmedHost = host?.trim();
  if (!trimmedHost)
    return base;
  const candidate = `${base}@${trimmedHost}`.slice(0, MAX_DEVICE_CLIENT_NAME_LENGTH);
  return containsBrandWord(candidate) ? base : candidate;
}
function assertSafeKeychainRef(label, value) {
  if (value.length === 0 || UNSAFE_KEYCHAIN_REF_RE.test(value)) {
    throw new Error(`Refusing to use an unsafe keychain ${label}: must be non-empty and contain no quotes, backslashes, or newlines.`);
  }
}
async function defaultRawKeychainExec(binary, args, timeoutMs, env) {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve2) => {
    let child;
    try {
      child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env });
    } catch (error) {
      resolve2({ status: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (settled)
        return;
      settled = true;
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve2({ status: -1, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      resolve2({ status: -1, stdout, stderr: err.message, timedOut });
    });
    child.on("close", (code) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      resolve2({ status: code ?? -1, stdout, stderr, timedOut });
    });
  });
}
async function defaultHasLinuxSessionBus(env) {
  if (env.DBUS_SESSION_BUS_ADDRESS?.trim())
    return true;
  const { access } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const candidates = [];
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntime)
    candidates.push(join(xdgRuntime, "bus"));
  const uid = process.geteuid?.();
  if (uid !== undefined)
    candidates.push(`/run/user/${uid}/bus`);
  for (const socketPath of candidates) {
    try {
      await access(socketPath);
      return true;
    } catch {}
  }
  return false;
}
async function readRawKeychainSecret(service, account, options = {}) {
  assertSafeKeychainRef("service", service);
  assertSafeKeychainRef("account", account);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? KEYCHAIN_READ_TIMEOUT_MS;
  const exec = options.exec ?? defaultRawKeychainExec;
  if (platform === "darwin") {
    const result = await exec("security", ["find-generic-password", "-s", service, "-a", account, "-w"], timeoutMs, env);
    if (result.timedOut || result.status !== 0)
      return null;
    const value = result.stdout.replace(/\r?\n$/, "");
    return value.length > 0 ? value : null;
  }
  if (platform === "linux") {
    if (!options.exec) {
      const hasBus = options.hasLinuxSessionBus ? await options.hasLinuxSessionBus() : await defaultHasLinuxSessionBus(env);
      if (!hasBus)
        return null;
    }
    const result = await exec("secret-tool", ["lookup", "service", service, "account", account], timeoutMs, env);
    if (result.timedOut || result.status !== 0)
      return null;
    const value = result.stdout.replace(/\r?\n$/, "");
    return value.length > 0 ? value : null;
  }
  return null;
}
function decodeBase64(value) {
  return new Uint8Array(Buffer.from(value, "base64"));
}
async function readEncryptedCliSecret(credentialsPath, ref, passphrase) {
  const { readFile } = await import("node:fs/promises");
  let raw;
  try {
    raw = await readFile(credentialsPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT")
      return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CandleAuthError("DECRYPT_FAILED", `The CLI credentials file at ${credentialsPath} is not valid JSON and cannot be read.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, ref)) {
    return null;
  }
  const entry = parsed[ref];
  if (!entry || typeof entry !== "object" || typeof entry.salt !== "string" || typeof entry.iv !== "string" || typeof entry.ciphertext !== "string" || typeof entry.iterations !== "number" || !Number.isInteger(entry.iterations) || entry.iterations <= 0) {
    throw new CandleAuthError("DECRYPT_FAILED", `The CLI credential entry for "${ref}" in ${credentialsPath} has an invalid encrypted format.`);
  }
  const salt = decodeBase64(entry.salt);
  const iv = decodeBase64(entry.iv);
  const ciphertext = decodeBase64(entry.ciphertext);
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
    "deriveKey"
  ]);
  const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: entry.iterations, hash: "SHA-256" }, keyMaterial, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  try {
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    const value = new TextDecoder().decode(plaintext);
    return value.length > 0 ? value : null;
  } catch (cause) {
    throw new CandleAuthError("DECRYPT_FAILED", `Could not decrypt the CLI credential for "${ref}" in ${credentialsPath}. CANDLE_KEYRING_PASSPHRASE is likely wrong for this file.`, { cause });
  }
}
function resolveCliProfileName(config, requested) {
  const profiles = config.profiles ?? {};
  const names = Object.keys(profiles);
  if (requested !== undefined) {
    if (!VALID_PROFILE_NAME_RE.test(requested)) {
      throw new CandleAuthError("PROFILE_UNRESOLVED", `Invalid Candle CLI profile name: ${requested}`);
    }
    if (!Object.hasOwn(profiles, requested)) {
      throw new CandleAuthError("PROFILE_UNRESOLVED", `No Candle CLI profile named "${requested}".`);
    }
    return requested;
  }
  if (config.activeProfile && Object.hasOwn(profiles, config.activeProfile)) {
    return config.activeProfile;
  }
  if (names.length === 0)
    return;
  if (names.length === 1)
    return names[0];
  throw new CandleAuthError("PROFILE_UNRESOLVED", `Several Candle CLI profiles exist (${names.join(", ")}) and none is selected. Pass profile or set CANDLE_PROFILE.`);
}
async function resolveCliCredential(options = {}) {
  const env = options.env ?? process.env;
  const { readFile } = await import("node:fs/promises");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = env.CANDLE_CONFIG_DIR?.trim() || join(options.homedir ?? homedir(), ".config", "candle");
  const configPath = join(dir, "config.json");
  let config = {};
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new CandleAuthError("PROFILE_UNRESOLVED", `Could not read Candle CLI config at ${configPath}.`, {
        cause: error
      });
    }
  }
  const requestedProfile = options.profile?.trim() || env.CANDLE_PROFILE?.trim() || undefined;
  const profile = resolveCliProfileName(config, requestedProfile);
  if (profile !== undefined && config.profiles?.[profile]?.apiKeyItem !== undefined) {
    throw new ProfileFleetOnlyError(profile);
  }
  const ref = profile !== undefined ? `profile:${profile}:api_key` : "api_key";
  const readKeychain = options.readKeychain ?? ((service, account) => readRawKeychainSecret(service, account, {
    timeoutMs: options.keychainTimeoutMs,
    env,
    platform: options.platform
  }));
  let apiKey = await readKeychain(CLI_KEYCHAIN_SERVICE, ref);
  let source = "keychain";
  if (!apiKey && env.CANDLE_KEYRING_PASSPHRASE) {
    apiKey = await readEncryptedCliSecret(join(dir, "credentials.enc"), ref, env.CANDLE_KEYRING_PASSPHRASE);
    if (apiKey)
      source = "encrypted-file";
  }
  if (!apiKey)
    return null;
  const profileApiUrl = profile !== undefined ? config.profiles?.[profile]?.apiUrl?.trim() : undefined;
  const rawApiUrl = env.CANDLE_API_URL?.trim() || profileApiUrl || config.apiUrl?.trim() || AUTH_DEFAULT_API_URL;
  const apiUrl = assertAuthTransportSecurity(rawApiUrl, options.allowInsecureHttp === true);
  return {
    apiKey,
    apiUrl,
    ...profile !== undefined ? { profile } : {},
    source
  };
}
async function resolveDefaultHostname(override) {
  if (override !== undefined)
    return override;
  try {
    const { hostname } = await import("node:os");
    return hostname();
  } catch {
    return;
  }
}
function parseJsonSafe(text) {
  if (!text)
    return;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
function extractApiErrorMessage(raw, status) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw;
    if (typeof obj.error === "string") {
      return typeof obj.error_description === "string" ? obj.error_description : obj.error;
    }
    if (obj.error && typeof obj.error === "object") {
      const errObj = obj.error;
      if (typeof errObj.message === "string" && errObj.message.length > 0)
        return errObj.message;
    }
  }
  return `Request failed with status ${status}`;
}
async function startDeviceAuth(options = {}) {
  const apiUrl = assertAuthTransportSecurity(options.apiUrl ?? AUTH_DEFAULT_API_URL, options.allowInsecureHttp === true);
  const singleConsent = options.singleConsent !== false;
  const host = options.clientName ? undefined : await resolveDefaultHostname(options.hostname);
  const clientName = (options.clientName?.trim() || buildDefaultDeviceClientName("agent-sdk", SDK_VERSION, host)).slice(0, MAX_DEVICE_CLIENT_NAME_LENGTH);
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const body = { clientName };
  if (singleConsent)
    body.singleConsent = true;
  if (options.tradePerps === true)
    body.tradePerps = true;
  if (options.scopes && options.scopes.length > 0)
    body.scopes = options.scopes;
  let res;
  try {
    res = await doFetch(`${apiUrl}${DEVICE_CODE_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify(body)
    });
  } catch (cause) {
    throw new CandleAuthError("DEVICE_AUTH_FAILED", `Could not reach ${apiUrl}${DEVICE_CODE_PATH}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  const raw = parseJsonSafe(await res.text());
  if (!res.ok) {
    throw new CandleAuthError("DEVICE_AUTH_FAILED", extractApiErrorMessage(raw, res.status));
  }
  const obj = raw;
  if (!obj || typeof obj !== "object" || typeof obj.deviceCode !== "string" || typeof obj.userCode !== "string" || typeof obj.verificationUri !== "string" || typeof obj.verificationUriComplete !== "string" || typeof obj.expiresIn !== "number" || typeof obj.interval !== "number") {
    throw new CandleAuthError("DEVICE_AUTH_FAILED", "Malformed device authorization response from server.");
  }
  const expiresIn = obj.expiresIn;
  const interval = Math.max(1, obj.interval);
  return {
    deviceCode: obj.deviceCode,
    userCode: obj.userCode,
    verificationUri: obj.verificationUri,
    verificationUriComplete: obj.verificationUriComplete,
    expiresIn,
    interval,
    expiresAt: now() + expiresIn * 1000,
    apiUrl
  };
}
function defaultSleep(ms, signal) {
  if (ms <= 0)
    return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted."));
  }
  return new Promise((resolve2, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve2();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function pollDeviceAuth(options) {
  const apiUrl = assertAuthTransportSecurity(options.apiUrl ?? AUTH_DEFAULT_API_URL, options.allowInsecureHttp === true);
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => defaultSleep(ms, options.signal));
  const timeoutMs = Math.max(0, options.timeoutMs ?? 0);
  const startMs = now();
  let interval = Math.max(1, options.interval ?? 5);
  let lastPolledAt = options.lastPolledAt;
  const expiresAt = options.expiresAt;
  const timeoutDeadline = startMs + timeoutMs;
  const deadline = expiresAt !== undefined ? Math.min(timeoutDeadline, expiresAt) : timeoutDeadline;
  for (;; ) {
    if (options.signal?.aborted) {
      throw new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted.");
    }
    const currentMs = now();
    if (expiresAt !== undefined && currentMs >= expiresAt) {
      return { status: "expired" };
    }
    if (lastPolledAt !== undefined) {
      const nextAllowedMs = lastPolledAt + interval * 1000;
      if (currentMs < nextAllowedMs) {
        if (timeoutMs === 0 || nextAllowedMs > deadline) {
          return { status: "pending", interval, lastPolledAt };
        }
        await sleep(nextAllowedMs - currentMs);
        if (options.signal?.aborted) {
          throw new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted.");
        }
        if (expiresAt !== undefined && now() >= expiresAt) {
          return { status: "expired" };
        }
      }
    }
    let res;
    try {
      res = await doFetch(`${apiUrl}${DEVICE_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({ deviceCode: options.deviceCode }),
        ...options.signal ? { signal: options.signal } : {}
      });
    } catch (cause) {
      if (options.signal?.aborted) {
        throw new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted.", { cause });
      }
      throw new CandleAuthError("DEVICE_AUTH_FAILED", `Could not reach ${apiUrl}${DEVICE_TOKEN_PATH}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    lastPolledAt = now();
    const raw = parseJsonSafe(await res.text());
    if (res.ok) {
      const obj = raw;
      if (!obj || typeof obj !== "object" || typeof obj.deviceToken !== "string" || typeof obj.tokenPrefix !== "string") {
        throw new CandleAuthError("DEVICE_AUTH_FAILED", "Malformed device token response from server.");
      }
      const rawKey = obj.apiKey;
      const apiKey = rawKey && typeof rawKey === "object" && typeof rawKey.key === "string" && typeof rawKey.keyPrefix === "string" && Array.isArray(rawKey.scopes) ? {
        key: rawKey.key,
        keyPrefix: rawKey.keyPrefix,
        scopes: rawKey.scopes.filter((s) => typeof s === "string"),
        ...rawKey.embeddedWallet === "allowed" || rawKey.embeddedWallet === "denied" ? { embeddedWallet: rawKey.embeddedWallet } : {}
      } : null;
      return {
        status: "approved",
        deviceToken: obj.deviceToken,
        tokenPrefix: obj.tokenPrefix,
        apiKey,
        ...typeof obj.apiKeyError === "string" ? { apiKeyError: obj.apiKeyError } : {}
      };
    }
    const rfcError = raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.error === "string" ? raw.error : undefined;
    if (rfcError === "authorization_pending") {
      if (timeoutMs === 0 || lastPolledAt + interval * 1000 > deadline) {
        return { status: "pending", interval, lastPolledAt };
      }
      continue;
    }
    if (rfcError === "slow_down") {
      interval += 5;
      if (timeoutMs === 0 || lastPolledAt + interval * 1000 > deadline) {
        return { status: "pending", interval, lastPolledAt };
      }
      continue;
    }
    if (rfcError === "access_denied")
      return { status: "denied" };
    if (rfcError === "expired_token")
      return { status: "expired" };
    if (rfcError === "invalid_grant")
      return { status: "invalid_grant" };
    throw new CandleAuthError("DEVICE_AUTH_FAILED", extractApiErrorMessage(raw, res.status));
  }
}
async function authenticateDevice(options = {}) {
  const started = await startDeviceAuth(options);
  if (options.onCode) {
    await options.onCode(started);
  } else if (typeof process !== "undefined" && process.stderr?.write) {
    process.stderr.write(`Approve this device at ${started.verificationUriComplete} (code: ${started.userCode})
`);
  }
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => defaultSleep(ms, options.signal));
  const remainingMs = Math.max(0, started.expiresAt - now());
  const firstWait = Math.min(started.interval * 1000, remainingMs);
  if (firstWait > 0)
    await sleep(firstWait);
  const polled = await pollDeviceAuth({
    apiUrl: started.apiUrl,
    allowInsecureHttp: options.allowInsecureHttp,
    deviceCode: started.deviceCode,
    interval: started.interval,
    expiresAt: started.expiresAt,
    timeoutMs: Math.max(1, started.expiresAt - now()),
    signal: options.signal,
    fetch: options.fetch,
    now,
    sleep
  });
  if (polled.status === "approved")
    return polled;
  if (polled.status === "denied") {
    throw new CandleAuthError("DEVICE_AUTH_DENIED", "Device authorization was denied in the browser.");
  }
  if (polled.status === "expired" || polled.status === "pending") {
    throw new CandleAuthError("DEVICE_AUTH_EXPIRED", "Device authorization code expired before it was approved.");
  }
  throw new CandleAuthError("DEVICE_AUTH_INVALID_GRANT", "Device authorization code is invalid or was already used.");
}
// src/hacc.ts
var CANDLE_DATA_DEFAULT_URL = "https://data.candle.tv";
var HACC_DEFAULT_URL = CANDLE_DATA_DEFAULT_URL;
var HACC_CALL_TIMEOUT_MS = 15000;
var HACC_BATCH_MAX = 50;
var HACC_SIGNALS_LIMIT_MAX = 200;
var HACC_LEDGER_EXPORT_LIMIT_MAX = 500;
var HACC_EXPORT_MAX_DAYS = 90;
var HACC_LEDGER_EXPORT_WALLETS_MAX = 50;
var HACC_LEDGER_EXPORT_MAX_X_MAX = 1e6;
var HACC_PAY_HEADER = "X-Hacc-Pay";
var HACC_PAY_X402 = "x402";
var HACC_CHAINS = ["solana", "hood"];
var HACC_RISK_PATTERNS = [
  "dev_dumped",
  "dev_transferred_supply",
  "sell_route_refused",
  "farm_ring_detected",
  "payer_burst_detected",
  "pvp_leader_flipped",
  "bundle_share_high",
  "lp_draining"
];
var HACC_SCORECARD_VETOES = [...HACC_RISK_PATTERNS, "farm_ring_detected:older"];
var HACC_SMART_MONEY_PATTERNS = [
  "exit_confluence",
  "hidden_distribution",
  "capital_rotation",
  "smart_accumulation_silent",
  "retail_mania_smart_exit"
];
var HACC_SIGNAL_PATTERNS = [
  "confluence",
  "deployer",
  "large_move",
  "dormancy",
  "intra_book",
  "new_ticker",
  "distribution",
  "kol_mention",
  ...HACC_RISK_PATTERNS,
  ...HACC_SMART_MONEY_PATTERNS
];
var HACC_CATALOG_PATTERNS = [
  ...HACC_SIGNAL_PATTERNS,
  "discovery_promote",
  "discovery_dismiss",
  "winner_promote"
];
var HACC_RISK_SEVERITIES = ["medium", "high", "critical"];
var HACC_SIGNAL_FLAGS = [
  "serial_farm",
  "hood_payer_burst",
  "dev_dumped",
  "burst",
  "sell_refused",
  "dev_transferred_supply",
  "sell_route_refused",
  "farm_ring_detected",
  "payer_burst_detected",
  "pvp_leader_flipped",
  "bundle_share_high",
  "lp_draining"
];
var HACC_STREAM_EXCLUDE_FLAGS = HACC_SIGNAL_FLAGS;
var HACC_SIGNAL_CONTEXT_VALUES = ["mcap_usd", "liquidity_usd", "born_at", "age_minutes", "wallet"];
var HACC_SIGNAL_BORN_SOURCES = ["launch", "first_seen"];
function haccSignalFlagNotClear(row, flag) {
  const context = row.context;
  if (!context)
    return true;
  return context.flags.includes(flag) || context.unknown.includes(flag);
}
var HACC_SIGNAL_EVENT_KINDS = ["swap", "transfer", "deploy", "risk"];
var HACC_SIGNAL_QUALITIES = ["curated", "all"];
var HACC_SIGNAL_ORDERS = ["asc", "desc"];
var HACC_SIGNAL_AGES = ["<1h", "1-24h", ">24h"];
var HACC_SIGNAL_COLLAPSES = ["cluster"];
var HACC_RUNNER_RECALL_SETS = ["low_start", "low_start_5x", "low_start_10x"];
var HACC_RUNNER_CHAINS = ["solana"];
var HACC_RUNNER_TOP_LIMIT_MAX = 1000;
var HACC_RUNNER_MAX_DAYS = 120;
var HACC_RUNNER_LIST_NAME_MAX = 40;
var HACC_RUNNER_HOURS_WEEKS_MAX = 12;
var HACC_RUNNER_HOURS_WEEKS_DEFAULT = 8;
var HACC_RUNNER_HOURS_MAX = 64;
var HACC_FLOW_CHAINS = ["solana"];
var HACC_FLOW_PERIODS = ["hour", "day", "week"];
var HACC_FLOW_LIMIT_MAX = 1000;
var HACC_FLOW_TOKEN_MAX_DAYS = 35;
var HACC_FLOW_RECALL_MAX_DAYS = 120;
var HACC_FLOW_AGES = ["under_1d", "1d_7d", "7d_30d", "over_30d", "unknown"];
var HACC_FLOW_PEGGED_REASONS = ["stable", "staked_sol", "other_chain", "security", "leveraged"];
var HACC_STREAM_MAX_RECONNECTS = 10;
var HACC_SCALE_OUT_MAX_STEPS = 4;
var SCALE_OUT_SUM_EPSILON = 0.000000001;
var HACC_META_CLUSTER_WINDOWS = ["15m", "1h", "6h"];
var HACC_LAUNCH_MARK_OFFSETS = [60, 300, 900, 3600];
var HACC_PAYER_BURST_STATES = ["pending", "burst", "clear", "unread"];
var HACC_HOOD_VENUES = ["pons", "candle", "bankr", "pools-trade", "other"];
var HACC_LEADERBOARD_WINDOWS = [7, 14, 30];
var HACC_LEADERBOARD_SORTS = ["pnl", "return_pct", "win_rate", "win_rate_lb", "all_in"];
var HACC_TRADE_SIGNAL_STATUSES = ["open", "consumed", "expired"];
var HACC_TRADE_SIGNAL_SIDES = ["buy", "sell"];
var HACC_ALPHA_EXPORT_FORMATS = ["ndjson", "parquet"];
var HACC_SCORECARD_STATUSES = [
  "proven",
  "candidate",
  "failed_confirmation",
  "retired",
  "unproven",
  "untested"
];
var HACC_SCORECARD_HORIZONS = ["15m", "1h", "4h", "24h"];
var HACC_SCORECARD_ENTRIES = ["e60", "e30", "e120"];
var HACC_SCORECARD_ENGINE4_MEASURES = ["hit_5x", "hit_20x", "trail", "veto"];
var HACC_SCORECARD_MEASURES = ["lift", "avoided_loss", ...HACC_SCORECARD_ENGINE4_MEASURES];
var HACC_SCORECARD_HIT_MEASURES = ["hit_5x", "hit_20x"];
var HACC_SCORECARD_RUNNER_MULTIPLES = [2, 5, 10, 20, 50, 100];
var HACC_SCORECARD_TRAIL_FROM = "2026-12-09T12:27:00Z";
var HACC_SCORECARD_AFTER_2X_FROM = "2026-12-08T21:50:00Z";
var HACC_RISK_ROLES = ["veto", "exit", "context"];
var HACC_CUSTOMER_ROWS_MAX = 200;
var HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_SCORECARD_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_SLICE_WALLET_CAP = 1000;
var HACC_SLICE_COVERAGE_MAX_DAYS = 90;
var HACC_GROUPS_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_GROUP_SORTS = ["name", "recent"];
var HACC_REGIME_HISTORY_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_ALPHA_EXPORT_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_INTEL_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX;
var HACC_INTEL_SHORT_LIMIT_MAX = 100;
var HACC_CLUSTER_MIN_SIZE_MAX = 1000;
var HACC_META_CLUSTER_SIZE_MIN = 2;
var HACC_META_CLUSTER_SIZE_MAX = 50;
var HACC_HOOD_HOURS_MAX = 168;
var HACC_HOOD_VENUE_HOURS_MAX = 720;
var HACC_NAME_MAX = 80;
var HACC_PIT_ADDRESS_MIN = 20;
var HACC_PIT_ADDRESS_MAX = 80;
var HACC_FIRST_BUYERS_LIMIT_MAX = 500;
var HACC_FIRST_BUYERS_MAX_DAYS = 90;
var HACC_HOUR_DATASETS = ["flow_trades", "flow_liquidity", "flow_transfers", "flow_pools"];
var HACC_DATASETS = ["ledger", "alpha", "launch_marks", "first_buyers", ...HACC_HOUR_DATASETS];
var DATASET_NAME = /^[a-z][a-z0-9_]{0,31}$/;
var HACC_DATASET_MAX_DAYS = 90;
var HACC_DATASET_MAX_HOURS = HACC_DATASET_MAX_DAYS * 24;
var SHA256_HEX = /^[0-9a-f]{64}$/;
var UTC_HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
var SOLANA_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

class PaymentRequiredError extends Error {
  status = 402;
  code;
  offer;
  body;
  constructor(message, offer, code = "PAYMENT_REQUIRED") {
    super(message);
    this.name = "PaymentRequiredError";
    this.code = code;
    this.offer = offer;
    this.body = offer.body;
  }
}
function isHaccLabQuota(body) {
  return body !== null && typeof body === "object" && body.code === "lab_quota";
}

class HaccApiError extends Error {
  status;
  code;
  body;
  route;
  constructor(message, status, code, body, route) {
    super(message);
    this.name = "HaccApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    if (route !== undefined)
      this.route = route;
  }
}

class HaccValidationError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "HaccValidationError";
    this.code = code;
  }
}
var LIST_PARAMS = [
  "chain",
  "pattern",
  "group",
  "slice",
  "asset",
  "min_score_1h",
  "exclude_flags",
  "event_kind",
  "after_id",
  "since",
  "until",
  "after",
  "order",
  "group_by",
  "rank_by",
  "quality",
  "limit",
  "offset",
  "min_mcap_usd",
  "max_mcap_usd",
  "min_age_minutes",
  "max_age_minutes",
  "age",
  "venues",
  "exclude_venues",
  "with_scores",
  "collapse"
];
var HACC_SIGNALS_LIST_PARAMS = LIST_PARAMS;
function haccScorecardTestedFromRound(body) {
  const run = body.run;
  if (!run || run.measures_tested === true)
    return null;
  const method = body.method;
  const named = typeof method?.measures === "string" ? /counted trial from round (\d+)/.exec(method.measures) : null;
  if (named)
    return Number(named[1]);
  return typeof run.round === "number" ? run.round + 1 : null;
}
function haccScorecardUntestedMeasures(run) {
  const flags = run?.tested_by_measure;
  return HACC_SCORECARD_ENGINE4_MEASURES.filter((m) => (flags?.[m] ?? run?.measures_tested) !== true);
}
function haccScorecardUntestedLabel(cell, testedFrom, run) {
  if (testedFrom === null || cell.status !== undefined && cell.status !== "untested")
    return null;
  if (!haccScorecardUntestedMeasures(run).includes(cell.measure))
    return null;
  return `untested until round ${testedFrom}`;
}
function haccScaleOutProblem(steps, takeProfitPct) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > HACC_SCALE_OUT_MAX_STEPS)
    return `scale_out takes 1 to ${HACC_SCALE_OUT_MAX_STEPS} steps.`;
  let sold = 0;
  for (const [i, step] of steps.entries()) {
    if (!isRecord(step) || Object.keys(step).some((k) => k !== "at_multiple" && k !== "fraction"))
      return "each scale_out step is { at_multiple, fraction } and nothing else.";
    const { at_multiple: at, fraction } = step;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 1)
      return "each scale_out at_multiple must be a number above 1.";
    if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0 || fraction >= 1)
      return "each scale_out fraction must be above 0 and below 1.";
    const prev = steps[i - 1];
    if (prev && !(at > prev.at_multiple))
      return "scale_out multiples must rise strictly.";
    if (typeof takeProfitPct === "number" && !(at < 1 + takeProfitPct / 100))
      return "every scale_out at_multiple must be below the take-profit multiple.";
    sold += fraction;
  }
  if (!(sold < 1 - SCALE_OUT_SUM_EPSILON))
    return "scale_out fractions must sum below 1, so part of the position rides the other exit rules.";
  return;
}
var STREAM_FILTERS = [
  "chain",
  "pattern",
  "group",
  "asset",
  "min_score_1h",
  "exclude_flags",
  "event_kind",
  "quality",
  "min_mcap_usd",
  "max_mcap_usd",
  "min_age_minutes",
  "max_age_minutes",
  "after_id"
];
var STREAM_CONTROLS = [
  "transport",
  "me",
  "maxEvents",
  "reconnect",
  "maxReconnects"
];
var STREAM_HOOKS = [
  "signal",
  "onGap",
  "onReconnect",
  "webSocket"
];
var STREAM_OPTIONS = [...STREAM_FILTERS, ...STREAM_CONTROLS, ...STREAM_HOOKS];
var HACC_SIGNALS_STREAM_FILTERS = STREAM_FILTERS;
var HACC_SIGNALS_STREAM_CONTROLS = STREAM_CONTROLS;
var HACC_SIGNALS_STREAM_HOOKS = STREAM_HOOKS;
var HACC_SIGNALS_STREAM_OPTIONS = STREAM_OPTIONS;
var HACC_ME_SIGNALS_LIMIT_MAX = 200;
var CANDLE_ACTIVITY_DELIVERY_MODES = [
  {
    mode: "list",
    paths: ["/v1/signals", "/v1/me/signals"],
    resumeCursor: "after_id (or after on /v1/me/signals)",
    guarantee: "Paginated point-in-time snapshots with server-side filters and event-time context.",
    recommendedFor: "Bounded lookups, recent lookbacks, and batch agent turns."
  },
  {
    mode: "sse",
    paths: ["/v1/signals/events", "/v1/me/signals/events"],
    resumeCursor: "Last-Event-ID / after_id",
    guarantee: "Resumable live signal stream with explicit gap frames and 20s heartbeat comments.",
    recommendedFor: "Resumable live signal consumption over standard HTTP."
  },
  {
    mode: "ws",
    paths: ["/v1/signals/stream", "/v1/me/signals/stream"],
    resumeCursor: "after_id",
    guarantee: "Low-latency live JSON frames with explicit gap and ping frames; reconnect carries after_id.",
    recommendedFor: "Low-latency bot streams that maintain persistent WebSocket sessions."
  },
  {
    mode: "datasets",
    paths: ["/v1/datasets", "/v1/datasets/:dataset/:chain/:day.parquet"],
    resumeCursor: "UTC day or hour + sha256",
    guarantee: "Immutable settled Parquet history with known_at columns and verified sha256 checksums; spends zero export pages.",
    recommendedFor: "Bulk historical analysis, model training, and reproducible backtests."
  }
];
function isHaccChain(value) {
  return typeof value === "string" && HACC_CHAINS.includes(value);
}
function isHaccRiskPattern(value) {
  return typeof value === "string" && HACC_RISK_PATTERNS.includes(value);
}
function isHaccSignalPattern(value) {
  return typeof value === "string" && HACC_SIGNAL_PATTERNS.includes(value);
}
function isHaccCatalogPattern(value) {
  return typeof value === "string" && HACC_CATALOG_PATTERNS.includes(value);
}
function isHaccRiskSeverity(value) {
  return typeof value === "string" && HACC_RISK_SEVERITIES.includes(value);
}
function isHaccStreamExcludeFlag(value) {
  return typeof value === "string" && HACC_STREAM_EXCLUDE_FLAGS.includes(value);
}
function isHaccMetaClusterWindow(value) {
  return typeof value === "string" && HACC_META_CLUSTER_WINDOWS.includes(value);
}
function isHaccLaunchMarkOffset(value) {
  return typeof value === "number" && HACC_LAUNCH_MARK_OFFSETS.includes(value);
}
function isHaccPayerBurstState(value) {
  return typeof value === "string" && HACC_PAYER_BURST_STATES.includes(value);
}
function isHaccHoodVenue(value) {
  return typeof value === "string" && HACC_HOOD_VENUES.includes(value);
}
function isHaccLeaderboardWindow(value) {
  return typeof value === "number" && HACC_LEADERBOARD_WINDOWS.includes(value);
}
function isHaccLeaderboardSort(value) {
  return typeof value === "string" && HACC_LEADERBOARD_SORTS.includes(value);
}
function isHaccTradeSignalStatus(value) {
  return typeof value === "string" && HACC_TRADE_SIGNAL_STATUSES.includes(value);
}
function isHaccTradeSignalSide(value) {
  return typeof value === "string" && HACC_TRADE_SIGNAL_SIDES.includes(value);
}
function isHaccAlphaExportFormat(value) {
  return typeof value === "string" && HACC_ALPHA_EXPORT_FORMATS.includes(value);
}
function isHaccScorecardStatus(value) {
  return typeof value === "string" && HACC_SCORECARD_STATUSES.includes(value);
}
function isHaccScorecardHorizon(value) {
  return typeof value === "string" && HACC_SCORECARD_HORIZONS.includes(value);
}
function isHaccScorecardEntry(value) {
  return typeof value === "string" && HACC_SCORECARD_ENTRIES.includes(value);
}
function isHaccScorecardMeasure(value) {
  return typeof value === "string" && HACC_SCORECARD_MEASURES.includes(value);
}
function isHaccScorecardVeto(value) {
  return typeof value === "string" && HACC_SCORECARD_VETOES.includes(value);
}
function isHaccRiskRole(value) {
  return typeof value === "string" && HACC_RISK_ROLES.includes(value);
}
function isHaccGroupSort(value) {
  return typeof value === "string" && HACC_GROUP_SORTS.includes(value);
}
function isHaccSignalEventKind(value) {
  return typeof value === "string" && HACC_SIGNAL_EVENT_KINDS.includes(value);
}
function isHaccSignalQuality(value) {
  return typeof value === "string" && HACC_SIGNAL_QUALITIES.includes(value);
}
function isHaccSignalOrder(value) {
  return typeof value === "string" && HACC_SIGNAL_ORDERS.includes(value);
}
function isHaccSignalAge(value) {
  return typeof value === "string" && HACC_SIGNAL_AGES.includes(value);
}
function isHaccSignalCollapse(value) {
  return typeof value === "string" && HACC_SIGNAL_COLLAPSES.includes(value);
}
function isHaccRunnerRecallSet(value) {
  return typeof value === "string" && HACC_RUNNER_RECALL_SETS.includes(value);
}
function resolveCandleDataUrl(options = {}) {
  return options.apiUrl?.trim() || options.env?.CANDLE_DATA_URL?.trim() || options.env?.CANDLE_HACC_URL?.trim() || options.env?.HACC_API_URL?.trim() || CANDLE_DATA_DEFAULT_URL;
}
function resolveHaccApiUrl(env) {
  return env.CANDLE_DATA_URL?.trim() || env.CANDLE_HACC_URL?.trim() || env.HACC_API_URL?.trim() || undefined;
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function assertChain(chain, label = "chain") {
  if (!isHaccChain(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `${label} must be one of: ${HACC_CHAINS.join(", ")}.`);
  }
}
function assertNonEmptyString(value, code, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HaccValidationError(code, `${label} must be a non-empty string.`);
  }
  return value.trim();
}
function assertBatchList(values, label) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new HaccValidationError("BATCH_EMPTY", `${label} must contain at least 1 item.`);
  }
  if (values.length > HACC_BATCH_MAX) {
    throw new HaccValidationError("BATCH_LIMIT_EXCEEDED", `${label} supports at most ${HACC_BATCH_MAX} items per request (received ${values.length}).`);
  }
  return values.map((v, i) => assertNonEmptyString(v, "INVALID_ITEM", `${label}[${i}]`));
}
function assertRangeNumber(value, min, max, code, label, integer = false) {
  if (value === undefined)
    return;
  if (!Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) {
    throw new HaccValidationError(code, `${label} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}.`);
  }
}
function assertPositiveNumber(value, code, label) {
  if (value === undefined)
    return;
  if (!Number.isFinite(value) || value <= 0) {
    throw new HaccValidationError(code, `${label} must be a positive finite number.`);
  }
}
function assertCapAndAge(params) {
  for (const name of ["min_mcap_usd", "max_mcap_usd"])
    assertPositiveNumber(params[name], "INVALID_MCAP", name);
  for (const name of ["min_age_minutes", "max_age_minutes"])
    assertRangeNumber(params[name], 0, Number.MAX_SAFE_INTEGER, "INVALID_AGE", name);
}
function normalizeExcludeFlags(value) {
  if (value === undefined)
    return;
  const rawList = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of rawList) {
    for (const part of String(item).split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!isHaccStreamExcludeFlag(part)) {
        throw new HaccValidationError("INVALID_EXCLUDE_FLAGS", `exclude_flags must be one or more of: ${HACC_STREAM_EXCLUDE_FLAGS.join(", ")}.`);
      }
      out.push(part);
    }
  }
  if (out.length === 0) {
    throw new HaccValidationError("INVALID_EXCLUDE_FLAGS", `exclude_flags must be one or more of: ${HACC_STREAM_EXCLUDE_FLAGS.join(", ")}.`);
  }
  return out;
}
function assertStreamPatterns(value) {
  if (value === undefined)
    return;
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`);
  }
  for (const entry of list) {
    if (!isHaccSignalPattern(entry)) {
      throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`);
    }
  }
}
function assertId(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HaccValidationError("INVALID_ID", `${label} must be a positive integer.`);
  }
  return value;
}
function assertOneOf(value, allowed, code, label) {
  if (value !== undefined && !allowed.includes(value)) {
    throw new HaccValidationError(code, `${label} must be one of: ${allowed.join(", ")}.`);
  }
}
function assertMoment(value, label) {
  if (value === undefined)
    return;
  if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HaccValidationError("INVALID_AT", `${label} must be an ISO date or date-time.`);
  }
}
function assertIsoDay(value, label) {
  if (value === undefined)
    return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HaccValidationError("INVALID_DAY", `${label} must be YYYY-MM-DD.`);
  }
}
function assertPitAddress(value, label) {
  const clean = assertNonEmptyString(value, "INVALID_ADDRESS", label);
  if (clean.length < HACC_PIT_ADDRESS_MIN || clean.length > HACC_PIT_ADDRESS_MAX) {
    throw new HaccValidationError("INVALID_ADDRESS", `${label} must be ${HACC_PIT_ADDRESS_MIN} to ${HACC_PIT_ADDRESS_MAX} characters.`);
  }
  return clean;
}
function assertDatasetName(value) {
  if (typeof value !== "string" || !DATASET_NAME.test(value)) {
    throw new HaccValidationError("INVALID_DATASET", `dataset must be a dataset name such as ${HACC_DATASETS.join(", ")}.`);
  }
  return value;
}
function assertUtcDay(value, label = "day") {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HaccValidationError("INVALID_DAY", `${label} must be a UTC day, YYYY-MM-DD.`);
  }
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new HaccValidationError("INVALID_DAY", `${label} must be a UTC day, YYYY-MM-DD.`);
  }
  return value;
}
function assertRunnerChain(chain) {
  if (chain !== undefined && !HACC_RUNNER_CHAINS.includes(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `runner scores are on ${HACC_RUNNER_CHAINS.join(", ")} only.`);
  }
}
function assertUtcHour(value, label = "hour") {
  const ms = typeof value === "string" && UTC_HOUR.test(value) ? Date.parse(`${value}:00:00.000Z`) : Number.NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 13) !== value) {
    throw new HaccValidationError("INVALID_HOUR", `${label} must be a UTC hour, YYYY-MM-DDTHH.`);
  }
  return value;
}
function dayRange(params, maxDays, what) {
  const from = params.from !== undefined ? assertUtcDay(params.from, "from") : undefined;
  const to = params.to !== undefined ? assertUtcDay(params.to, "to") : undefined;
  if (from !== undefined && to !== undefined) {
    if (from > to)
      throw new HaccValidationError("INVALID_WINDOW", "from must not be after to.");
    if (Date.parse(to) - Date.parse(from) >= maxDays * 86400000) {
      throw new HaccValidationError("INVALID_WINDOW", `${what} is at most ${maxDays} days.`);
    }
  }
  return { from, to };
}
function runnerWindow(params, extra = {}) {
  assertRunnerChain(params.chain);
  return buildSearch({
    chain: params.chain,
    ...dayRange(params, HACC_RUNNER_MAX_DAYS, "a runner window"),
    ...extra
  });
}
function assertFlowChain(chain) {
  if (chain !== undefined && !HACC_FLOW_CHAINS.includes(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `flow is on ${HACC_FLOW_CHAINS.join(", ")} only.`);
  }
}
function assertFlowStart(params) {
  if (params.start === undefined)
    return;
  if (params.period === "hour")
    return assertUtcHour(params.start, "start (period hour)");
  if (UTC_HOUR.test(params.start)) {
    throw new HaccValidationError("INVALID_DAY", "start names an hour, which needs period hour; a day or a week starts at YYYY-MM-DD.");
  }
  return assertUtcDay(params.start, "start");
}
var isDatasetFile = (f, period) => isRecord(f) && isHaccChain(f.chain) && typeof f[period] === "string" && (period === "day" || typeof f.reducer_version === "string") && typeof f.schema_version === "string" && typeof f.sha256 === "string" && SHA256_HEX.test(f.sha256) && Number.isSafeInteger(f.rows) && Number.isSafeInteger(f.bytes) && typeof f.url === "string";
function asManifest(body, period) {
  if (!Array.isArray(body.datasets))
    return null;
  for (const d of body.datasets) {
    if (!isRecord(d) || typeof d.dataset !== "string" || !Array.isArray(d.files) || !d.files.every((f) => isDatasetFile(f, period))) {
      return null;
    }
  }
  return body;
}
async function sha256Hex(data) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function* readBody(response, idleMs, route) {
  const length = Number(response.headers.get("content-length") ?? Number.NaN);
  const reader = response.body?.getReader();
  let total = 0;
  try {
    while (reader) {
      let timer;
      const stalled = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new HaccApiError(`Candle Data ${route} sent nothing for ${formatSeconds(idleMs)}.`, response.status, "DOWNLOAD_STALLED", undefined, route)), idleMs);
      });
      let next;
      try {
        next = await Promise.race([reader.read(), stalled]);
      } catch (err) {
        if (err instanceof HaccApiError)
          throw err;
        throw new HaccApiError(`Candle Data ${route} was cut off after ${total} bytes${err instanceof Error && err.message ? `: ${err.message}` : ""}.`, response.status, "DOWNLOAD_INTERRUPTED", undefined, route);
      } finally {
        clearTimeout(timer);
      }
      if (next.done)
        break;
      total += next.value.byteLength;
      yield next.value;
    }
  } finally {
    await reader?.cancel().catch(() => {});
  }
  if (Number.isSafeInteger(length) && length !== total) {
    throw new HaccApiError(`Candle Data ${route} was cut off at ${total} of ${length} bytes.`, response.status, "DOWNLOAD_INTERRUPTED", undefined, route);
  }
}
async function readWhole(body) {
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
var REDIRECTS = new Set([301, 302, 303, 307, 308]);
function buildSearch(entries) {
  const search = new URLSearchParams;
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined)
      continue;
    if (Array.isArray(value)) {
      if (value.length > 0)
        search.set(key, value.join(","));
    } else {
      search.set(key, String(value));
    }
  }
  return search.size ? `?${search}` : "";
}
function routeOf(method, path) {
  const q = path.indexOf("?");
  return `${method} ${q === -1 ? path : path.slice(0, q)}`;
}
function formatSeconds(ms) {
  return `${Number((ms / 1000).toFixed(3))} s`;
}
function tryDecodeBase64Json(raw) {
  if (!raw || raw.trim().length === 0)
    return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  try {
    const decoded = typeof Buffer !== "undefined" ? Buffer.from(trimmed, "base64").toString("utf8") : atob(trimmed.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = JSON.parse(decoded);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function collectHeaders(headers) {
  const out = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}
async function parseX402Offer(response, url, method) {
  const headers = collectHeaders(response.headers);
  const paymentRequiredHeader = headers["payment-required"] ?? headers["x-payment-required"] ?? headers["x-402-offer"] ?? null;
  const rawText = await response.text().catch(() => "");
  let body;
  if (rawText.length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      body = rawText;
    }
  }
  const offer = tryDecodeBase64Json(paymentRequiredHeader) ?? (isRecord(body) ? body : null);
  return {
    status: 402,
    url,
    method,
    paymentRequiredHeader,
    offer,
    body,
    headers
  };
}
function paymentErrorFromOffer(offer) {
  const body = isRecord(offer.body) ? offer.body : null;
  const code = body && typeof body.code === "string" ? body.code : "PAYMENT_REQUIRED";
  const message = body && typeof body.error === "string" ? body.error : body && typeof body.message === "string" ? body.message : "Payment required (HTTP 402). Supply onPaymentRequired to pay via x402.";
  return new PaymentRequiredError(message, offer, code);
}
function extractEventId(event) {
  if (event.id !== undefined && event.id !== "")
    return event.id;
  if (event.type === "signal") {
    const id = event.signal.id;
    if (typeof id === "string" || typeof id === "number")
      return String(id);
  }
  if (event.type === "snapshot" && event.signals.length > 0) {
    const last = event.signals[event.signals.length - 1];
    const id = last?.id;
    if (typeof id === "string" || typeof id === "number")
      return String(id);
  }
  if (event.type === "gap" && event.to_id !== undefined) {
    return String(event.to_id);
  }
  return;
}
var STREAM_SEEN_IDS = 20000;
var STREAM_BACKOFF_MAX_MS = 30000;
var STREAM_HEALTHY_MS = 60000;

class RecentIds {
  cap;
  ids = new Set;
  constructor(cap) {
    this.cap = cap;
  }
  has(id) {
    return this.ids.has(id);
  }
  add(id) {
    if (this.ids.has(id))
      return;
    this.ids.add(id);
    if (this.ids.size > this.cap)
      this.ids.delete(this.ids.values().next().value);
  }
}
function signalIdOf(signal) {
  return typeof signal.id === "number" || typeof signal.id === "string" ? String(signal.id) : undefined;
}
function unseen(event, seen) {
  if (event.type === "signal") {
    const id = signalIdOf(event.signal) ?? event.id;
    if (id === undefined)
      return event;
    if (seen.has(id))
      return null;
    seen.add(id);
    return event;
  }
  if (event.type === "snapshot") {
    const fresh = event.signals.filter((s) => {
      const id = signalIdOf(s);
      return id === undefined || !seen.has(id);
    });
    for (const s of fresh) {
      const id = signalIdOf(s);
      if (id !== undefined)
        seen.add(id);
    }
    if (fresh.length === event.signals.length)
      return event;
    return fresh.length ? { ...event, signals: fresh } : null;
  }
  return event;
}
function retryableStreamError(err) {
  if (err instanceof HaccValidationError || err instanceof PaymentRequiredError)
    return false;
  if (err instanceof HaccApiError) {
    if (err.status === 429 || err.status >= 500)
      return true;
    return err.status === 0 && ["NETWORK_ERROR", "TIMEOUT", "WEBSOCKET_ERROR"].includes(err.code);
  }
  return true;
}
function parseSignalStreamPayload(eventName, rawData, eventId) {
  const trimmed = rawData.trim();
  if (trimmed.length === 0 && (!eventName || eventName === "message"))
    return null;
  let parsed;
  if (trimmed.length > 0) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = trimmed;
    }
  }
  const kind = (eventName && eventName !== "message" ? eventName : isRecord(parsed) && typeof parsed.type === "string" ? parsed.type : isRecord(parsed) && typeof parsed.event === "string" ? parsed.event : undefined)?.toLowerCase();
  if (kind === "ping" || kind === "heartbeat") {
    return { type: kind, ...eventId ? { id: eventId } : {}, ...parsed !== undefined ? { raw: parsed } : {} };
  }
  if (kind === "gap") {
    const rec = isRecord(parsed) ? parsed : { detail: parsed };
    return {
      type: "gap",
      ...eventId ? { id: eventId } : {},
      ...typeof rec.from_id === "string" || typeof rec.from_id === "number" ? { from_id: rec.from_id } : {},
      ...typeof rec.to_id === "string" || typeof rec.to_id === "number" ? { to_id: rec.to_id } : {},
      ...typeof rec.dropped === "number" ? { dropped: rec.dropped } : {},
      ...typeof rec.reason === "string" ? { reason: rec.reason } : {},
      raw: rec
    };
  }
  if (kind === "score") {
    const rec = isRecord(parsed) ? parsed : {};
    const score = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
    return {
      type: "score",
      ...eventId ? { id: eventId } : {},
      ...typeof rec.signal_id === "string" || typeof rec.signal_id === "number" ? { signal_id: rec.signal_id } : {},
      score_1h: score(rec.score_1h),
      score_24h: score(rec.score_24h),
      raw: rec
    };
  }
  if (kind === "error") {
    const message = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : isRecord(parsed) && typeof parsed.message === "string" ? parsed.message : typeof parsed === "string" && parsed.length > 0 ? parsed : "Signal stream error.";
    return { type: "error", ...eventId ? { id: eventId } : {}, message, raw: parsed };
  }
  if (kind === "snapshot" || isRecord(parsed) && Array.isArray(parsed.signals)) {
    const signals = isRecord(parsed) && Array.isArray(parsed.signals) ? parsed.signals.filter(isRecord) : [];
    return { type: "snapshot", ...eventId ? { id: eventId } : {}, signals };
  }
  if (isRecord(parsed)) {
    const signal = isRecord(parsed.signal) ? parsed.signal : parsed;
    const id = eventId ?? (typeof signal.id === "string" || typeof signal.id === "number" ? String(signal.id) : typeof parsed.id === "string" || typeof parsed.id === "number" ? String(parsed.id) : undefined);
    return { type: "signal", ...id ? { id } : {}, signal };
  }
  return {
    type: "error",
    ...eventId ? { id: eventId } : {},
    message: "Unparseable signal stream frame.",
    raw: parsed
  };
}
async function* parseSseStream(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder;
  let buffer = "";
  let eventName;
  let eventId;
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0 && eventName === undefined && eventId === undefined)
      return null;
    const data = dataLines.join(`
`);
    const name = eventName;
    const id = eventId;
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    return parseSignalStreamPayload(name, data, id);
  };
  try {
    while (true) {
      if (signal?.aborted)
        break;
      const { value, done } = await reader.read();
      if (done)
        break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          const ev = flush();
          if (ev)
            yield ev;
          continue;
        }
        if (line.startsWith(":"))
          continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let val = colon === -1 ? "" : line.slice(colon + 1);
        if (val.startsWith(" "))
          val = val.slice(1);
        if (field === "event")
          eventName = val;
        else if (field === "id" && !val.includes("\x00"))
          eventId = val;
        else if (field === "data")
          dataLines.push(val);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const colon = buffer.indexOf(":");
      if (!buffer.startsWith(":")) {
        const field = colon === -1 ? buffer : buffer.slice(0, colon);
        let val = colon === -1 ? "" : buffer.slice(colon + 1);
        if (val.startsWith(" "))
          val = val.slice(1);
        if (field === "event")
          eventName = val;
        else if (field === "id" && !val.includes("\x00"))
          eventId = val;
        else if (field === "data")
          dataLines.push(val);
      }
    }
    const trailing = flush();
    if (trailing)
      yield trailing;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function* parseNdjsonStream(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder;
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done)
        break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0)
          continue;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new HaccApiError("Malformed NDJSON row in alpha export.", 200, "BAD_RESPONSE", trimmed);
        }
        if (!isRecord(parsed)) {
          throw new HaccApiError("Expected JSON object row in alpha export.", 200, "BAD_RESPONSE", parsed);
        }
        yield parsed;
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.length > 0) {
      let parsed;
      try {
        parsed = JSON.parse(tail);
      } catch {
        throw new HaccApiError("Malformed NDJSON row in alpha export.", 200, "BAD_RESPONSE", tail);
      }
      if (!isRecord(parsed)) {
        throw new HaccApiError("Expected JSON object row in alpha export.", 200, "BAD_RESPONSE", parsed);
      }
      yield parsed;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function sliceMembers(input) {
  if (input.wallets !== undefined === (input.where !== undefined)) {
    throw new HaccValidationError("INVALID_SLICE", "A slice takes exactly one of wallets or where.");
  }
  if (input.wallets === undefined)
    return { where: input.where };
  const wallets = input.wallets;
  if (!Array.isArray(wallets) || wallets.length === 0 || wallets.length > HACC_SLICE_WALLET_CAP) {
    throw new HaccValidationError("INVALID_WALLETS", `wallets must hold 1 to ${HACC_SLICE_WALLET_CAP} addresses.`);
  }
  return {
    wallets: wallets.map((w, i) => {
      const address = assertNonEmptyString(w, "INVALID_WALLETS", `wallets[${i}]`);
      if (address.length > 64)
        throw new HaccValidationError("INVALID_WALLETS", `wallets[${i}] is longer than 64.`);
      return address;
    })
  };
}
function ledgerWalletIds(ids) {
  if (ids === undefined)
    return;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > HACC_LEDGER_EXPORT_WALLETS_MAX) {
    throw new HaccValidationError("INVALID_WALLET_IDS", `wallet_ids must hold 1 to ${HACC_LEDGER_EXPORT_WALLETS_MAX} wallet ids.`);
  }
  return ids.map((id, i) => String(assertId(id, `wallet_ids[${i}]`)));
}
var LEDGER_ADDRESS = /^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|0x[0-9a-fA-F]{40})$/;
function ledgerAddresses(addresses) {
  if (addresses === undefined)
    return;
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > HACC_LEDGER_EXPORT_WALLETS_MAX) {
    throw new HaccValidationError("INVALID_ADDRESSES", `addresses must hold 1 to ${HACC_LEDGER_EXPORT_WALLETS_MAX} wallet addresses.`);
  }
  return addresses.map((raw, i) => {
    const address = typeof raw === "string" ? raw.trim() : "";
    if (!LEDGER_ADDRESS.test(address)) {
      throw new HaccValidationError("INVALID_ADDRESSES", `addresses[${i}] is not a Solana or 0x wallet address.`);
    }
    return address;
  });
}
function createHaccClient(options) {
  const base = new URL(options.apiUrl ?? CANDLE_DATA_DEFAULT_URL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new HaccValidationError("HACC_URL_INVALID", "Candle Data needs an HTTPS URL without credentials, query or fragment.");
  }
  const root = base.toString().replace(/\/+$/, "");
  const wsRoot = root.replace(/^https:/, "wss:");
  const doFetch = options.fetch ?? globalThis.fetch;
  const callMs = options.callTimeoutMs ?? HACC_CALL_TIMEOUT_MS;
  const authMode = options.authHeader ?? "bearer";
  if (options.pay !== undefined && options.pay !== HACC_PAY_X402) {
    throw new HaccValidationError("INVALID_PAY", `pay takes only "${HACC_PAY_X402}".`);
  }
  const payHeaders = options.pay === HACC_PAY_X402 ? { [HACC_PAY_HEADER]: HACC_PAY_X402 } : {};
  function authHeaders() {
    return authMode === "x-api-key" ? { "x-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` };
  }
  async function fetchWithX402(method, path, opts) {
    const url = `${root}${path}`;
    const executeOnce = async (paymentHeader) => {
      const controller = new AbortController;
      let timedOut = false;
      const onExternalAbort = () => controller.abort();
      if (opts.signal) {
        if (opts.signal.aborted)
          controller.abort();
        else
          opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, opts.timeoutMs) : undefined;
      try {
        return await doFetch(url, {
          method,
          redirect: opts.redirect ?? "error",
          signal: controller.signal,
          headers: {
            ...authHeaders(),
            accept: opts.accept,
            ...opts.body !== undefined ? { "content-type": "application/json" } : {},
            ...opts.extraHeaders ?? {},
            ...payHeaders,
            ...paymentHeader !== undefined ? { "X-PAYMENT": paymentHeader } : {}
          },
          ...opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}
        });
      } catch (err) {
        const route = routeOf(method, path);
        if (timedOut) {
          throw new HaccApiError(`Candle Data ${route} timed out after ${formatSeconds(opts.timeoutMs ?? 0)}.`, 0, "TIMEOUT", undefined, route);
        }
        if (opts.signal?.aborted)
          throw new HaccApiError(`Candle Data ${route} was aborted.`, 0, "ABORTED", undefined, route);
        throw new HaccApiError(err instanceof Error && err.message ? `Could not reach Candle Data for ${route}: ${err.message}` : `Could not reach Candle Data for ${route}.`, 0, "NETWORK_ERROR", undefined, route);
      } finally {
        if (timer !== undefined)
          clearTimeout(timer);
        if (opts.signal)
          opts.signal.removeEventListener("abort", onExternalAbort);
      }
    };
    let response = await executeOnce();
    if (response.status === 402) {
      const offer = await parseX402Offer(response, url, method);
      if (!options.onPaymentRequired) {
        throw paymentErrorFromOffer(offer);
      }
      const payment = await options.onPaymentRequired(offer);
      if (!payment || payment.trim().length === 0) {
        throw paymentErrorFromOffer(offer);
      }
      response = await executeOnce(payment.trim());
      if (response.status === 402) {
        const secondOffer = await parseX402Offer(response, url, method);
        throw paymentErrorFromOffer(secondOffer);
      }
    }
    return response;
  }
  async function fetchPresigned(url, accept, route) {
    const controller = new AbortController;
    const timer = setTimeout(() => controller.abort(), callMs);
    try {
      return await doFetch(url, { method: "GET", redirect: "error", signal: controller.signal, headers: { accept } });
    } catch (err) {
      throw new HaccApiError(controller.signal.aborted ? `The download Candle Data ${route} redirected to timed out after ${formatSeconds(callMs)}.` : `Could not reach the download Candle Data ${route} redirected to${err instanceof Error && err.message ? `: ${err.message}` : "."}`, 0, controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR", undefined, route);
    } finally {
      clearTimeout(timer);
    }
  }
  async function callJson(method, path, body) {
    const route = routeOf(method, path);
    const response = await fetchWithX402(method, path, {
      accept: "application/json",
      body,
      timeoutMs: callMs
    });
    const received = await response.json().catch(() => {
      return;
    });
    if (!response.ok) {
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
      const message = isRecord(received) && typeof received.error === "string" ? received.error : isRecord(received) && typeof received.message === "string" ? received.message : `Candle Data ${route} failed (${response.status}).`;
      throw new HaccApiError(message, response.status, code, received, route);
    }
    if (!isRecord(received)) {
      throw new HaccApiError(`Candle Data ${route} returned an unreadable JSON response.`, response.status, "BAD_RESPONSE", received, route);
    }
    return received;
  }
  async function callNoContent(method, path) {
    const route = routeOf(method, path);
    const response = await fetchWithX402(method, path, {
      accept: "application/json",
      timeoutMs: callMs
    });
    if (response.status === 204)
      return;
    const received = await response.json().catch(() => {
      return;
    });
    if (!response.ok) {
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
      const message = isRecord(received) && typeof received.error === "string" ? received.error : isRecord(received) && typeof received.message === "string" ? received.message : `Candle Data ${route} failed (${response.status}).`;
      throw new HaccApiError(message, response.status, code, received, route);
    }
  }
  async function datasetManifest(search, period) {
    const body = await callJson("GET", `/v1/datasets${search}`);
    const manifest = asManifest(body, period);
    if (!manifest) {
      throw new HaccApiError("Candle Data GET /v1/datasets returned a manifest without datasets and their files.", 200, "BAD_RESPONSE", body, "GET /v1/datasets");
    }
    return manifest;
  }
  async function openDatasetFile(params) {
    const dataset = assertDatasetName(params.dataset);
    assertChain(params.chain);
    if (params.hour !== undefined && params.day !== undefined) {
      throw new HaccValidationError("INVALID_DAY", "name a file by its day or its hour, not both.");
    }
    const hour = params.hour === undefined ? undefined : assertUtcHour(params.hour);
    const day = hour === undefined ? assertUtcDay(params.day) : hour.slice(0, 10);
    if (params.schema_version !== undefined && !/^[\w.-]{1,64}$/.test(params.schema_version)) {
      throw new HaccValidationError("INVALID_SCHEMA_VERSION", "schema_version must be 1 to 64 characters.");
    }
    const path = `/v1/datasets/${dataset}/${params.chain}/${hour ?? day}${buildSearch({
      schema_version: params.schema_version
    })}`;
    const route = routeOf("GET", path);
    const accept = "application/vnd.apache.parquet, application/octet-stream, application/json";
    let response = await fetchWithX402("GET", path, { accept, timeoutMs: callMs, redirect: "manual" });
    const headers = response.headers;
    if (REDIRECTS.has(response.status)) {
      const location = headers.get("location");
      const target = location ? new URL(location, `${root}${path}`) : null;
      if (target?.protocol !== "https:") {
        throw new HaccApiError(`Candle Data ${route} redirected to a download that is not https.`, response.status, "BAD_REDIRECT", undefined, route);
      }
      response = await fetchPresigned(target.toString(), accept, route);
    }
    if (!response.ok) {
      const received = await response.json().catch(() => {
        return;
      });
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
      const message = isRecord(received) && typeof received.error === "string" ? received.error : `Candle Data ${route} failed (${response.status}).`;
      throw new HaccApiError(message, response.status, code, received, route);
    }
    const whole = (value) => {
      const n = Number(value ?? Number.NaN);
      return Number.isSafeInteger(n) ? n : null;
    };
    const reducer = headers.get("x-dataset-reducer-version");
    return {
      route,
      status: response.status,
      file: {
        dataset,
        chain: params.chain,
        day,
        ...hour !== undefined ? { hour } : {},
        schema_version: headers.get("x-dataset-schema-version") ?? params.schema_version ?? null,
        ...reducer !== null ? { reducer_version: reducer } : {},
        rows: whole(headers.get("x-dataset-rows")),
        sha256: headers.get("x-dataset-sha256")?.toLowerCase() ?? null,
        bytes: whole(response.headers.get("content-length")),
        body: readBody(response, callMs, route)
      }
    };
  }
  function streamQuery(opts, cursor) {
    const query2 = {};
    for (const name of HACC_SIGNALS_STREAM_FILTERS) {
      query2[name] = name === "after_id" ? cursor : opts[name];
    }
    return buildSearch(query2);
  }
  async function* wsConnection(opts, cursor) {
    const factory = opts.webSocket ?? options.webSocket ?? ((url, headers) => {
      const WsCtor = globalThis.WebSocket;
      if (typeof WsCtor !== "function") {
        throw new HaccApiError("WebSocket is not available in this runtime.", 0, "WEBSOCKET_UNAVAILABLE");
      }
      return new WsCtor(url, { headers });
    });
    const path = opts.me ? "/v1/me/signals/stream" : "/v1/signals/stream";
    const ws = factory(`${wsRoot}${path}${streamQuery(opts, cursor)}`, authHeaders());
    const queue = [];
    let wake = null;
    const push = (item) => {
      queue.push(item);
      const fn = wake;
      wake = null;
      fn?.();
    };
    const onMessage = (rawEvent) => {
      const data = isRecord(rawEvent) && "data" in rawEvent ? rawEvent.data : rawEvent;
      const text = typeof data === "string" ? data : data instanceof Uint8Array ? new TextDecoder().decode(data) : String(data ?? "");
      const parsed = parseSignalStreamPayload(undefined, text);
      if (parsed)
        push(parsed);
    };
    const onError = (err) => {
      const message = isRecord(err) && typeof err.message === "string" ? err.message : "Signal WebSocket connection error.";
      push({ __done: true, error: new HaccApiError(message, 0, "WEBSOCKET_ERROR") });
    };
    const onClose = () => push({ __done: true });
    const onAbort = () => {
      ws.close(1000, "aborted");
      push({ __done: true });
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise((resolve2) => {
            wake = resolve2;
          });
        }
        const next = queue.shift();
        if (!next)
          continue;
        if ("__done" in next) {
          if (next.error)
            throw next.error;
          return;
        }
        yield next;
      }
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      ws.removeEventListener?.("message", onMessage);
      ws.removeEventListener?.("error", onError);
      ws.removeEventListener?.("close", onClose);
      ws.close(1000, "done");
    }
  }
  async function* sseConnection(opts, cursor) {
    const path = opts.me ? "/v1/me/signals/events" : "/v1/signals/events";
    const response = await fetchWithX402("GET", `${path}${streamQuery(opts, cursor)}`, {
      accept: "text/event-stream",
      extraHeaders: cursor !== undefined ? { "last-event-id": String(cursor) } : undefined,
      signal: opts.signal
    });
    if (!response.ok) {
      const received = await response.json().catch(() => {
        return;
      });
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
      const message = isRecord(received) && typeof received.error === "string" ? received.error : `Candle Data GET ${path} failed (${response.status}).`;
      throw new HaccApiError(message, response.status, code, received, `GET ${path}`);
    }
    if (!response.body) {
      throw new HaccApiError("Signal stream response had no body.", response.status, "BAD_RESPONSE");
    }
    yield* parseSseStream(response.body, opts.signal);
  }
  async function* streamResumable(opts, connect) {
    const maxEvents = opts.maxEvents;
    const maxReconnects = opts.reconnect ? opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS : 0;
    const seen = opts.reconnect ? new RecentIds(STREAM_SEEN_IDS) : undefined;
    const now = options.now ?? Date.now;
    let emitted = 0;
    let attempt = 0;
    let cursor = opts.after_id;
    while (true) {
      if (opts.signal?.aborted)
        return;
      if (maxEvents !== undefined && emitted >= maxEvents)
        return;
      let failure;
      const openedAt = now();
      try {
        for await (const raw of connect(cursor)) {
          const ev = seen ? unseen(raw, seen) : raw;
          if (!ev)
            continue;
          const nextId = extractEventId(ev);
          if (nextId !== undefined)
            cursor = nextId;
          attempt = 0;
          if (ev.type === "gap")
            opts.onGap?.(ev);
          yield ev;
          emitted++;
          if (maxEvents !== undefined && emitted >= maxEvents)
            return;
        }
      } catch (err) {
        if (opts.signal?.aborted)
          return;
        if (!opts.reconnect || !retryableStreamError(err))
          throw err;
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (opts.signal?.aborted)
        return;
      if (now() - openedAt >= STREAM_HEALTHY_MS)
        attempt = 0;
      if (attempt >= maxReconnects) {
        if (failure)
          throw failure;
        return;
      }
      attempt++;
      const delayMs = attempt === 1 && !failure ? 0 : Math.min(STREAM_BACKOFF_MAX_MS, 1000 * 2 ** (attempt - 1));
      opts.onReconnect?.({
        attempt,
        ...cursor !== undefined ? { after_id: cursor } : {},
        delay_ms: delayMs,
        ...failure ? { error: failure } : {}
      });
      if (delayMs > 0)
        await sleep(delayMs, opts.signal);
    }
  }
  async function sleep(ms, signal) {
    if (options.sleep)
      return options.sleep(ms);
    await new Promise((resolve2) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve2();
      }
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  function streamFor(opts) {
    if (opts.chain !== undefined)
      assertChain(opts.chain);
    assertStreamPatterns(opts.pattern);
    const excludeFlags = normalizeExcludeFlags(opts.exclude_flags);
    assertRangeNumber(opts.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h");
    assertRangeNumber(opts.maxEvents, 1, Number.MAX_SAFE_INTEGER, "INVALID_MAX_EVENTS", "maxEvents", true);
    assertOneOf(opts.quality, HACC_SIGNAL_QUALITIES, "INVALID_QUALITY", "quality");
    assertCapAndAge(opts);
    if (opts.maxReconnects !== undefined && opts.maxReconnects !== Number.POSITIVE_INFINITY && !(Number.isSafeInteger(opts.maxReconnects) && opts.maxReconnects >= 0)) {
      throw new HaccValidationError("INVALID_MAX_RECONNECTS", "maxReconnects must be a whole number or Infinity.");
    }
    const normalizedOpts = excludeFlags !== undefined ? { ...opts, exclude_flags: excludeFlags } : opts;
    return streamResumable(normalizedOpts, (cursor) => normalizedOpts.transport === "ws" ? wsConnection(normalizedOpts, cursor) : sseConnection(normalizedOpts, cursor));
  }
  return {
    signals: {
      list(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`);
        }
        const excludeFlags = normalizeExcludeFlags(params.exclude_flags);
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h");
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        assertOneOf(params.quality, HACC_SIGNAL_QUALITIES, "INVALID_QUALITY", "quality");
        assertOneOf(params.order, HACC_SIGNAL_ORDERS, "INVALID_ORDER", "order");
        assertOneOf(params.age, HACC_SIGNAL_AGES, "INVALID_AGE", "age");
        assertOneOf(params.collapse, HACC_SIGNAL_COLLAPSES, "INVALID_COLLAPSE", "collapse");
        assertCapAndAge(params);
        assertRangeNumber(params.slice, 1, Number.MAX_SAFE_INTEGER, "INVALID_SLICE", "slice", true);
        if (params.collapse !== undefined && (params.group_by !== undefined || params.after_id !== undefined)) {
          throw new HaccValidationError("INVALID_COLLAPSE", "collapse cannot be combined with group_by or after_id.");
        }
        const query2 = {};
        for (const name of HACC_SIGNALS_LIST_PARAMS) {
          query2[name] = name === "exclude_flags" ? excludeFlags : name === "with_scores" ? params.with_scores || undefined : params[name];
        }
        return callJson("GET", `/v1/signals${buildSearch(query2)}`);
      },
      risk(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.pattern !== undefined && !isHaccRiskPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_RISK_PATTERNS.join(", ")}.`);
        }
        if (params.severity !== undefined && !isHaccRiskSeverity(params.severity)) {
          throw new HaccValidationError("INVALID_SEVERITY", `severity must be one of: ${HACC_RISK_SEVERITIES.join(", ")}.`);
        }
        const excludeFlags = normalizeExcludeFlags(params.exclude_flags);
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/signals/risk${buildSearch({
          chain: params.chain,
          pattern: params.pattern,
          asset: params.asset,
          severity: params.severity,
          exclude_flags: excludeFlags,
          since: params.since,
          until: params.until,
          after: params.after,
          after_id: params.after_id,
          order: params.order,
          limit: params.limit,
          offset: params.offset
        })}`);
      },
      scores(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`);
        }
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h");
        assertRangeNumber(params.signal_id, 1, Number.MAX_SAFE_INTEGER, "INVALID_SIGNAL_ID", "signal_id", true);
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/signals/scores${buildSearch({
          since: params.since,
          until: params.until,
          chain: params.chain,
          pattern: params.pattern,
          min_score_1h: params.min_score_1h,
          model_version: params.model_version,
          signal_id: params.signal_id,
          limit: params.limit,
          offset: params.offset
        })}`);
      },
      tradeSignals(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.status !== undefined && !isHaccTradeSignalStatus(params.status)) {
          throw new HaccValidationError("INVALID_STATUS", `status must be one of: ${HACC_TRADE_SIGNAL_STATUSES.join(", ")}.`);
        }
        if (params.side !== undefined && !isHaccTradeSignalSide(params.side)) {
          throw new HaccValidationError("INVALID_SIDE", `side must be one of: ${HACC_TRADE_SIGNAL_SIDES.join(", ")}.`);
        }
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/trade-signals${buildSearch({
          status: params.status,
          side: params.side,
          source_agent: params.source_agent,
          chain: params.chain,
          asset_address: params.asset_address,
          since: params.since,
          limit: params.limit,
          offset: params.offset
        })}`);
      },
      catalog(params = {}) {
        if (params.pattern !== undefined && !isHaccCatalogPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_CATALOG_PATTERNS.join(", ")}.`);
        }
        return callJson("GET", `/v1/signals/catalog${buildSearch({ pattern: params.pattern })}`);
      },
      stream(opts = {}) {
        return streamFor(opts);
      },
      health() {
        return callJson("GET", "/v1/signals/health");
      },
      scorecard(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        assertOneOf(params.horizon, HACC_SCORECARD_HORIZONS, "INVALID_HORIZON", "horizon");
        assertOneOf(params.entry, HACC_SCORECARD_ENTRIES, "INVALID_ENTRY", "entry");
        assertOneOf(params.status, HACC_SCORECARD_STATUSES, "INVALID_STATUS", "status");
        assertOneOf(params.measure, HACC_SCORECARD_MEASURES, "INVALID_MEASURE", "measure");
        assertOneOf(params.veto, HACC_SCORECARD_VETOES, "INVALID_VETO", "veto");
        assertRangeNumber(params.rule_id, 1, Number.MAX_SAFE_INTEGER, "INVALID_RULE", "rule_id", true);
        assertRangeNumber(params.limit, 1, HACC_SCORECARD_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/signals/scorecard${buildSearch({
          pattern: params.pattern,
          rule_id: params.rule_id,
          wallet_group: params.wallet_group,
          age_band: params.age_band,
          mcap_band: params.mcap_band,
          chain: params.chain,
          horizon: params.horizon,
          entry: params.entry,
          status: params.status,
          measure: params.measure,
          veto: params.veto,
          limit: params.limit,
          offset: params.offset
        })}`);
      }
    },
    slices: {
      count(input) {
        assertChain(input?.chain);
        if (input.at !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(input.at) || Number.isNaN(Date.parse(input.at)))) {
          throw new HaccValidationError("INVALID_AT", "at must be an ISO date-time with a zone, e.g. 2026-12-01T00:00:00Z.");
        }
        const body = sliceMembers(input);
        return callJson("POST", "/v1/slices/count", {
          chain: input.chain,
          ...body,
          ...input.at !== undefined ? { at: input.at } : {}
        });
      },
      create(input) {
        const name = assertNonEmptyString(input?.name, "INVALID_NAME", "name");
        if (name.length > HACC_NAME_MAX) {
          throw new HaccValidationError("INVALID_NAME", `name must be at most ${HACC_NAME_MAX} characters.`);
        }
        assertChain(input.chain);
        return callJson("POST", "/v1/slices", { name, chain: input.chain, ...sliceMembers(input) });
      },
      list() {
        return callJson("GET", "/v1/slices");
      },
      get(id, opts = {}) {
        const sliceId = assertId(id, "id");
        return callJson("GET", `/v1/slices/${sliceId}${buildSearch({ at: opts.at })}`);
      },
      delete(id) {
        const sliceId = assertId(id, "id");
        return callJson("DELETE", `/v1/slices/${sliceId}`);
      },
      coverage(id, opts = {}) {
        const sliceId = assertId(id, "id");
        return callJson("GET", `/v1/slices/${sliceId}/coverage${buildSearch({ from: opts.from, to: opts.to })}`);
      },
      backtest(id, input) {
        const sliceId = assertId(id, "id");
        const from = assertNonEmptyString(input?.from, "INVALID_WINDOW", "from");
        const to = assertNonEmptyString(input?.to, "INVALID_WINDOW", "to");
        if (!isRecord(input.exit))
          throw new HaccValidationError("INVALID_EXIT", "exit must be an object.");
        if (input.exit.scale_out !== undefined) {
          const problem = haccScaleOutProblem(input.exit.scale_out, input.exit.take_profit_pct);
          if (problem)
            throw new HaccValidationError("INVALID_SCALE_OUT", problem);
        }
        if (input.sizing !== undefined) {
          if (!isRecord(input.sizing))
            throw new HaccValidationError("INVALID_SIZING", "sizing must be an object.");
          assertRangeNumber(input.sizing.max_concurrent, 1, Number.MAX_SAFE_INTEGER, "INVALID_SIZING", "sizing.max_concurrent", true);
          assertPositiveNumber(input.sizing.usd_per_trade, "INVALID_SIZING", "sizing.usd_per_trade");
        }
        return callJson("POST", `/v1/slices/${sliceId}/backtest`, {
          from,
          to,
          exit: input.exit,
          ...input.entry !== undefined ? { entry: input.entry } : {},
          ...input.sizing !== undefined ? { sizing: input.sizing } : {},
          ...input.cost !== undefined ? { cost: input.cost } : {}
        });
      },
      scorecard(id) {
        const sliceId = assertId(id, "id");
        return callJson("POST", `/v1/slices/${sliceId}/scorecard`, {});
      },
      live(id, opts = {}) {
        const sliceId = assertId(id, "id");
        const groupName = opts.group_name?.trim();
        if (opts.group_name !== undefined && (!groupName || groupName.length > HACC_NAME_MAX)) {
          throw new HaccValidationError("INVALID_NAME", `group_name must be 1 to ${HACC_NAME_MAX} characters.`);
        }
        return callJson("POST", `/v1/slices/${sliceId}/live`, groupName ? { group_name: groupName } : {});
      },
      stream(id, opts = {}) {
        const sliceId = assertId(id, "id");
        return async function* sliceStream() {
          const got = await callJson("GET", `/v1/slices/${sliceId}`);
          const slice = isRecord(got.slice) ? got.slice : {};
          const groupId = slice.group_id;
          if (typeof groupId !== "number") {
            throw new HaccApiError(`Slice ${sliceId} is not live. Take it live first; its signals then arrive on your personal stream.`, 409, "SLICE_NOT_LIVE", got, `GET /v1/slices/${sliceId}`);
          }
          const mine = await callJson("GET", "/v1/me/groups");
          const groups = Array.isArray(mine.groups) ? mine.groups.filter(isRecord) : [];
          const group = groups.find((g) => Number(g.id) === groupId);
          if (!group || typeof group.name !== "string") {
            throw new HaccApiError(`Slice ${sliceId}'s group ${groupId} is not among your groups.`, 404, "SLICE_GROUP_NOT_FOUND", mine, "GET /v1/me/groups");
          }
          yield* streamFor({ ...opts, me: true, group: group.name });
        }();
      }
    },
    groups: {
      list(params = {}) {
        if (params.q !== undefined && (params.q.length < 1 || params.q.length > HACC_NAME_MAX)) {
          throw new HaccValidationError("INVALID_QUERY", `q must be 1 to ${HACC_NAME_MAX} characters.`);
        }
        assertOneOf(params.sort, HACC_GROUP_SORTS, "INVALID_SORT", "sort");
        assertRangeNumber(params.limit, 1, HACC_GROUPS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/groups${buildSearch({ q: params.q, sort: params.sort, limit: params.limit, offset: params.offset })}`);
      },
      get(id) {
        const groupId = assertId(id, "id");
        return callJson("GET", `/v1/groups/${groupId}`);
      },
      mine() {
        return callJson("GET", "/v1/me/groups");
      }
    },
    pit: {
      attributes() {
        return callJson("GET", "/v1/pit/attributes");
      },
      wallet(address, opts = {}) {
        const clean = assertPitAddress(address, "address");
        if (opts.chain !== undefined)
          assertChain(opts.chain);
        assertMoment(opts.at, "at");
        return callJson("GET", `/v1/pit/wallets/${encodeURIComponent(clean)}${buildSearch({ chain: opts.chain, as_of: opts.at })}`);
      },
      firstBuyers(params) {
        if (params.mint === undefined === (params.wallet === undefined)) {
          throw new HaccValidationError("INVALID_FIRST_BUYERS", "first buyers take exactly one of mint or wallet.");
        }
        const mint = params.mint === undefined ? undefined : assertPitAddress(params.mint, "mint");
        const wallet = params.wallet === undefined ? undefined : assertPitAddress(params.wallet, "wallet");
        if (mint !== undefined && (params.since !== undefined || params.cursor !== undefined)) {
          throw new HaccValidationError("INVALID_FIRST_BUYERS", "since and cursor page a wallet's entries; a launch has at most 20 buyers.");
        }
        if (params.chain !== undefined)
          assertChain(params.chain);
        assertMoment(params.at, "at");
        assertMoment(params.since, "since");
        assertRangeNumber(params.limit, 1, HACC_FIRST_BUYERS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        if (params.cursor !== undefined && (params.cursor.length < 1 || params.cursor.length > 1024)) {
          throw new HaccValidationError("INVALID_CURSOR", "cursor must be 1 to 1024 characters.");
        }
        return callJson("GET", `/v1/pit/first-buyers${buildSearch({
          mint,
          wallet,
          chain: params.chain,
          as_of: params.at,
          since: params.since,
          limit: params.limit,
          cursor: params.cursor
        })}`);
      }
    },
    datasets: {
      async list(params = {}) {
        const dataset = params.dataset === undefined ? undefined : assertDatasetName(params.dataset);
        if (params.chain !== undefined)
          assertChain(params.chain);
        return datasetManifest(buildSearch({ dataset, chain: params.chain }), "day");
      },
      async hours(params = {}) {
        const dataset = params.dataset === undefined ? undefined : assertDatasetName(params.dataset);
        if (params.chain !== undefined)
          assertChain(params.chain);
        const { from, to } = dayRange(params, Number.POSITIVE_INFINITY, "a range");
        return datasetManifest(buildSearch({ period: "hour", dataset, chain: params.chain, from, to }), "hour");
      },
      async open(params) {
        return (await openDatasetFile(params)).file;
      },
      async download(params) {
        const expected = params.sha256?.toLowerCase();
        if (expected !== undefined && !SHA256_HEX.test(expected)) {
          throw new HaccValidationError("INVALID_SHA256", "sha256 must be 64 hex characters.");
        }
        const { file, route, status } = await openDatasetFile(params);
        const { body, bytes: _bytes, sha256: sent, ...facts } = file;
        const data = await readWhole(body);
        const sha256 = await sha256Hex(data);
        const want = expected ?? sent ?? undefined;
        if (want !== undefined && sha256 !== want) {
          throw new HaccApiError(`Candle Data ${route} sent a file whose sha256 is ${sha256}, not ${want}.`, status, "DATASET_SHA256_MISMATCH", { expected: want, received: sha256, bytes: data.byteLength }, route);
        }
        return { ...facts, sha256, data };
      }
    },
    preflight: {
      get(chain, mint, opts = {}) {
        assertChain(chain);
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint");
        assertPositiveNumber(opts.usd, "INVALID_USD", "usd");
        return callJson("GET", `/v1/preflight/${encodeURIComponent(chain)}/${encodeURIComponent(cleanMint)}${buildSearch({
          usd: opts.usd,
          fresh: opts.fresh ? "true" : undefined
        })}`);
      },
      batch(items, opts = {}) {
        if (!Array.isArray(items) || items.length === 0) {
          throw new HaccValidationError("BATCH_EMPTY", "preflight batch requires at least 1 item.");
        }
        if (items.length > HACC_BATCH_MAX) {
          throw new HaccValidationError("BATCH_LIMIT_EXCEEDED", `preflight batch supports at most ${HACC_BATCH_MAX} items per request (received ${items.length}).`);
        }
        assertPositiveNumber(opts.usd, "INVALID_USD", "usd");
        const normalized = items.map((item, i) => {
          assertChain(item.chain, `items[${i}].chain`);
          const cleanMint = assertNonEmptyString(item.mint, "INVALID_MINT", `items[${i}].mint`);
          assertPositiveNumber(item.usd, "INVALID_USD", `items[${i}].usd`);
          return {
            chain: item.chain,
            mint: cleanMint,
            ...item.usd !== undefined ? { usd: item.usd } : opts.usd !== undefined ? { usd: opts.usd } : {}
          };
        });
        return callJson("POST", "/v1/preflight/batch", {
          items: normalized,
          ...opts.fresh ? { fresh: true } : {}
        });
      }
    },
    market: {
      prices(chain, addresses) {
        assertChain(chain);
        const list = assertBatchList(addresses, "addresses");
        return callJson("GET", `/v1/market/prices${buildSearch({ chain, addresses: list })}`);
      },
      tokensBatch(chain, addresses) {
        assertChain(chain);
        const list = assertBatchList(addresses, "addresses");
        return callJson("POST", "/v1/tokens/batch", { chain, addresses: list });
      },
      developerTrades(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint");
        if (opts.chain !== undefined)
          assertChain(opts.chain);
        assertRangeNumber(opts.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/developer-trades${buildSearch({
          chain: opts.chain,
          limit: opts.limit
        })}`);
      },
      riskReport(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint");
        if (opts.chain !== undefined)
          assertChain(opts.chain);
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/risk-report${buildSearch({
          chain: opts.chain,
          fresh: opts.fresh ? "true" : undefined
        })}`);
      },
      tradeFee(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint");
        if (opts.chain !== undefined)
          assertChain(opts.chain);
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/trade-fee${buildSearch({ chain: opts.chain })}`);
      },
      clusters(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        assertRangeNumber(params.min_size, 1, HACC_CLUSTER_MIN_SIZE_MAX, "INVALID_MIN_SIZE", "min_size", true);
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/discovery/clusters${buildSearch({
          chain: params.chain,
          wallet: params.wallet,
          min_size: params.min_size,
          limit: params.limit,
          offset: params.offset
        })}`);
      },
      regime(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        return callJson("GET", `/v1/market/regime${buildSearch({ chain: params.chain })}`);
      },
      regimeHistory(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        assertRangeNumber(params.limit, 1, HACC_REGIME_HISTORY_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/market/regime/history${buildSearch({
          chain: params.chain,
          since: params.since,
          until: params.until,
          limit: params.limit
        })}`);
      },
      metaClusters(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.window !== undefined && !isHaccMetaClusterWindow(params.window)) {
          throw new HaccValidationError("INVALID_WINDOW", `window must be one of: ${HACC_META_CLUSTER_WINDOWS.join(", ")}.`);
        }
        assertRangeNumber(params.min_cluster_size, HACC_META_CLUSTER_SIZE_MIN, HACC_META_CLUSTER_SIZE_MAX, "INVALID_MIN_SIZE", "min_cluster_size", true);
        assertRangeNumber(params.limit, 1, HACC_INTEL_SHORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/launches/meta-clusters${buildSearch({
          chain: params.chain,
          window: params.window,
          min_cluster_size: params.min_cluster_size,
          limit: params.limit
        })}`);
      },
      launchMarks(params = {}) {
        if (params.offset_s !== undefined && !isHaccLaunchMarkOffset(params.offset_s)) {
          throw new HaccValidationError("INVALID_OFFSET_S", `offset_s must be one of: ${HACC_LAUNCH_MARK_OFFSETS.join(", ")}.`);
        }
        if (params.coverage !== undefined && params.coverage !== "full" && params.coverage !== "partial") {
          throw new HaccValidationError("INVALID_COVERAGE", "coverage must be one of: full, partial.");
        }
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/launches/marks${buildSearch({
          mint: params.mint,
          offset_s: params.offset_s,
          pool: params.pool,
          coverage: params.coverage,
          since: params.since,
          until: params.until,
          limit: params.limit,
          offset: params.offset
        })}`);
      },
      tokenLaunchMarks(mint) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint");
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/launch-marks`);
      },
      holderQuality(mint) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint");
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/holder-quality`);
      },
      runnerHours(params = {}) {
        return callJson("GET", `/v1/market/runner-hours${buildSearch({ weeks: params.weeks })}`);
      },
      runnerHourTokens(params) {
        return callJson("GET", `/v1/market/runner-hours/tokens${buildSearch({ hours: params.hours, limit: params.limit, offset: params.offset })}`);
      }
    },
    hood: {
      equitySpreads(params = {}) {
        assertRangeNumber(params.min_abs_spread_bps, 0, 1e5, "INVALID_SPREAD_BPS", "min_abs_spread_bps", true);
        assertRangeNumber(params.dislocation_threshold_bps, 1, 50000, "INVALID_DISLOCATION_BPS", "dislocation_threshold_bps", true);
        assertRangeNumber(params.hours, 1, HACC_HOOD_HOURS_MAX, "INVALID_HOURS", "hours", true);
        assertRangeNumber(params.limit, 1, HACC_INTEL_SHORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/hood/equities/spreads${buildSearch({
          symbol: params.symbol,
          min_abs_spread_bps: params.min_abs_spread_bps,
          dislocated_only: params.dislocated_only,
          dislocation_threshold_bps: params.dislocation_threshold_bps,
          hours: params.hours,
          include_history: params.include_history,
          limit: params.limit
        })}`);
      },
      crossChainFlows(params = {}) {
        assertRangeNumber(params.hours, 1, HACC_HOOD_HOURS_MAX, "INVALID_HOURS", "hours", true);
        if (params.min_net_inflow_usd !== undefined && !Number.isFinite(params.min_net_inflow_usd)) {
          throw new HaccValidationError("INVALID_MIN_INFLOW", "min_net_inflow_usd must be a finite number.");
        }
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/hood/cross-chain-flows${buildSearch({
          hours: params.hours,
          token: params.token,
          exclude_payer_burst: params.exclude_payer_burst,
          min_net_inflow_usd: params.min_net_inflow_usd,
          include_mirrors: params.include_mirrors,
          limit: params.limit
        })}`);
      },
      venueMix(params = {}) {
        const effectiveHours = params.hours ?? params.window_hours;
        assertRangeNumber(effectiveHours, 1, HACC_HOOD_VENUE_HOURS_MAX, "INVALID_HOURS", "hours", true);
        if (params.venue !== undefined && !isHaccHoodVenue(params.venue)) {
          throw new HaccValidationError("INVALID_VENUE", `venue must be one of: ${HACC_HOOD_VENUES.join(", ")}.`);
        }
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/hood/venue-mix${buildSearch({
          hours: effectiveHours,
          token: params.token,
          venue: params.venue,
          include_hooks: params.include_hooks,
          limit: params.limit
        })}`);
      },
      payerBurstDays(params = {}) {
        if (params.state !== undefined && !isHaccPayerBurstState(params.state)) {
          throw new HaccValidationError("INVALID_STATE", `state must be one of: ${HACC_PAYER_BURST_STATES.join(", ")}.`);
        }
        assertIsoDay(params.from_day, "from_day");
        assertIsoDay(params.to_day, "to_day");
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true);
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/hood/payer-burst-days${buildSearch({
          asset: params.asset,
          state: params.state,
          from_day: params.from_day,
          to_day: params.to_day,
          days: params.days,
          limit: params.limit,
          offset: params.offset
        })}`);
      }
    },
    wallet: {
      leaderboardPnl(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        const effectiveDays = params.days ?? params.window_days;
        if (effectiveDays !== undefined && !isHaccLeaderboardWindow(effectiveDays)) {
          throw new HaccValidationError("INVALID_DAYS", `days must be one of: ${HACC_LEADERBOARD_WINDOWS.join(", ")}.`);
        }
        if (params.sort !== undefined && !isHaccLeaderboardSort(params.sort)) {
          throw new HaccValidationError("INVALID_SORT", `sort must be one of: ${HACC_LEADERBOARD_SORTS.join(", ")}.`);
        }
        const addresses = params.addresses !== undefined ? assertBatchList(params.addresses, "addresses") : undefined;
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/leaderboard/pnl${buildSearch({
          chain: params.chain,
          days: effectiveDays,
          watch_level: params.watch_level,
          sort: params.sort,
          addresses,
          limit: params.limit,
          offset: params.offset
        })}`);
      },
      tokenPnl(address, wallets, opts = {}) {
        const cleanAddress = assertNonEmptyString(address, "INVALID_ADDRESS", "address");
        if (opts.chain !== undefined)
          assertChain(opts.chain);
        const list = assertBatchList(wallets, "wallets");
        return callJson("GET", `/v1/market/token/${encodeURIComponent(cleanAddress)}/wallet-pnl${buildSearch({
          chain: opts.chain,
          wallets: list
        })}`);
      },
      clusters(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        assertIsoDay(params.as_of, "as_of");
        const wallet = params.wallet !== undefined ? assertPitAddress(params.wallet, "wallet") : undefined;
        assertRangeNumber(params.min_size, 1, Number.MAX_SAFE_INTEGER, "INVALID_MIN_SIZE", "min_size", true);
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true);
        return callJson("GET", `/v1/wallet-clusters${buildSearch({
          chain: params.chain,
          as_of: params.as_of,
          wallet,
          min_size: params.min_size,
          limit: params.limit,
          offset: params.offset
        })}`);
      }
    },
    runners: {
      scores(params = {}) {
        assertRunnerChain(params.chain);
        assertIsoDay(params.as_of, "as_of");
        assertRangeNumber(params.limit, 1, HACC_RUNNER_TOP_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        return callJson("GET", `/v1/runner-scores${buildSearch({ chain: params.chain, as_of: params.as_of, limit: params.limit })}`);
      },
      wallet(address, params = {}) {
        const clean = assertPitAddress(address, "address");
        return callJson("GET", `/v1/runner-scores/wallets/${encodeURIComponent(clean)}${runnerWindow(params)}`);
      },
      recall(params = {}) {
        assertOneOf(params.set, HACC_RUNNER_RECALL_SETS, "INVALID_SET", "set");
        return callJson("GET", `/v1/runner-scores/recall${runnerWindow(params, { set: params.set })}`);
      },
      rerank(params = {}) {
        if (params.list !== undefined && (params.list.length < 1 || params.list.length > HACC_RUNNER_LIST_NAME_MAX)) {
          throw new HaccValidationError("INVALID_LIST", `list must be 1 to ${HACC_RUNNER_LIST_NAME_MAX} characters.`);
        }
        return callJson("GET", `/v1/runner-scores/rerank${runnerWindow(params, { list: params.list })}`);
      }
    },
    flow: {
      census(params = {}) {
        assertFlowChain(params.chain);
        assertOneOf(params.period, HACC_FLOW_PERIODS, "INVALID_PERIOD", "period");
        assertRangeNumber(params.limit, 1, HACC_FLOW_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        const start = assertFlowStart(params);
        return callJson("GET", `/v1/flow/census${buildSearch({ period: params.period, start, limit: params.limit, chain: params.chain })}`);
      },
      token(mint, params = {}) {
        assertFlowChain(params.chain);
        const clean = typeof mint === "string" ? mint.trim() : "";
        if (!SOLANA_MINT.test(clean)) {
          throw new HaccValidationError("INVALID_ADDRESS", "mint must be a Solana token address.");
        }
        const range = dayRange(params, HACC_FLOW_TOKEN_MAX_DAYS, "a token's flow");
        return callJson("GET", `/v1/flow/token/${clean}${buildSearch({ ...range, chain: params.chain })}`);
      },
      recall(params = {}) {
        assertFlowChain(params.chain);
        const range = dayRange(params, HACC_FLOW_RECALL_MAX_DAYS, "a recall range");
        return callJson("GET", `/v1/flow/recall${buildSearch({ ...range, chain: params.chain })}`);
      }
    },
    lab: {
      ledgerExport(params = {}) {
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`);
        }
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true);
        assertRangeNumber(params.limit, 1, HACC_LEDGER_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h");
        const walletIds = ledgerWalletIds(params.wallet_ids);
        const addresses = ledgerAddresses(params.addresses);
        const group = params.group === undefined ? undefined : params.group.trim();
        if (group !== undefined && (!group || group.length > HACC_NAME_MAX)) {
          throw new HaccValidationError("INVALID_GROUP", `group must be 1 to ${HACC_NAME_MAX} characters.`);
        }
        if (params.slice_id !== undefined)
          assertId(params.slice_id, "slice_id");
        if (params.min_max_x !== undefined && !(Number.isFinite(params.min_max_x) && params.min_max_x > 0 && params.min_max_x <= HACC_LEDGER_EXPORT_MAX_X_MAX)) {
          throw new HaccValidationError("INVALID_MIN_MAX_X", `min_max_x must be above 0, up to ${HACC_LEDGER_EXPORT_MAX_X_MAX.toLocaleString("en-US")}.`);
        }
        return callJson("GET", `/v1/strategy-lab/ledger-export${buildSearch({
          days: params.days,
          limit: params.limit,
          after_at: params.after_at,
          after_key: params.after_key,
          chain: params.chain,
          source_kind: params.source_kind,
          pattern: params.pattern,
          min_score_1h: params.min_score_1h,
          wallet_ids: walletIds,
          addresses,
          group,
          slice_id: params.slice_id,
          min_max_x: params.min_max_x
        })}`);
      },
      async alphaExport(params = {}) {
        const format = params.format ?? "ndjson";
        if (!isHaccAlphaExportFormat(format)) {
          throw new HaccValidationError("INVALID_FORMAT", `format must be one of: ${HACC_ALPHA_EXPORT_FORMATS.join(", ")}.`);
        }
        if (params.chain !== undefined)
          assertChain(params.chain);
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`);
        }
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true);
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h");
        assertRangeNumber(params.after_id, 1, Number.MAX_SAFE_INTEGER, "INVALID_AFTER_ID", "after_id", true);
        assertRangeNumber(params.limit, 1, HACC_ALPHA_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        const response = await fetchWithX402("GET", `/v1/strategy-lab/alpha-export${buildSearch({
          days: params.days,
          from: params.from,
          to: params.to,
          format,
          chain: params.chain,
          source_kind: params.source_kind,
          pattern: params.pattern,
          min_score_1h: params.min_score_1h,
          after_id: params.after_id,
          limit: params.limit
        })}`, {
          accept: format === "parquet" ? "application/vnd.apache.parquet, application/octet-stream" : "application/x-ndjson, application/json",
          timeoutMs: callMs
        });
        if (!response.ok) {
          const received = await response.json().catch(() => {
            return;
          });
          const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
          const message = isRecord(received) && typeof received.error === "string" ? received.error : `Candle Data GET /v1/strategy-lab/alpha-export failed (${response.status}).`;
          throw new HaccApiError(message, response.status, code, received, "GET /v1/strategy-lab/alpha-export");
        }
        const contentType = response.headers.get("content-type") ?? (format === "parquet" ? "application/octet-stream" : "application/x-ndjson");
        return {
          status: response.status,
          format,
          contentType,
          async bytes() {
            return new Uint8Array(await response.arrayBuffer());
          },
          async text() {
            return await response.text();
          },
          lines() {
            if (format !== "ndjson") {
              throw new HaccValidationError("NOT_NDJSON", "alphaExport().lines() is only available when format is ndjson.");
            }
            if (!response.body) {
              return async function* empty() {
                const raw = await response.text();
                for (const line of raw.split(/\r?\n/)) {
                  const trimmed = line.trim();
                  if (!trimmed)
                    continue;
                  const parsed = JSON.parse(trimmed);
                  if (isRecord(parsed))
                    yield parsed;
                }
              }();
            }
            return parseNdjsonStream(response.body);
          }
        };
      },
      async* alphaExportLines(params = {}) {
        const res = await this.alphaExport({ ...params, format: "ndjson" });
        for await (const row of res.lines()) {
          yield row;
        }
      },
      async launchMarksExport(params = {}) {
        assertRangeNumber(params.limit, 1, HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        if (params.after_at === undefined !== (params.after_mint === undefined)) {
          throw new HaccValidationError("INVALID_CURSOR", "after_at and after_mint go together.");
        }
        const path = `/v1/strategy-lab/launch-marks-export${buildSearch({
          since: params.since,
          until: params.until,
          limit: params.limit,
          after_at: params.after_at,
          after_mint: params.after_mint
        })}`;
        const route = routeOf("GET", path);
        const response = await fetchWithX402("GET", path, {
          accept: "application/x-ndjson, application/json",
          timeoutMs: callMs
        });
        if (!response.ok) {
          const received = await response.json().catch(() => {
            return;
          });
          const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
          const message = isRecord(received) && typeof received.error === "string" ? received.error : `Candle Data ${route} failed (${response.status}).`;
          throw new HaccApiError(message, response.status, code, received, route);
        }
        const rows = [];
        for (const line of (await response.text()).split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed)
            continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            throw new HaccApiError(`Candle Data ${route} sent a malformed NDJSON row.`, 200, "BAD_RESPONSE", trimmed, route);
          }
          if (isRecord(parsed))
            rows.push(parsed);
        }
        const header = (name) => response.headers.get(`x-launch-marks-export-${name}`);
        const nextAt = header("next-after-at");
        const nextMint = header("next-after-mint");
        return {
          schema_version: header("schema-version"),
          row_count: rows.length,
          truncated: header("truncated") === "true",
          ...nextAt && nextMint ? { next_after_at: nextAt, next_after_mint: nextMint } : {},
          rows
        };
      }
    },
    me: {
      async limits() {
        const body = await callJson("GET", "/v1/me/limits");
        if (typeof body.plan !== "string" || !isRecord(body.follows)) {
          throw new HaccApiError("Candle Data GET /v1/me/limits returned an invalid limits payload.", 200, "BAD_RESPONSE", body, "GET /v1/me/limits");
        }
        return body;
      },
      follows: {
        async list() {
          const body = await callJson("GET", "/v1/me/follows");
          if (!Array.isArray(body.follows)) {
            throw new HaccApiError("Candle Data GET /v1/me/follows returned an invalid follows payload.", 200, "BAD_RESPONSE", body, "GET /v1/me/follows");
          }
          return body;
        },
        async add(input) {
          assertChain(input.chain);
          const trimmed = typeof input.address === "string" ? input.address.trim() : "";
          if (!trimmed) {
            throw new HaccValidationError("INVALID_ADDRESS", "address must be a non-empty string.");
          }
          const address = input.chain === "solana" ? trimmed : trimmed.toLowerCase();
          const body = await callJson("POST", "/v1/me/follows", { chain: input.chain, address });
          if (!isRecord(body.follow) || typeof body.already !== "boolean") {
            throw new HaccApiError("Candle Data POST /v1/me/follows returned an invalid follow payload.", 200, "BAD_RESPONSE", body, "POST /v1/me/follows");
          }
          return body;
        },
        async remove(id) {
          if (!Number.isSafeInteger(id) || id <= 0) {
            throw new HaccValidationError("INVALID_ID", "follow id must be a positive integer.");
          }
          await callNoContent("DELETE", `/v1/me/follows/${encodeURIComponent(String(id))}`);
        }
      },
      async signals(params = {}) {
        assertRangeNumber(params.after, 1, Number.MAX_SAFE_INTEGER, "INVALID_AFTER", "after", true);
        assertRangeNumber(params.limit, 1, HACC_ME_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true);
        const body = await callJson("GET", `/v1/me/signals${buildSearch({ after: params.after, limit: params.limit })}`);
        if (!Array.isArray(body.signals)) {
          throw new HaccApiError("Candle Data GET /v1/me/signals returned an invalid signals payload.", 200, "BAD_RESPONSE", body, "GET /v1/me/signals");
        }
        return body;
      }
    }
  };
}

// src/redirect-guard.ts
var REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
var MAX_REDIRECTS = 5;
var CREDENTIAL_HEADERS = ["x-api-key", "authorization"];

class CrossOriginRedirectError extends Error {
  from;
  to;
  constructor(from, to) {
    super(`The API at ${from} redirected to ${to}, another origin. Not followed, so the API key was not sent there.`);
    this.from = from;
    this.to = to;
    this.name = "CrossOriginRedirectError";
  }
}
function hasCredentialHeader(headers) {
  if (!headers)
    return false;
  for (const name of CREDENTIAL_HEADERS) {
    if (headers.has(name))
      return true;
  }
  return false;
}
function keyedRedirectGuard(doFetch) {
  const guarded = async (input, init) => {
    const effectiveRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
    if (effectiveRedirect === "manual") {
      return doFetch(input, init);
    }
    const effectiveHeaders = init?.headers !== undefined ? new Headers(init.headers) : input instanceof Request ? new Headers(input.headers) : undefined;
    if (!hasCredentialHeader(effectiveHeaders)) {
      return doFetch(input, init);
    }
    if (effectiveRedirect === "error") {
      const response = await doFetch(input, init);
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.("location") : null;
      if (location) {
        const from = new URL(input instanceof Request ? input.url : input.toString());
        const target = new URL(location, from);
        if (target.origin !== from.origin)
          throw new CrossOriginRedirectError(from.origin, target.origin);
        throw new Error(`Redirect from ${from.href} to ${target.href} refused (redirect: "error").`);
      }
      return response;
    }
    if (input instanceof Request) {
      const firstReq = new Request(input, { ...init, redirect: "manual" });
      const originalUrl = firstReq.url;
      let currentReq = firstReq;
      let currentMethod = currentReq.method.toUpperCase();
      let retryBody;
      for (let hops = 0;; hops++) {
        const cloneForRetry = hops === 0 && currentMethod !== "GET" && currentMethod !== "HEAD" && currentReq.body !== null ? currentReq.clone() : null;
        const response = await doFetch(currentReq);
        const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.("location") : null;
        if (!location)
          return response;
        const from = new URL(currentReq.url);
        const target = new URL(location, from);
        if (target.origin !== from.origin)
          throw new CrossOriginRedirectError(from.origin, target.origin);
        if (hops >= MAX_REDIRECTS)
          throw new Error(`More than ${MAX_REDIRECTS} redirects from ${originalUrl}`);
        const switchToGet = response.status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD" || (response.status === 301 || response.status === 302) && currentMethod === "POST";
        if (switchToGet) {
          currentMethod = "GET";
          retryBody = undefined;
        } else if (cloneForRetry !== null && retryBody === undefined) {
          retryBody = await cloneForRetry.arrayBuffer();
        }
        currentReq = new Request(target.href, {
          method: currentMethod,
          headers: effectiveHeaders,
          ...retryBody !== undefined ? { body: retryBody } : {},
          signal: currentReq.signal,
          redirect: "manual"
        });
      }
    }
    const url = input.toString();
    let current = url;
    let next = { ...init, redirect: "manual" };
    for (let hops = 0;; hops++) {
      const response = await doFetch(current, next);
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.("location") : null;
      if (!location)
        return response;
      const from = new URL(current);
      const target = new URL(location, from);
      if (target.origin !== from.origin)
        throw new CrossOriginRedirectError(from.origin, target.origin);
      if (hops >= MAX_REDIRECTS)
        throw new Error(`More than ${MAX_REDIRECTS} redirects from ${url}`);
      const method = (next.method ?? "GET").toUpperCase();
      if (response.status === 303 && method !== "GET" && method !== "HEAD" || (response.status === 301 || response.status === 302) && method === "POST") {
        next = { ...next, method: "GET", body: undefined };
      }
      current = target.href;
    }
  };
  return guarded;
}

// src/firehose-stream.ts
var FIREHOSE_EVENT_TYPES = ["trade", "create", "createPool", "migrate", "liquidity", "transfer"];
var FIREHOSE_DEFAULT_EVENTS = ["trade", "create", "createPool", "migrate", "liquidity"];
var FIREHOSE_LIFECYCLE_EVENTS = ["create", "createPool", "migrate"];
var FIREHOSE_SCOPES = ["filtered", "all"];
var FIREHOSE_MINTS_CAP = 500;
var FIREHOSE_WALLETS_CAP = 500;
var FIREHOSE_VENUES_CAP = 32;
var FIREHOSE_BATCH_MIN_MS = 50;
var FIREHOSE_BATCH_MAX_MS = 250;
var FIREHOSE_MIN_USD_FLOOR_FILTERED = 100;
var FIREHOSE_MIN_SOL_FLOOR_FILTERED = 0.5;
var FIREHOSE_TRANSFER_MIN_SOL_FLOOR_FILTERED = 1;
var FIREHOSE_TRANSFER_MIN_USD_FLOOR_FILTERED = 100;
var FIREHOSE_SWAPS_LIMIT_DEFAULT = 50;
var FIREHOSE_SWAPS_LIMIT_MAX = 200;
var FIREHOSE_FLOW_MINTS_MAX = 50;
var FIREHOSE_FLOW_WINDOW_MIN = 5;
var FIREHOSE_FLOW_WINDOW_DEFAULT = 60;
var FIREHOSE_FLOW_WINDOW_MAX = 300;
var DATA_SWAPS_MINTS_CAP = 1000;
var DATA_PRICES_MINTS_CAP = 200;
var FEED_SWAPS_DEFAULT_API_URL = "https://api.alpha.candle.tv";
var FEED_SWAPS_MAX_CHANNELS = 5;
var FEED_SWAPS_DEFAULT_RING_SIZE = 50;
var FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS = 65000;
var FIREHOSE_RECONNECT_BASE_MS = 500;
var FIREHOSE_RECONNECT_MAX_MS = 30000;
var FIREHOSE_RECONNECT_JITTER_RATIO = 0.25;
var FIREHOSE_STREAM_HEALTHY_MS = 30000;
var SOLANA_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
var FIREHOSE_VENUE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
var FIREHOSE_EVENT_SET = new Set(FIREHOSE_EVENT_TYPES);
var FIREHOSE_LIFECYCLE_SET = new Set(FIREHOSE_LIFECYCLE_EVENTS);
var FIREHOSE_SCOPE_SET = new Set(FIREHOSE_SCOPES);
var SEEN_CURSOR_CAP = 2048;
var FEED_SEEN_TX_CAP = 512;
function isValidSolanaMint(value) {
  return typeof value === "string" && SOLANA_BASE58_RE.test(value);
}
function isFirehoseEventType(value) {
  return typeof value === "string" && FIREHOSE_EVENT_SET.has(value);
}
function isFirehoseLifecycleEvent(value) {
  return typeof value === "string" && FIREHOSE_LIFECYCLE_SET.has(value);
}
function isFirehoseScope(value) {
  return typeof value === "string" && FIREHOSE_SCOPE_SET.has(value);
}
function isFirehoseVenueSlug(value) {
  return typeof value === "string" && FIREHOSE_VENUE_SLUG_RE.test(value);
}
function feedSwapChannelFor(mint) {
  if (!isValidSolanaMint(mint)) {
    throw new HaccValidationError("INVALID_MINT", `Invalid Solana mint address: ${mint}`);
  }
  return `swaps:solana:${mint}`;
}
function mergeFeedSwapRing(existing, incoming, maxSize = FEED_SWAPS_DEFAULT_RING_SIZE) {
  const cap = Math.max(1, Math.floor(maxSize));
  const byHash = new Map;
  for (const item of existing) {
    if (item && typeof item.txHash === "string" && item.txHash.length > 0) {
      byHash.set(item.txHash, item);
    }
  }
  for (const item of incoming) {
    if (item && typeof item.txHash === "string" && item.txHash.length > 0 && !byHash.has(item.txHash)) {
      byHash.set(item.txHash, item);
    }
  }
  const merged = [...byHash.values()];
  merged.sort((a, b) => b.ts - a.ts);
  if (merged.length > cap)
    merged.length = cap;
  return merged;
}
function computeJitteredBackoffMs(attempt, opts = {}) {
  const base = Math.max(1, opts.baseDelayMs ?? FIREHOSE_RECONNECT_BASE_MS);
  const max = Math.max(base, opts.maxDelayMs ?? FIREHOSE_RECONNECT_MAX_MS);
  const ratio = Math.min(1, Math.max(0, opts.jitterRatio ?? FIREHOSE_RECONNECT_JITTER_RATIO));
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  if (ratio === 0)
    return Math.round(exp);
  const r = opts.random ? opts.random() : Math.random();
  const clamped = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const factor = 1 + (clamped * 2 - 1) * ratio;
  return Math.max(1, Math.round(Math.min(max, exp * factor)));
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateHttpsBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HaccValidationError("INVALID_URL", `Candle Data URL is not a valid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new HaccValidationError("INVALID_URL", `Candle Data URL must use https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HaccValidationError("INVALID_URL", "Candle Data URL must not contain credentials, query, or fragment.");
  }
  const httpRoot = parsed.origin + parsed.pathname.replace(/\/+$/, "");
  const wsRoot = `wss://${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  return { httpRoot, wsRoot };
}
function validateFeedWsBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HaccValidationError("INVALID_URL", `Candle Feed URL is not a valid URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HaccValidationError("INVALID_URL", "Candle Feed URL must not contain credentials, query, or fragment.");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    return `wss://${parsed.host}${basePath}`;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return `ws://${parsed.host}${basePath}`;
    }
    throw new HaccValidationError("INVALID_URL", "Candle Feed URL must use https: or wss: for non-loopback hosts.");
  }
  throw new HaccValidationError("INVALID_URL", `Candle Feed URL has unsupported protocol: ${parsed.protocol}`);
}
function buildAuthHeaders(apiKey, authHeader) {
  if (authHeader === "bearer") {
    return { Authorization: `Bearer ${apiKey}` };
  }
  return { "x-api-key": apiKey };
}
function defaultSleep2(ms, signal) {
  if (ms <= 0)
    return Promise.resolve();
  return new Promise((resolve2) => {
    if (signal?.aborted) {
      resolve2();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve2();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve2();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function defaultWebSocketFactory(url, headers) {
  const WsCtor = globalThis.WebSocket;
  if (typeof WsCtor !== "function") {
    throw new HaccApiError("WebSocket is not available in this runtime.", 0, "WEBSOCKET_UNAVAILABLE");
  }
  if (Object.keys(headers).length === 0) {
    return new WsCtor(url);
  }
  return new WsCtor(url, { headers });
}
function decodeWsMessageText(rawEvent) {
  const data = isRecord2(rawEvent) && "data" in rawEvent ? rawEvent.data : rawEvent;
  if (typeof data === "string")
    return data;
  if (data instanceof Uint8Array)
    return new TextDecoder().decode(data);
  if (data instanceof ArrayBuffer)
    return new TextDecoder().decode(new Uint8Array(data));
  return String(data ?? "");
}
function isRetryableStreamError(err) {
  if (err instanceof HaccValidationError)
    return false;
  if (err instanceof CrossOriginRedirectError)
    return false;
  if (err instanceof HaccApiError) {
    if (err.code === "HEARTBEAT_TIMEOUT" || err.code === "WEBSOCKET_ERROR" || err.code === "WEBSOCKET_CLOSED") {
      return true;
    }
    if (err.status === 0 || err.status === 429 || err.status >= 500)
      return true;
    return false;
  }
  return true;
}
function validateMintsList(mints, cap, label) {
  const deduped = [];
  const seen = new Set;
  for (const raw of mints) {
    const mint = raw.trim();
    if (!isValidSolanaMint(mint)) {
      throw new HaccValidationError("INVALID_MINT", `${label}: invalid Solana mint address "${raw}".`);
    }
    if (!seen.has(mint)) {
      seen.add(mint);
      deduped.push(mint);
    }
  }
  if (deduped.length > cap) {
    throw new HaccValidationError("TOO_MANY_MINTS", `${label}: at most ${cap} mints allowed (got ${deduped.length}).`);
  }
  return deduped;
}
function validateWalletsList(wallets, cap) {
  const deduped = [];
  const seen = new Set;
  for (const raw of wallets) {
    const wallet = raw.trim();
    if (!isValidSolanaMint(wallet)) {
      throw new HaccValidationError("INVALID_WALLET", `Invalid Solana wallet address "${raw}".`);
    }
    if (!seen.has(wallet)) {
      seen.add(wallet);
      deduped.push(wallet);
    }
  }
  if (deduped.length > cap) {
    throw new HaccValidationError("TOO_MANY_WALLETS", `At most ${cap} wallets allowed (got ${deduped.length}).`);
  }
  return deduped;
}
function validateVenuesList(venues) {
  const deduped = [];
  const seen = new Set;
  for (const raw of venues) {
    const slug = raw.trim().toLowerCase();
    if (!isFirehoseVenueSlug(slug)) {
      throw new HaccValidationError("INVALID_VENUE", `Invalid venue slug "${raw}" (must match /^[a-z0-9][a-z0-9_-]{0,31}$/).`);
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      deduped.push(slug);
    }
  }
  if (deduped.length > FIREHOSE_VENUES_CAP) {
    throw new HaccValidationError("TOO_MANY_VENUES", `At most ${FIREHOSE_VENUES_CAP} venues allowed (got ${deduped.length}).`);
  }
  return deduped;
}
function validateNonNegativeFinite(value, name) {
  if (!Number.isFinite(value) || value < 0) {
    throw new HaccValidationError("INVALID_PARAM", `${name} must be a finite number >= 0.`);
  }
  return value;
}
function validateSafeIntRange(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HaccValidationError("INVALID_PARAM", `${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}
function buildFirehoseQuery(opts, cursor = {}) {
  const transport = opts.transport ?? "ws";
  const scope = opts.scope ?? "filtered";
  if (!isFirehoseScope(scope)) {
    throw new HaccValidationError("INVALID_SCOPE", `Invalid firehose scope: ${String(scope)}.`);
  }
  if (transport === "sse" && scope === "all") {
    throw new HaccValidationError("INVALID_SCOPE", "SSE /v1/firehose/events supports filtered mode only (use WebSocket for scope=all).");
  }
  const params = new URLSearchParams;
  if (opts.scope !== undefined)
    params.set("scope", scope);
  if (opts.events !== undefined) {
    if (opts.events.length === 0) {
      throw new HaccValidationError("INVALID_EVENTS", "events must not be empty when provided.");
    }
    const cleanEvents = [];
    for (const ev of opts.events) {
      if (!isFirehoseEventType(ev)) {
        throw new HaccValidationError("INVALID_EVENTS", `Invalid firehose event "${String(ev)}". Allowed: ${FIREHOSE_EVENT_TYPES.join(", ")}.`);
      }
      if (!cleanEvents.includes(ev))
        cleanEvents.push(ev);
    }
    params.set("events", cleanEvents.join(","));
  }
  if (opts.mints !== undefined && opts.mints.length > 0) {
    const mints = validateMintsList(opts.mints, FIREHOSE_MINTS_CAP, "firehose mints");
    params.set("mints", mints.join(","));
  }
  if (opts.wallets !== undefined && opts.wallets.length > 0) {
    const wallets = validateWalletsList(opts.wallets, FIREHOSE_WALLETS_CAP);
    params.set("wallets", wallets.join(","));
  }
  if (opts.venues !== undefined && opts.venues.length > 0) {
    const venues = validateVenuesList(opts.venues);
    params.set("venues", venues.join(","));
  }
  if (opts.min_usd !== undefined) {
    params.set("min_usd", String(validateNonNegativeFinite(opts.min_usd, "min_usd")));
  }
  if (opts.min_sol !== undefined) {
    params.set("min_sol", String(validateNonNegativeFinite(opts.min_sol, "min_sol")));
  }
  if (opts.batch_ms !== undefined) {
    if (transport === "sse") {
      throw new HaccValidationError("INVALID_PARAM", "batch_ms is supported on WebSocket /v1/firehose/stream only.");
    }
    if (!Number.isSafeInteger(opts.batch_ms) || opts.batch_ms !== 0 && (opts.batch_ms < FIREHOSE_BATCH_MIN_MS || opts.batch_ms > FIREHOSE_BATCH_MAX_MS)) {
      throw new HaccValidationError("INVALID_PARAM", `batch_ms must be 0 or an integer between ${FIREHOSE_BATCH_MIN_MS} and ${FIREHOSE_BATCH_MAX_MS}.`);
    }
    params.set("batch_ms", String(opts.batch_ms));
  }
  const effectiveSince = cursor.since ?? opts.since;
  if (effectiveSince !== undefined) {
    if (!Number.isSafeInteger(effectiveSince) || effectiveSince < 0) {
      throw new HaccValidationError("INVALID_PARAM", "since must be a non-negative integer.");
    }
    params.set("since", String(effectiveSince));
  }
  const effectiveEpoch = cursor.epoch ?? opts.epoch;
  if (effectiveEpoch !== undefined && effectiveEpoch.trim().length > 0) {
    params.set("epoch", effectiveEpoch.trim());
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}
function parseFirehoseServerFrame(raw) {
  if (!raw || raw.trim().length === 0)
    return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord2(parsed) || typeof parsed.type !== "string")
    return null;
  switch (parsed.type) {
    case "hello":
    case "event":
    case "batch":
    case "gap":
    case "ping":
    case "subscribed":
    case "unsubscribed":
    case "error":
      return parsed;
    default:
      return null;
  }
}
function parseDataSwapStreamFrame(raw) {
  if (!raw || raw.trim().length === 0)
    return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord2(parsed) || typeof parsed.type !== "string")
    return null;
  switch (parsed.type) {
    case "swap":
    case "create":
    case "createPool":
    case "migrate":
    case "subscribed":
    case "unsubscribed":
    case "events_subscribed":
    case "events_unsubscribed":
    case "ping":
    case "error":
      return parsed;
    default:
      return null;
  }
}
function parseDataPriceStreamFrame(raw) {
  if (!raw || raw.trim().length === 0)
    return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord2(parsed) || typeof parsed.type !== "string")
    return null;
  switch (parsed.type) {
    case "tick":
    case "subscribed":
    case "unsubscribed":
    case "ping":
    case "error":
      return parsed;
    default:
      return null;
  }
}
function parseFeedSwapsFrame(raw) {
  if (!raw || raw.trim().length === 0)
    return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord2(parsed))
    return null;
  if (parsed.type === "swaps_snapshot" && typeof parsed.channel === "string" && Array.isArray(parsed.swaps)) {
    return {
      type: "swaps_snapshot",
      channel: parsed.channel,
      swaps: parsed.swaps
    };
  }
  if (parsed.type === "swap" && typeof parsed.channel === "string" && isRecord2(parsed.swap)) {
    return {
      type: "swap",
      channel: parsed.channel,
      swap: parsed.swap
    };
  }
  return null;
}

class BoundedSeenSet {
  cap;
  items = new Set;
  constructor(cap) {
    this.cap = cap;
  }
  has(key) {
    return this.items.has(key);
  }
  add(key) {
    if (this.items.has(key))
      return;
    this.items.add(key);
    if (this.items.size > this.cap) {
      const oldest = this.items.values().next().value;
      if (oldest !== undefined)
        this.items.delete(oldest);
    }
  }
}
async function* readWebSocketMessages(params) {
  if (params.signal?.aborted)
    return;
  const ws = params.webSocket(params.url, params.headers);
  const queue = [];
  let wake = null;
  let closed = false;
  let heartbeatTimer;
  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };
  const push = (item) => {
    if (closed && item.kind === "msg")
      return;
    if (item.kind === "done") {
      if (closed)
        return;
      closed = true;
      clearHeartbeat();
    }
    queue.push(item);
    const fn = wake;
    wake = null;
    fn?.();
  };
  const armHeartbeat = () => {
    clearHeartbeat();
    if (params.heartbeatTimeoutMs <= 0 || closed)
      return;
    heartbeatTimer = setTimeout(() => {
      if (closed)
        return;
      try {
        ws.close(4000, "heartbeat timeout");
      } catch {}
      push({
        kind: "done",
        error: new HaccApiError(`Stream silent for ${params.heartbeatTimeoutMs}ms (heartbeat timeout).`, 0, "HEARTBEAT_TIMEOUT")
      });
    }, params.heartbeatTimeoutMs);
  };
  let sentOnOpen = false;
  const sendInitial = () => {
    if (sentOnOpen || !params.onOpenSend || !ws.send)
      return;
    sentOnOpen = true;
    try {
      ws.send(params.onOpenSend);
    } catch (err) {
      push({
        kind: "done",
        error: new HaccApiError(err instanceof Error ? err.message : "Failed to send WebSocket subscribe frame.", 0, "WEBSOCKET_ERROR")
      });
    }
  };
  const onOpen = () => {
    armHeartbeat();
    sendInitial();
  };
  const onMessage = (rawEvent) => {
    armHeartbeat();
    push({ kind: "msg", text: decodeWsMessageText(rawEvent) });
  };
  const onError = (err) => {
    const message = isRecord2(err) && typeof err.message === "string" ? err.message : "WebSocket connection error.";
    push({ kind: "done", error: new HaccApiError(message, 0, "WEBSOCKET_ERROR") });
  };
  const onClose = (closeEv) => {
    const code = isRecord2(closeEv) && typeof closeEv.code === "number" ? closeEv.code : undefined;
    const reason = isRecord2(closeEv) && typeof closeEv.reason === "string" ? closeEv.reason : undefined;
    if (code === 1013) {
      push({
        kind: "done",
        error: new HaccApiError(reason || "WebSocket slow consumer evicted (1013).", 0, "WEBSOCKET_CLOSED")
      });
      return;
    }
    if (code !== undefined && code !== 1000 && code !== 1001) {
      push({
        kind: "done",
        error: new HaccApiError(reason || `WebSocket closed (${code}).`, 0, "WEBSOCKET_CLOSED")
      });
      return;
    }
    push({ kind: "done" });
  };
  const onAbort = () => {
    try {
      ws.close(1000, "aborted");
    } catch {}
    push({ kind: "done" });
  };
  ws.addEventListener("open", onOpen);
  ws.addEventListener("message", onMessage);
  ws.addEventListener("error", onError);
  ws.addEventListener("close", onClose);
  params.signal?.addEventListener("abort", onAbort, { once: true });
  armHeartbeat();
  if (ws.readyState === 1) {
    sendInitial();
  }
  try {
    while (true) {
      if (queue.length === 0) {
        await new Promise((resolve2) => {
          wake = resolve2;
        });
      }
      const next = queue.shift();
      if (!next)
        continue;
      if (next.kind === "done") {
        if (next.error)
          throw next.error;
        return;
      }
      yield next.text;
    }
  } finally {
    clearHeartbeat();
    params.signal?.removeEventListener("abort", onAbort);
    ws.removeEventListener?.("open", onOpen);
    ws.removeEventListener?.("message", onMessage);
    ws.removeEventListener?.("error", onError);
    ws.removeEventListener?.("close", onClose);
    try {
      ws.close(1000, "done");
    } catch {}
  }
}
function watchSseBodyHeartbeat(body, heartbeatTimeoutMs, signal) {
  if (heartbeatTimeoutMs <= 0)
    return body;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {
          return;
        });
        controller.close();
        return;
      }
      let timer;
      let timedOut = false;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new HaccApiError(`SSE stream silent for ${heartbeatTimeoutMs}ms (heartbeat timeout).`, 0, "HEARTBEAT_TIMEOUT"));
        }, heartbeatTimeoutMs);
      });
      try {
        const result = await Promise.race([reader.read(), timeoutPromise]);
        if (timer !== undefined)
          clearTimeout(timer);
        if (result.done) {
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (err) {
        if (timer !== undefined)
          clearTimeout(timer);
        if (timedOut) {
          reader.cancel().catch(() => {
            return;
          });
        }
        controller.error(err);
      }
    },
    cancel() {
      return reader.cancel().catch(() => {
        return;
      });
    }
  });
}
async function* parseFirehoseSseStream(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder;
  let buffer = "";
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0)
      return null;
    const data = dataLines.join(`
`);
    dataLines = [];
    return parseFirehoseServerFrame(data);
  };
  try {
    while (true) {
      if (signal?.aborted)
        break;
      const { value, done } = await reader.read();
      if (done)
        break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          const frame = flush();
          if (frame)
            yield frame;
          continue;
        }
        if (line.startsWith(":"))
          continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let val = colon === -1 ? "" : line.slice(colon + 1);
        if (val.startsWith(" "))
          val = val.slice(1);
        if (field === "data")
          dataLines.push(val);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0 && !buffer.startsWith(":")) {
      const colon = buffer.indexOf(":");
      const field = colon === -1 ? buffer : buffer.slice(0, colon);
      let val = colon === -1 ? "" : buffer.slice(colon + 1);
      if (val.startsWith(" "))
        val = val.slice(1);
      if (field === "data")
        dataLines.push(val);
    }
    const trailing = flush();
    if (trailing)
      yield trailing;
  } finally {
    await reader.cancel().catch(() => {
      return;
    });
    reader.releaseLock();
  }
}
async function fetchJsonWithTimeout(params) {
  const controller = new AbortController;
  const onOuterAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted)
      controller.abort();
    else
      params.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = params.timeoutMs > 0 ? setTimeout(() => controller.abort(), params.timeoutMs) : undefined;
  try {
    const response = await params.doFetch(params.url, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...params.headers
      },
      signal: controller.signal
    });
    if (!response.ok) {
      const received = await response.json().catch(() => {
        return;
      });
      const code = isRecord2(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
      const message = isRecord2(received) && typeof received.error === "string" ? received.error : `Candle Data ${params.route} failed (${response.status}).`;
      throw new HaccApiError(message, response.status, code, received, params.route);
    }
    return await response.json();
  } finally {
    if (timer !== undefined)
      clearTimeout(timer);
    params.signal?.removeEventListener("abort", onOuterAbort);
  }
}
function createCandleDataFirehoseClient(options) {
  const apiUrl = options.apiUrl ?? CANDLE_DATA_DEFAULT_URL;
  const { httpRoot, wsRoot } = validateHttpsBaseUrl(apiUrl);
  const authHeader = options.authHeader ?? "x-api-key";
  const rawKey = options.apiKey.trim();
  const guardedFetch = keyedRedirectGuard(options.fetch ?? globalThis.fetch);
  const callTimeoutMs = options.callTimeoutMs ?? HACC_CALL_TIMEOUT_MS;
  const defaultWs = options.webSocket ?? defaultWebSocketFactory;
  const defaultClock = options.now ?? Date.now;
  const defaultRandom = options.random;
  const authHeaders = () => buildAuthHeaders(rawKey, authHeader);
  async function status(opts = {}) {
    return fetchJsonWithTimeout({
      doFetch: guardedFetch,
      url: `${httpRoot}/v1/firehose/status`,
      headers: authHeaders(),
      timeoutMs: callTimeoutMs,
      route: "GET /v1/firehose/status",
      signal: opts.signal
    });
  }
  async function swaps(params, opts = {}) {
    const mint = params.mint?.trim() ?? "";
    if (!isValidSolanaMint(mint)) {
      throw new HaccValidationError("INVALID_MINT", `Invalid Solana mint address: ${String(params.mint)}`);
    }
    const query2 = new URLSearchParams;
    query2.set("mint", mint);
    if (params.limit !== undefined) {
      query2.set("limit", String(validateSafeIntRange(params.limit, 1, FIREHOSE_SWAPS_LIMIT_MAX, "limit")));
    }
    if (params.since !== undefined) {
      if (!Number.isSafeInteger(params.since) || params.since < 0) {
        throw new HaccValidationError("INVALID_PARAM", "since must be a non-negative integer.");
      }
      query2.set("since", String(params.since));
    }
    if (params.venues !== undefined && params.venues.length > 0) {
      query2.set("venues", validateVenuesList(params.venues).join(","));
    }
    if (params.min_usd !== undefined) {
      query2.set("min_usd", String(validateNonNegativeFinite(params.min_usd, "min_usd")));
    }
    if (params.min_sol !== undefined) {
      query2.set("min_sol", String(validateNonNegativeFinite(params.min_sol, "min_sol")));
    }
    return fetchJsonWithTimeout({
      doFetch: guardedFetch,
      url: `${httpRoot}/v1/firehose/swaps?${query2.toString()}`,
      headers: authHeaders(),
      timeoutMs: callTimeoutMs,
      route: "GET /v1/firehose/swaps",
      signal: opts.signal
    });
  }
  async function flow(params, opts = {}) {
    if (!Array.isArray(params.mints) || params.mints.length === 0) {
      throw new HaccValidationError("INVALID_MINT", "mints must contain at least one Solana mint address.");
    }
    const mints = validateMintsList(params.mints, FIREHOSE_FLOW_MINTS_MAX, "firehose flow mints");
    const query2 = new URLSearchParams;
    query2.set("mints", mints.join(","));
    if (params.window_seconds !== undefined) {
      query2.set("window_seconds", String(validateSafeIntRange(params.window_seconds, FIREHOSE_FLOW_WINDOW_MIN, FIREHOSE_FLOW_WINDOW_MAX, "window_seconds")));
    }
    if (params.venues !== undefined && params.venues.length > 0) {
      query2.set("venues", validateVenuesList(params.venues).join(","));
    }
    return fetchJsonWithTimeout({
      doFetch: guardedFetch,
      url: `${httpRoot}/v1/firehose/flow?${query2.toString()}`,
      headers: authHeaders(),
      timeoutMs: callTimeoutMs,
      route: "GET /v1/firehose/flow",
      signal: opts.signal
    });
  }
  async function* firehoseWsOnce(opts, cursor) {
    const query2 = buildFirehoseQuery(opts, cursor);
    const wsFactory = opts.webSocket ?? defaultWs;
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS;
    for await (const text of readWebSocketMessages({
      url: `${wsRoot}/v1/firehose/stream${query2}`,
      headers: authHeaders(),
      webSocket: wsFactory,
      heartbeatTimeoutMs,
      signal: opts.signal
    })) {
      const frame = parseFirehoseServerFrame(text);
      if (frame)
        yield frame;
    }
  }
  async function* firehoseSseOnce(opts, cursor) {
    const query2 = buildFirehoseQuery({ ...opts, transport: "sse" }, cursor);
    const headers = {
      accept: "text/event-stream",
      ...authHeaders(),
      ...cursor.since !== undefined ? { "last-event-id": String(cursor.since) } : {}
    };
    const response = await guardedFetch(`${httpRoot}/v1/firehose/events${query2}`, {
      method: "GET",
      headers,
      signal: opts.signal
    });
    if (!response.ok) {
      const received = await response.json().catch(() => {
        return;
      });
      const code = isRecord2(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`;
      const message = isRecord2(received) && typeof received.error === "string" ? received.error : `Candle Data GET /v1/firehose/events failed (${response.status}).`;
      throw new HaccApiError(message, response.status, code, received, "GET /v1/firehose/events");
    }
    if (!response.body) {
      throw new HaccApiError("Firehose SSE response had no body.", response.status, "BAD_RESPONSE");
    }
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const watchedBody = watchSseBodyHeartbeat(response.body, heartbeatTimeoutMs, opts.signal);
    yield* parseFirehoseSseStream(watchedBody, opts.signal);
  }
  async function* stream(opts = {}) {
    buildFirehoseQuery(opts);
    const transport = opts.transport ?? "ws";
    const maxReconnects = opts.reconnect ? opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS : 0;
    const maxEvents = opts.maxEvents;
    const now = opts.now ?? defaultClock;
    const sleep = opts.sleep ?? options.sleep ?? ((ms) => defaultSleep2(ms, opts.signal));
    const random = opts.random ?? defaultRandom;
    const seen = opts.reconnect ? new BoundedSeenSet(SEEN_CURSOR_CAP) : undefined;
    let cursorSince = opts.since;
    let cursorEpoch = opts.epoch;
    let attempt = 0;
    let emitted = 0;
    while (true) {
      if (opts.signal?.aborted)
        return;
      if (maxEvents !== undefined && emitted >= maxEvents)
        return;
      const openedAt = now();
      let failure;
      try {
        const iterable = transport === "sse" ? firehoseSseOnce(opts, { since: cursorSince, epoch: cursorEpoch }) : firehoseWsOnce(opts, { since: cursorSince, epoch: cursorEpoch });
        for await (const frame of iterable) {
          attempt = 0;
          if (frame.type === "hello") {
            if (frame.epoch)
              cursorEpoch = frame.epoch;
            yield frame;
            emitted++;
            if (maxEvents !== undefined && emitted >= maxEvents)
              return;
            continue;
          }
          if (frame.type === "gap") {
            if (frame.epoch)
              cursorEpoch = frame.epoch;
            if (Number.isSafeInteger(frame.head_seq) && frame.head_seq >= 0) {
              cursorSince = frame.head_seq;
            }
            opts.onGap?.(frame);
            yield frame;
            emitted++;
            if (maxEvents !== undefined && emitted >= maxEvents)
              return;
            continue;
          }
          if (frame.type === "ping") {
            if (frame.epoch)
              cursorEpoch = frame.epoch;
            yield frame;
            emitted++;
            if (maxEvents !== undefined && emitted >= maxEvents)
              return;
            continue;
          }
          if (frame.type === "event") {
            const key = `${frame.event.epoch}:${frame.event.seq}`;
            if (seen?.has(key))
              continue;
            seen?.add(key);
            cursorEpoch = frame.event.epoch;
            cursorSince = frame.event.seq;
            yield frame;
            emitted++;
            if (maxEvents !== undefined && emitted >= maxEvents)
              return;
            continue;
          }
          if (frame.type === "batch") {
            const filtered = seen ? frame.events.filter((ev) => {
              const key = `${ev.epoch}:${ev.seq}`;
              if (seen.has(key))
                return false;
              seen.add(key);
              return true;
            }) : frame.events;
            cursorEpoch = frame.epoch;
            cursorSince = frame.to_seq;
            if (filtered.length === 0 && frame.events.length > 0)
              continue;
            const outFrame = filtered.length === frame.events.length ? frame : { ...frame, count: filtered.length, events: filtered };
            yield outFrame;
            emitted++;
            if (maxEvents !== undefined && emitted >= maxEvents)
              return;
            continue;
          }
          yield frame;
          emitted++;
          if (maxEvents !== undefined && emitted >= maxEvents)
            return;
        }
      } catch (err) {
        if (opts.signal?.aborted)
          return;
        if (!opts.reconnect || !isRetryableStreamError(err))
          throw err;
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (opts.signal?.aborted)
        return;
      if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS)
        attempt = 0;
      if (attempt >= maxReconnects) {
        if (failure)
          throw failure;
        return;
      }
      attempt++;
      const delayMs = computeJitteredBackoffMs(attempt, {
        baseDelayMs: opts.baseDelayMs,
        maxDelayMs: opts.maxDelayMs,
        jitterRatio: opts.jitterRatio,
        random
      });
      opts.onReconnect?.({
        attempt,
        delay_ms: delayMs,
        ...cursorSince !== undefined ? { since: cursorSince } : {},
        ...cursorEpoch !== undefined ? { epoch: cursorEpoch } : {},
        ...failure ? { error: failure } : {}
      });
      await sleep(delayMs);
    }
  }
  function events(opts = {}) {
    return stream({ ...opts, transport: "sse" });
  }
  async function* streamSwaps(opts = {}) {
    const params = new URLSearchParams;
    if (opts.mints !== undefined && opts.mints.length > 0) {
      params.set("mints", validateMintsList(opts.mints, DATA_SWAPS_MINTS_CAP, "swaps stream mints").join(","));
    }
    if (opts.events !== undefined && opts.events.length > 0) {
      const clean = [];
      for (const ev of opts.events) {
        if (!isFirehoseLifecycleEvent(ev)) {
          throw new HaccValidationError("INVALID_EVENTS", `Invalid swap stream lifecycle event "${String(ev)}". Allowed: ${FIREHOSE_LIFECYCLE_EVENTS.join(", ")}.`);
        }
        if (!clean.includes(ev))
          clean.push(ev);
      }
      params.set("events", clean.join(","));
    }
    const qs = params.toString();
    const url = `${wsRoot}/v1/swaps/stream${qs ? `?${qs}` : ""}`;
    const maxReconnects = opts.reconnect ? opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS : 0;
    const maxEvents = opts.maxEvents;
    const now = opts.now ?? defaultClock;
    const sleep = opts.sleep ?? options.sleep ?? ((ms) => defaultSleep2(ms, opts.signal));
    const random = opts.random ?? defaultRandom;
    const wsFactory = opts.webSocket ?? defaultWs;
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS;
    let attempt = 0;
    let emitted = 0;
    while (true) {
      if (opts.signal?.aborted)
        return;
      if (maxEvents !== undefined && emitted >= maxEvents)
        return;
      const openedAt = now();
      let failure;
      try {
        for await (const text of readWebSocketMessages({
          url,
          headers: authHeaders(),
          webSocket: wsFactory,
          heartbeatTimeoutMs,
          signal: opts.signal
        })) {
          const frame = parseDataSwapStreamFrame(text);
          if (!frame)
            continue;
          attempt = 0;
          yield frame;
          emitted++;
          if (maxEvents !== undefined && emitted >= maxEvents)
            return;
        }
      } catch (err) {
        if (opts.signal?.aborted)
          return;
        if (!opts.reconnect || !isRetryableStreamError(err))
          throw err;
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (opts.signal?.aborted)
        return;
      if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS)
        attempt = 0;
      if (attempt >= maxReconnects) {
        if (failure)
          throw failure;
        return;
      }
      attempt++;
      const delayMs = computeJitteredBackoffMs(attempt, {
        baseDelayMs: opts.baseDelayMs,
        maxDelayMs: opts.maxDelayMs,
        jitterRatio: opts.jitterRatio,
        random
      });
      opts.onReconnect?.({ attempt, delay_ms: delayMs, ...failure ? { error: failure } : {} });
      await sleep(delayMs);
    }
  }
  async function* streamPrices(opts = {}) {
    const params = new URLSearchParams;
    if (opts.mints !== undefined && opts.mints.length > 0) {
      params.set("mints", validateMintsList(opts.mints, DATA_PRICES_MINTS_CAP, "prices stream mints").join(","));
    }
    const qs = params.toString();
    const url = `${wsRoot}/v1/prices/stream${qs ? `?${qs}` : ""}`;
    const maxReconnects = opts.reconnect ? opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS : 0;
    const maxEvents = opts.maxEvents;
    const now = opts.now ?? defaultClock;
    const sleep = opts.sleep ?? options.sleep ?? ((ms) => defaultSleep2(ms, opts.signal));
    const random = opts.random ?? defaultRandom;
    const wsFactory = opts.webSocket ?? defaultWs;
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS;
    let attempt = 0;
    let emitted = 0;
    while (true) {
      if (opts.signal?.aborted)
        return;
      if (maxEvents !== undefined && emitted >= maxEvents)
        return;
      const openedAt = now();
      let failure;
      try {
        for await (const text of readWebSocketMessages({
          url,
          headers: authHeaders(),
          webSocket: wsFactory,
          heartbeatTimeoutMs,
          signal: opts.signal
        })) {
          const frame = parseDataPriceStreamFrame(text);
          if (!frame)
            continue;
          attempt = 0;
          yield frame;
          emitted++;
          if (maxEvents !== undefined && emitted >= maxEvents)
            return;
        }
      } catch (err) {
        if (opts.signal?.aborted)
          return;
        if (!opts.reconnect || !isRetryableStreamError(err))
          throw err;
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (opts.signal?.aborted)
        return;
      if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS)
        attempt = 0;
      if (attempt >= maxReconnects) {
        if (failure)
          throw failure;
        return;
      }
      attempt++;
      const delayMs = computeJitteredBackoffMs(attempt, {
        baseDelayMs: opts.baseDelayMs,
        maxDelayMs: opts.maxDelayMs,
        jitterRatio: opts.jitterRatio,
        random
      });
      opts.onReconnect?.({ attempt, delay_ms: delayMs, ...failure ? { error: failure } : {} });
      await sleep(delayMs);
    }
  }
  return {
    status,
    swaps,
    flow,
    stream,
    events,
    streamSwaps,
    streamPrices
  };
}
async function* streamFeedSwaps(mints, opts = {}) {
  const list = typeof mints === "string" ? [mints] : [...mints];
  if (list.length === 0) {
    throw new HaccValidationError("INVALID_MINT", "At least one Solana mint address is required.");
  }
  const cleanMints = validateMintsList(list, FEED_SWAPS_MAX_CHANNELS, "feed swap mints");
  const channels = cleanMints.map(feedSwapChannelFor);
  const wsBase = validateFeedWsBaseUrl(opts.apiUrl ?? FEED_SWAPS_DEFAULT_API_URL);
  const url = `${wsBase}/api/v1/feed/stream`;
  const subscribePayload = JSON.stringify({ op: "subscribe", swaps: channels });
  const maxReconnects = opts.reconnect ? opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS : 0;
  const maxEvents = opts.maxEvents;
  const dedupe = opts.dedupe !== false;
  const seen = dedupe ? new BoundedSeenSet(FEED_SEEN_TX_CAP) : undefined;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => defaultSleep2(ms, opts.signal));
  const wsFactory = opts.webSocket ?? defaultWebSocketFactory;
  const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS;
  let attempt = 0;
  let emitted = 0;
  while (true) {
    if (opts.signal?.aborted)
      return;
    if (maxEvents !== undefined && emitted >= maxEvents)
      return;
    const openedAt = now();
    let failure;
    try {
      for await (const text of readWebSocketMessages({
        url,
        headers: {},
        webSocket: wsFactory,
        heartbeatTimeoutMs,
        signal: opts.signal,
        onOpenSend: subscribePayload
      })) {
        const frame = parseFeedSwapsFrame(text);
        if (!frame)
          continue;
        attempt = 0;
        if (frame.type === "swaps_snapshot") {
          const unseenSwaps = seen ? frame.swaps.filter((s) => {
            const key2 = `${frame.channel}:${s.txHash}`;
            if (seen.has(key2))
              return false;
            seen.add(key2);
            return true;
          }) : frame.swaps;
          if (unseenSwaps.length === 0 && frame.swaps.length > 0)
            continue;
          const out = { ...frame, swaps: unseenSwaps };
          opts.onFrame?.(out);
          yield out;
          emitted++;
          if (maxEvents !== undefined && emitted >= maxEvents)
            return;
          continue;
        }
        const key = `${frame.channel}:${frame.swap.txHash}`;
        if (seen?.has(key))
          continue;
        seen?.add(key);
        opts.onFrame?.(frame);
        yield frame;
        emitted++;
        if (maxEvents !== undefined && emitted >= maxEvents)
          return;
      }
    } catch (err) {
      if (opts.signal?.aborted)
        return;
      if (!opts.reconnect || !isRetryableStreamError(err))
        throw err;
      failure = err instanceof Error ? err : new Error(String(err));
    }
    if (opts.signal?.aborted)
      return;
    if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS)
      attempt = 0;
    if (attempt >= maxReconnects) {
      if (failure)
        throw failure;
      return;
    }
    attempt++;
    const delayMs = computeJitteredBackoffMs(attempt, {
      baseDelayMs: opts.baseDelayMs,
      maxDelayMs: opts.maxDelayMs,
      jitterRatio: opts.jitterRatio,
      random: opts.random
    });
    opts.onReconnect?.({ attempt, delay_ms: delayMs, ...failure ? { error: failure } : {} });
    await sleep(delayMs);
  }
}

// src/lab.ts
var LAB_DEFAULT_URL = CANDLE_DATA_DEFAULT_URL;
var LAB_PATH = "/v1/strategy-lab";
var LAB_CALL_TIMEOUT_MS = 1e4;
var LAB_REPLAY_INTERVAL_MS = 5000;
var LAB_REPLAY_TIMEOUT_MS = 660000;
var LAB_MEMBER_FEE_TIMEOUT_MS = 1e4;
async function fetchMemberFeeBps(options) {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? LAB_MEMBER_FEE_TIMEOUT_MS;
  const root = options.apiUrl.replace(/\/+$/, "");
  try {
    const res = await doFetch(`${root}/api/v1/agent/tier`, {
      method: "GET",
      redirect: "error",
      headers: { "x-api-key": options.apiKey },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok)
      return;
    const parsed = await res.json().catch(() => {
      return;
    });
    const fee = record(parsed) ? parsed.feeBps : undefined;
    return typeof fee === "number" && Number.isInteger(fee) && fee >= 0 && fee <= 1000 ? fee : undefined;
  } catch {
    return;
  }
}
function summarizeEvaluationAccess(status, datasets) {
  return {
    plan: status.plan,
    labAllowed: status.allowed,
    replays: status.replays,
    exports: status.exports ?? null,
    activeJobId: status.active_job_id,
    datasetWindowDays: datasets?.window_days ?? null,
    oldestSettledDay: datasets?.oldest_day ?? null,
    newestSettledDay: datasets?.newest_settled_day ?? null,
    bulkHistoryGuidance: "Use verified settled Parquet files via GET /v1/datasets (`candle data pull`) for bulk history; downloads spend zero daily export pages."
  };
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function transportRefusal(code, message) {
  return { ok: false, refusal: { status: 0, code, message } };
}
function query2(values) {
  const search = new URLSearchParams;
  for (const [key, value] of Object.entries(values))
    if (value !== undefined)
      search.set(key, String(value));
  return search.size ? `?${search}` : "";
}
function createLabClient(options) {
  const base = new URL(options.apiUrl ?? LAB_DEFAULT_URL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("The lab needs an HTTPS CANDLE_HACC_URL without credentials, query or fragment.");
  }
  if (options.pay !== undefined && options.pay !== "x402")
    throw new Error('pay takes only "x402".');
  const root = base.toString().replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;
  const callMs = options.callTimeoutMs ?? LAB_CALL_TIMEOUT_MS;
  const authMode = options.authHeader ?? "bearer";
  const authHeaders = authMode === "x-api-key" ? { "x-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` };
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve2) => setTimeout(resolve2, ms)));
  async function call(method, path, valid = () => true, body, timeoutMs = callMs) {
    const route = `${method} ${LAB_PATH}${path.split("?")[0]}`;
    const timedOutMessage = `hacc ${route} timed out after ${Number((timeoutMs / 1000).toFixed(3))} s.`;
    const controller = new AbortController;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await doFetch(`${root}${LAB_PATH}${path}`, {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          ...authHeaders,
          accept: "application/json",
          ...body !== undefined ? { "content-type": "application/json" } : {},
          ...options.pay === "x402" ? { "X-Hacc-Pay": "x402" } : {}
        },
        ...body !== undefined ? { body: JSON.stringify(body) } : {}
      });
      const received = await response.json().catch(() => {
        return;
      });
      if (timedOut)
        return transportRefusal("TIMEOUT", timedOutMessage);
      if (!response.ok) {
        return {
          ok: false,
          refusal: {
            status: response.status,
            code: record(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`,
            message: record(received) && typeof received.error === "string" ? received.error : `hacc ${route} failed (${response.status}).`,
            body: received
          }
        };
      }
      if (!record(received) || !valid(received)) {
        return transportRefusal("BAD_RESPONSE", "The lab returned an unreadable response.");
      }
      return { ok: true, status: response.status, body: received };
    } catch {
      return transportRefusal(timedOut ? "TIMEOUT" : "NETWORK_ERROR", timedOut ? timedOutMessage : `Could not reach hacc for ${route}.`);
    } finally {
      clearTimeout(timer);
    }
  }
  const jobPath = (id) => `/replay/${encodeURIComponent(String(id))}`;
  const validId = (id) => typeof id === "string" && id.length > 0 || typeof id === "number" && Number.isSafeInteger(id) && id > 0;
  const validJob = (body) => validId(body.job_id) && typeof body.status === "string";
  return {
    status: () => call("GET", "/status", (b) => typeof b.plan === "string" && typeof b.allowed === "boolean" && record(b.replays)),
    replay: (body) => call("POST", "/replay", (b) => validId(b.job_id), body),
    replayGet: (id) => call("GET", jobPath(id), validJob),
    replayCancel: (id) => call("POST", `${jobPath(id)}/cancel`),
    runners: (q = {}) => call("GET", `/runners${query2(q)}`),
    edges: (q = {}) => call("GET", `/edges${query2(q)}`),
    async waitForReplay(id, wait = {}) {
      const intervalMs = wait.intervalMs ?? LAB_REPLAY_INTERVAL_MS;
      const timeoutMs = wait.timeoutMs ?? LAB_REPLAY_TIMEOUT_MS;
      if (!Number.isFinite(intervalMs) || intervalMs <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error("Replay polling interval and timeout must be positive finite numbers.");
      }
      const deadline = now() + timeoutMs;
      while (now() < deadline) {
        const answer = await call("GET", jobPath(id), validJob, undefined, Math.min(callMs, deadline - now()));
        if (!answer.ok || !["pending", "running"].includes(answer.body.status))
          return answer;
        await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
      }
      return transportRefusal("REPLAY_TIMEOUT", `Replay ${id} is still pending or running. Read it again with replayGet("${id}").`);
    }
  };
}

// src/signal-records.ts
var SIGNAL_RECORDS_DEFAULT_URL = CANDLE_DATA_DEFAULT_URL;
var SIGNAL_RECORDS_TIMEOUT_MS = 1e4;
var MEASURE = "Measured record, not a forecast.";
var RECORD_SOURCES = ["pattern", "quant_call", "holder_band", "launch_read"];
var RECORDS_LIMIT_MAX = 100;
var SOURCE_ID_MAX = 128;
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function withMeasure(body) {
  return { ...isObject(body) ? body : {}, measure: MEASURE };
}
function isScorecardDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function isRecordSource(value) {
  return typeof value === "string" && RECORD_SOURCES.includes(value);
}
function localRefusal(code, message) {
  return { ok: false, refusal: { status: 0, code, message, body: withMeasure({ error: message, code }) } };
}
function createSignalRecordsClient(options) {
  const base = new URL(options.apiUrl ?? SIGNAL_RECORDS_DEFAULT_URL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("Signal records need an HTTPS CANDLE_HACC_URL without credentials, query or fragment.");
  }
  const root = base.toString().replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? SIGNAL_RECORDS_TIMEOUT_MS;
  const authMode = options.authHeader ?? "bearer";
  const authHeaders = authMode === "x-api-key" ? { "x-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` };
  async function get(path) {
    const controller = new AbortController;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await doFetch(`${root}${path}`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: { ...authHeaders, accept: "application/json" }
      });
      const received = await response.json().catch(() => {
        return;
      });
      if (timedOut)
        return localRefusal("TIMEOUT", "The signal records request timed out.");
      if (!response.ok) {
        const message = isObject(received) && typeof received.error === "string" ? received.error : `Signal records request failed (${response.status}).`;
        const code = isObject(received) && typeof received.code === "string" ? received.code : response.status === 404 ? "NOT_FOUND" : `HTTP_${response.status}`;
        return {
          ok: false,
          refusal: {
            status: response.status,
            code,
            message,
            body: withMeasure(isObject(received) ? received : { error: message })
          }
        };
      }
      if (!isObject(received))
        return localRefusal("BAD_RESPONSE", "hacc returned an unreadable response.");
      return { ok: true, status: response.status, body: withMeasure(received) };
    } catch {
      return timedOut ? localRefusal("TIMEOUT", "The signal records request timed out.") : localRefusal("NETWORK_ERROR", "Could not reach hacc.");
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    scorecard(date) {
      if (date !== undefined && !isScorecardDate(date)) {
        return Promise.resolve(localRefusal("INVALID_DATE", "date must be YYYY-MM-DD."));
      }
      return get(date === undefined ? "/v1/public/scorecard" : `/v1/public/scorecard/${date}`);
    },
    records(query3 = {}) {
      const search = new URLSearchParams;
      if (query3.source !== undefined) {
        if (!isRecordSource(query3.source)) {
          return Promise.resolve(localRefusal("INVALID_SOURCE", `source must be one of ${RECORD_SOURCES.join(", ")}.`));
        }
        search.set("source", query3.source);
      }
      if (query3.before !== undefined) {
        if (!Number.isSafeInteger(query3.before) || query3.before < 1) {
          return Promise.resolve(localRefusal("INVALID_BEFORE", "before must be a positive integer."));
        }
        search.set("before", String(query3.before));
      }
      if (query3.limit !== undefined) {
        if (!Number.isInteger(query3.limit) || query3.limit < 1 || query3.limit > RECORDS_LIMIT_MAX) {
          return Promise.resolve(localRefusal("INVALID_LIMIT", `limit must be an integer from 1 to ${RECORDS_LIMIT_MAX}.`));
        }
        search.set("limit", String(query3.limit));
      }
      return get(`/v1/public/signal-records${search.size ? `?${search}` : ""}`);
    },
    record(source, sourceId) {
      if (!isRecordSource(source)) {
        return Promise.resolve(localRefusal("INVALID_SOURCE", `source must be one of ${RECORD_SOURCES.join(", ")}.`));
      }
      if (typeof sourceId !== "string" || sourceId.length < 1 || sourceId.length > SOURCE_ID_MAX) {
        return Promise.resolve(localRefusal("INVALID_SOURCE_ID", `source_id must be 1 to ${SOURCE_ID_MAX} characters.`));
      }
      return get(`/v1/public/signal-records/${source}/${encodeURIComponent(sourceId)}`);
    }
  };
}

// src/candle-data.ts
function assertProductionDataKey(apiKey) {
  const trimmed = apiKey?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new HaccValidationError("PRODUCTION_KEY_REQUIRED", "Candle Data requires a production API key (cndl_live_). Provide apiKey on CandleClient or createCandleDataClient.");
  }
  if (trimmed.startsWith("cndl_test_")) {
    throw new HaccValidationError("TEST_KEY_UNSUPPORTED", "Candle Data does not accept test keys (cndl_test_). Use a production Candle API key (cndl_live_).");
  }
  return trimmed;
}
function guardAsync(check, fn) {
  return async (...args) => {
    check();
    return fn(...args);
  };
}
function guardSync(check, fn) {
  return (...args) => {
    check();
    return fn(...args);
  };
}
function createCandleDataClient(options = {}) {
  const authHeader = options.authHeader ?? "x-api-key";
  const apiUrl = options.apiUrl ?? CANDLE_DATA_DEFAULT_URL;
  const rawKey = options.apiKey?.trim() ?? "";
  const guardedFetch = keyedRedirectGuard(options.fetch ?? globalThis.fetch);
  const hacc = createHaccClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...options.webSocket !== undefined ? { webSocket: options.webSocket } : {},
    ...options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {},
    ...options.sleep !== undefined ? { sleep: options.sleep } : {},
    ...options.now !== undefined ? { now: options.now } : {},
    ...options.pay !== undefined ? { pay: options.pay } : {},
    ...options.onPaymentRequired !== undefined ? { onPaymentRequired: options.onPaymentRequired } : {}
  });
  const labClient = createLabClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {},
    ...options.pay !== undefined ? { pay: options.pay } : {},
    ...options.now !== undefined ? { now: options.now } : {},
    ...options.sleep !== undefined ? { sleep: options.sleep } : {}
  });
  const signalRecordsClient = createSignalRecordsClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...options.signalRecordsTimeoutMs !== undefined ? { timeoutMs: options.signalRecordsTimeoutMs } : options.callTimeoutMs !== undefined ? { timeoutMs: options.callTimeoutMs } : {}
  });
  const firehoseClient = createCandleDataFirehoseClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...options.webSocket !== undefined ? { webSocket: options.webSocket } : {},
    ...options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {},
    ...options.sleep !== undefined ? { sleep: options.sleep } : {},
    ...options.now !== undefined ? { now: options.now } : {}
  });
  const checkKey = () => {
    assertProductionDataKey(options.apiKey);
  };
  return {
    signals: {
      list: guardAsync(checkKey, hacc.signals.list),
      risk: guardAsync(checkKey, hacc.signals.risk),
      scores: guardAsync(checkKey, hacc.signals.scores),
      tradeSignals: guardAsync(checkKey, hacc.signals.tradeSignals),
      catalog: guardAsync(checkKey, hacc.signals.catalog),
      stream: guardSync(checkKey, hacc.signals.stream),
      health: guardAsync(checkKey, hacc.signals.health),
      scorecard: guardAsync(checkKey, hacc.signals.scorecard)
    },
    slices: {
      create: guardAsync(checkKey, hacc.slices.create),
      count: guardAsync(checkKey, hacc.slices.count),
      list: guardAsync(checkKey, hacc.slices.list),
      get: guardAsync(checkKey, hacc.slices.get),
      delete: guardAsync(checkKey, hacc.slices.delete),
      coverage: guardAsync(checkKey, hacc.slices.coverage),
      backtest: guardAsync(checkKey, hacc.slices.backtest),
      scorecard: guardAsync(checkKey, hacc.slices.scorecard),
      live: guardAsync(checkKey, hacc.slices.live),
      stream: guardSync(checkKey, hacc.slices.stream)
    },
    groups: {
      list: guardAsync(checkKey, hacc.groups.list),
      get: guardAsync(checkKey, hacc.groups.get),
      mine: guardAsync(checkKey, hacc.groups.mine)
    },
    pit: {
      attributes: guardAsync(checkKey, hacc.pit.attributes),
      wallet: guardAsync(checkKey, hacc.pit.wallet),
      firstBuyers: guardAsync(checkKey, hacc.pit.firstBuyers)
    },
    datasets: {
      list: guardAsync(checkKey, hacc.datasets.list),
      hours: guardAsync(checkKey, hacc.datasets.hours),
      download: guardAsync(checkKey, hacc.datasets.download),
      open: guardAsync(checkKey, hacc.datasets.open)
    },
    preflight: {
      get: guardAsync(checkKey, hacc.preflight.get),
      batch: guardAsync(checkKey, hacc.preflight.batch)
    },
    market: {
      prices: guardAsync(checkKey, hacc.market.prices),
      tokensBatch: guardAsync(checkKey, hacc.market.tokensBatch),
      developerTrades: guardAsync(checkKey, hacc.market.developerTrades),
      riskReport: guardAsync(checkKey, hacc.market.riskReport),
      tradeFee: guardAsync(checkKey, hacc.market.tradeFee),
      clusters: guardAsync(checkKey, hacc.market.clusters),
      regime: guardAsync(checkKey, hacc.market.regime),
      regimeHistory: guardAsync(checkKey, hacc.market.regimeHistory),
      metaClusters: guardAsync(checkKey, hacc.market.metaClusters),
      launchMarks: guardAsync(checkKey, hacc.market.launchMarks),
      tokenLaunchMarks: guardAsync(checkKey, hacc.market.tokenLaunchMarks),
      holderQuality: guardAsync(checkKey, hacc.market.holderQuality),
      runnerHours: guardAsync(checkKey, hacc.market.runnerHours),
      runnerHourTokens: guardAsync(checkKey, hacc.market.runnerHourTokens)
    },
    hood: {
      equitySpreads: guardAsync(checkKey, hacc.hood.equitySpreads),
      crossChainFlows: guardAsync(checkKey, hacc.hood.crossChainFlows),
      venueMix: guardAsync(checkKey, hacc.hood.venueMix),
      payerBurstDays: guardAsync(checkKey, hacc.hood.payerBurstDays)
    },
    wallet: {
      leaderboardPnl: guardAsync(checkKey, hacc.wallet.leaderboardPnl),
      tokenPnl: guardAsync(checkKey, hacc.wallet.tokenPnl),
      clusters: guardAsync(checkKey, hacc.wallet.clusters)
    },
    runners: {
      scores: guardAsync(checkKey, hacc.runners.scores),
      wallet: guardAsync(checkKey, hacc.runners.wallet),
      recall: guardAsync(checkKey, hacc.runners.recall),
      rerank: guardAsync(checkKey, hacc.runners.rerank)
    },
    flow: {
      census: guardAsync(checkKey, hacc.flow.census),
      token: guardAsync(checkKey, hacc.flow.token),
      recall: guardAsync(checkKey, hacc.flow.recall)
    },
    lab: {
      ledgerExport: guardAsync(checkKey, hacc.lab.ledgerExport),
      alphaExport: guardAsync(checkKey, hacc.lab.alphaExport),
      alphaExportLines: guardSync(checkKey, hacc.lab.alphaExportLines),
      launchMarksExport: guardAsync(checkKey, hacc.lab.launchMarksExport),
      status: guardAsync(checkKey, labClient.status),
      replay: guardAsync(checkKey, labClient.replay),
      replayGet: guardAsync(checkKey, labClient.replayGet),
      replayCancel: guardAsync(checkKey, labClient.replayCancel),
      runners: guardAsync(checkKey, labClient.runners),
      edges: guardAsync(checkKey, labClient.edges),
      waitForReplay: guardAsync(checkKey, labClient.waitForReplay)
    },
    signalRecords: {
      scorecard: guardAsync(checkKey, signalRecordsClient.scorecard),
      records: guardAsync(checkKey, signalRecordsClient.records),
      record: guardAsync(checkKey, signalRecordsClient.record)
    },
    firehose: {
      status: guardAsync(checkKey, firehoseClient.status),
      swaps: guardAsync(checkKey, firehoseClient.swaps),
      flow: guardAsync(checkKey, firehoseClient.flow),
      stream: guardSync(checkKey, firehoseClient.stream),
      events: guardSync(checkKey, firehoseClient.events)
    },
    swaps: {
      stream: guardSync(checkKey, firehoseClient.streamSwaps)
    },
    prices: {
      stream: guardSync(checkKey, firehoseClient.streamPrices)
    },
    me: {
      limits: guardAsync(checkKey, hacc.me.limits),
      follows: {
        list: guardAsync(checkKey, hacc.me.follows.list),
        add: guardAsync(checkKey, hacc.me.follows.add),
        remove: guardAsync(checkKey, hacc.me.follows.remove)
      },
      signals: guardAsync(checkKey, hacc.me.signals)
    }
  };
}
// src/hyperliquid-transfer.ts
function transferAmountMicros(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/.test(value))
    return null;
  const [whole = "0", fraction = ""] = value.split(".");
  const amount = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0"));
  return amount > 0n ? amount : null;
}
function verifyOwnTransferBuild(build, expect) {
  if (build.id !== expect.id || build.mode !== expect.mode || build.dex !== expect.dex)
    return "transfer identity differs";
  if (!Number.isSafeInteger(build.nonce) || Number(build.nonce) <= 0)
    return "invalid nonce";
  const typed = build.typedData;
  const record2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!typed || !build.action || !record2(build.action) || !record2(typed.domain) || !record2(typed.types) || !record2(typed.message))
    return "missing or malformed typed data or action";
  const d = typed.domain;
  if (Object.keys(d).sort().join() !== "chainId,name,verifyingContract,version" || d.name !== "HyperliquidSignTransaction" || d.version !== "1" || Number(d.chainId) !== 42161 || d.verifyingContract !== `0x${"0".repeat(40)}`)
    return "untrusted domain";
  const dex = expect.mode === "toDex" || expect.mode === "fromDex";
  const primary = dex ? "HyperliquidTransaction:SendAsset" : "HyperliquidTransaction:UsdClassTransfer";
  const fields = dex ? [
    ["hyperliquidChain", "string"],
    ["destination", "string"],
    ["sourceDex", "string"],
    ["destinationDex", "string"],
    ["token", "string"],
    ["amount", "string"],
    ["fromSubAccount", "string"],
    ["nonce", "uint64"]
  ] : [
    ["hyperliquidChain", "string"],
    ["amount", "string"],
    ["toPerp", "bool"],
    ["nonce", "uint64"]
  ];
  if (typed.primary_type !== primary || Object.keys(typed.types).join() !== primary || JSON.stringify(typed.types[primary]) !== JSON.stringify(fields.map(([name, type]) => ({ name, type }))))
    return "untrusted type";
  const m = typed.message;
  if (Object.keys(m).sort().join() !== fields.map(([name]) => name).sort().join() || m.hyperliquidChain !== "Mainnet" || m.nonce !== build.nonce)
    return "message shape or nonce differs";
  const amount = transferAmountMicros(m.amount);
  if (amount === null || expect.amountMicros !== null && amount !== expect.amountMicros)
    return "amount differs";
  if (dex) {
    if (String(m.destination).toLowerCase() !== expect.account.toLowerCase())
      return "destination is not this wallet";
    if (m.token !== "USDC:0x6d1e7cde53ba9467b783cb7c530ce054" || m.fromSubAccount !== "" || m.sourceDex !== (expect.mode === "toDex" ? "" : expect.dex) || m.destinationDex !== (expect.mode === "toDex" ? expect.dex : ""))
      return "token, subaccount or dex differs";
  } else if (m.toPerp !== (expect.mode === "fromSpot"))
    return "direction differs";
  const action = { type: dex ? "sendAsset" : "usdClassTransfer", signatureChainId: "0xa4b1", ...m };
  const sorted = (value) => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
  if (sorted(build.action) !== sorted(action))
    return "action differs from signed message";
  return null;
}

// src/client.ts
import { keccak_256 as keccak_2562 } from "@noble/hashes/sha3";
import { base58 as base582 } from "@scure/base";

// src/authorization-signature.ts
import canonicalize from "canonicalize";

// src/internal/encoding.ts
function toArrayBuffer(view) {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}
function arrayBufferToBase64(data) {
  return Buffer.from(data).toString("base64");
}
function base64ToArrayBuffer(base64) {
  const buf = Buffer.from(base64, "base64");
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}
function toBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}
function fromBase64(base64) {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

// src/authorization-signature.ts
var PRIVY_API_BASE = "https://api.privy.io";
function canonicalAuthorizationPayload(params) {
  return {
    version: 1,
    method: "POST",
    url: `${PRIVY_API_BASE}/v1/wallets/${params.privyWalletId}/rpc`,
    body: params.body,
    headers: { "privy-app-id": params.appId }
  };
}
function canonicalAuthorizationPayloadBytes(params) {
  const json = canonicalize(canonicalAuthorizationPayload(params));
  if (json === undefined) {
    throw new Error("Failed to canonicalize the Privy authorization payload");
  }
  return new TextEncoder().encode(json);
}
function pemToPkcs8Bytes(pem) {
  const base64 = pem.split(`
`).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("-----")).join("");
  return Uint8Array.from(Buffer.from(base64, "base64"));
}
function derEncodeUnsignedInteger(bytes) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0)
    start++;
  const trimmed = bytes.slice(start);
  const needsPad = ((trimmed[0] ?? 0) & 128) !== 0;
  const value = needsPad ? Uint8Array.from([0, ...trimmed]) : trimmed;
  return Uint8Array.from([2, value.length, ...value]);
}
function rawEcdsaSignatureToDer(raw) {
  const half = raw.length / 2;
  const r = derEncodeUnsignedInteger(raw.slice(0, half));
  const s = derEncodeUnsignedInteger(raw.slice(half));
  return Uint8Array.from([48, r.length + s.length, ...r, ...s]);
}
async function importPkcs8SigningKey(privateKeyPem) {
  return crypto.subtle.importKey("pkcs8", toArrayBuffer(pemToPkcs8Bytes(privateKeyPem)), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}
async function buildPrivyAuthorizationSignature(params) {
  const payloadBytes = canonicalAuthorizationPayloadBytes(params);
  const key = await importPkcs8SigningKey(params.privateKeyPem);
  const rawSignature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, toArrayBuffer(payloadBytes));
  const derSignature = rawEcdsaSignatureToDer(new Uint8Array(rawSignature));
  return arrayBufferToBase64(toArrayBuffer(derSignature));
}

// src/client-surface.ts
var CLIENT_SURFACE_HEADER = "x-candle-client";
function withHeader(headers, name, value) {
  if (headers === undefined || headers === null)
    return { [name]: value };
  if (headers instanceof Headers) {
    const copy = new Headers(headers);
    if (!copy.has(name))
      copy.set(name, value);
    return copy;
  }
  if (Array.isArray(headers)) {
    if (headers.some(([key]) => key.toLowerCase() === name))
      return headers;
    return [...headers, [name, value]];
  }
  const record2 = headers;
  if (Object.keys(record2).some((key) => key.toLowerCase() === name))
    return record2;
  return { ...record2, [name]: value };
}
function withClientSurface(doFetch, apiUrl, value) {
  let apiOrigin = null;
  try {
    apiOrigin = new URL(apiUrl).origin;
  } catch {
    apiOrigin = null;
  }
  const labelled = (input, init) => {
    if (apiOrigin === null || input instanceof Request)
      return doFetch(input, init);
    let origin;
    try {
      origin = new URL(input.toString()).origin;
    } catch {
      return doFetch(input, init);
    }
    if (origin !== apiOrigin)
      return doFetch(input, init);
    return doFetch(input, { ...init, headers: withHeader(init?.headers, CLIENT_SURFACE_HEADER, value) });
  };
  return labelled;
}

// src/errors.ts
var BRIDGE_ERROR_CODES = ["BRIDGE_DESTINATION_MISSING", "RELAY_STEP_REFUSED", "BRIDGE_IN_FLIGHT"];
var OWNER_CONFIRM_ERROR_CODES = [
  "OWNER_CONFIRM_REQUIRED",
  "OWNER_CONFIRM_NOT_FOUND",
  "OWNER_CONFIRM_EXPIRED"
];
var REQUEST_ID_HEADER = "x-candle-request-id";
function requestIdOf(res) {
  const value = res.headers?.get?.(REQUEST_ID_HEADER);
  return value && SAFE_REQUEST_ID.test(value) ? value : undefined;
}
var SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

class CandleApiError extends Error {
  requestId;
  legs;
  code;
  status;
  retryable;
  field;
  routing;
  discovery;
  coverage;
  uiHint;
  docsPath;
  stage;
  signature;
  mint;
  recorded;
  feeRaw;
  quoteAsset;
  treasury;
  reason;
  refusal;
  detail;
  refusalCause;
  simulationError;
  programLogs;
  retryAfter;
  shortfall;
  limit;
  retryAfterMs;
  operationKind;
  refId;
  clearingCondition;
  statusPath;
  statusCommand;
  operationId;
  landedLegs;
  legEvidence;
  reconciliation;
  recoveryRequired;
  safeAction;
  pollAfterMs;
  legIndex;
  legKind;
  statusKind;
  constructor(args) {
    const suffix = args.requestId ? ` (request id ${args.requestId})` : "";
    super(suffix && !args.message.endsWith(suffix) ? args.message + suffix : args.message);
    this.name = "CandleApiError";
    if (args.requestId !== undefined)
      this.requestId = args.requestId;
    this.legs = args.legs;
    this.code = args.code;
    this.status = args.status;
    this.retryable = args.retryable;
    if (args.field !== undefined)
      this.field = args.field;
    this.routing = args.routing;
    this.discovery = args.discovery;
    this.coverage = args.coverage;
    this.uiHint = args.uiHint;
    this.docsPath = args.docsPath;
    if (args.stage !== undefined)
      this.stage = args.stage;
    if (args.signature !== undefined)
      this.signature = args.signature;
    if (args.mint !== undefined)
      this.mint = args.mint;
    if (args.recorded !== undefined)
      this.recorded = args.recorded;
    if (args.feeRaw !== undefined)
      this.feeRaw = args.feeRaw;
    if (args.quoteAsset !== undefined)
      this.quoteAsset = args.quoteAsset;
    if (args.treasury !== undefined)
      this.treasury = args.treasury;
    if (args.reason !== undefined)
      this.reason = args.reason;
    if (args.refusal !== undefined)
      this.refusal = args.refusal;
    if (args.detail !== undefined)
      this.detail = args.detail;
    if (args.refusalCause !== undefined)
      this.refusalCause = args.refusalCause;
    if (args.simulationError !== undefined)
      this.simulationError = args.simulationError;
    if (args.programLogs !== undefined)
      this.programLogs = args.programLogs;
    if (args.retryAfter !== undefined)
      this.retryAfter = args.retryAfter;
    if (args.shortfall !== undefined)
      this.shortfall = args.shortfall;
    if (args.limit !== undefined)
      this.limit = args.limit;
    if (args.retryAfterMs !== undefined)
      this.retryAfterMs = args.retryAfterMs;
    if (args.operationKind !== undefined)
      this.operationKind = args.operationKind;
    if (args.refId !== undefined)
      this.refId = args.refId;
    if (args.clearingCondition !== undefined)
      this.clearingCondition = args.clearingCondition;
    if (args.statusPath !== undefined)
      this.statusPath = args.statusPath;
    if (args.statusCommand !== undefined)
      this.statusCommand = args.statusCommand;
    if (args.operationId !== undefined)
      this.operationId = args.operationId;
    if (args.landedLegs !== undefined)
      this.landedLegs = args.landedLegs;
    if (args.legEvidence !== undefined)
      this.legEvidence = args.legEvidence;
    if (args.reconciliation !== undefined)
      this.reconciliation = args.reconciliation;
    if (args.recoveryRequired !== undefined)
      this.recoveryRequired = args.recoveryRequired;
    if (args.safeAction !== undefined)
      this.safeAction = args.safeAction;
    if (args.pollAfterMs !== undefined)
      this.pollAfterMs = args.pollAfterMs;
    if (args.legIndex !== undefined)
      this.legIndex = args.legIndex;
    if (args.legKind !== undefined)
      this.legKind = args.legKind;
    if (args.statusKind !== undefined)
      this.statusKind = args.statusKind;
  }
}

class TradeLegOutcomeError extends Error {
  clientTradeId;
  leg;
  outcome;
  txHash;
  landedLegs;
  cause;
  constructor(args) {
    super((args.cause instanceof Error ? args.cause.message + ". " : "") + "A Hood trade leg failed. Inspect txHash and landedLegs on chain; read getTradeJob(clientTradeId) or call trade with the same id and body for Candle's view. Never retry a retryable:false answer.", { cause: args.cause });
    this.name = "TradeLegOutcomeError";
    this.clientTradeId = args.clientTradeId;
    this.leg = args.leg;
    this.outcome = args.outcome;
    this.txHash = args.txHash;
    this.landedLegs = args.landedLegs;
    this.cause = args.cause;
  }
}

class TradeLandedUnconfirmedError extends Error {
  clientTradeId;
  tradeTxHash;
  feeTxHash;
  stage = "executed";
  cause;
  constructor(args) {
    super("The trade is on chain and not booked. Read getTradeJob(clientTradeId) before calling confirmTrade again with these hashes. If the row is failed, this id cannot be recorded with /confirm; retain the hashes and do not retry or rebuild.", { cause: args.cause });
    this.name = "TradeLandedUnconfirmedError";
    this.clientTradeId = args.clientTradeId;
    this.tradeTxHash = args.tradeTxHash;
    this.feeTxHash = args.feeTxHash;
    this.cause = args.cause;
  }
}

class TradeLandedFeeLegError extends Error {
  clientTradeId;
  tradeTxHash;
  feeTxHash;
  feeOutcome;
  stage = "executed";
  constructor(args) {
    const reason = args.cause instanceof Error ? args.cause.message : String(args.cause);
    const recover = args.feeOutcome === "unknown" ? args.feeTxHash ? `Do NOT repeat the trade. Do NOT pay again: the fee may already be pending or mined. Check feeTxHash ` + `${args.feeTxHash} and re-confirm clientTradeId ${args.clientTradeId} with tradeTxHash ` + `${args.tradeTxHash} and that same feeTxHash.` : `Do NOT repeat the trade. Do NOT pay again: the fee broadcast outcome is unknown and it may already ` + `be pending or mined. Check the payer wallet before any new payment, then re-confirm clientTradeId ` + `${args.clientTradeId} with tradeTxHash ${args.tradeTxHash} and the fee hash you find.` : `Do NOT repeat the trade: pay the fee, then call confirmTrade for clientTradeId ${args.clientTradeId} ` + `with tradeTxHash and the fee's feeTxHash.`;
    super(`trade executed; fee/booking incomplete: the trade landed (tradeTxHash ${args.tradeTxHash}) but its fee ` + `transfer ${args.feeOutcome === "unknown" ? "outcome is unknown" : "failed"} (${reason}). The trade is ` + `NOT confirmed or booked. ${recover}`, { cause: args.cause });
    this.name = "TradeLandedFeeLegError";
    this.clientTradeId = args.clientTradeId;
    this.tradeTxHash = args.tradeTxHash;
    this.feeOutcome = args.feeOutcome;
    if (args.feeTxHash !== undefined)
      this.feeTxHash = args.feeTxHash;
  }
}
function selfLaunchOutcomeMessage(args) {
  const reason = args.cause instanceof Error ? args.cause.message : String(args.cause);
  const feeTxHash = "feeTxHash" in args ? args.feeTxHash : undefined;
  const head = `launch executed; ${args.step === "confirm" ? "confirmation" : "fee"} incomplete: the Hood curve is on chain ` + `(createCurveTxHash ${args.createCurveTxHash}, clientLaunchId ${args.clientLaunchId}), and a later step ` + `failed (${reason}). Do NOT call selfLaunch() or buildSelfLaunch() again for this attempt, under this id ` + `or a new one: a rebuild can create a second curve. Keep the id and every hash on this error.`;
  const confirmWith = (fee) => `confirmSelfLaunch({ clientLaunchId, signature: createCurveTxHash${fee} }) for clientLaunchId ${args.clientLaunchId}`;
  if (args.step === "confirm") {
    const fee = args.feeOutcome === "landed" ? `The fee transfer landed (feeTxHash ${feeTxHash}).` : "This build had no fee transfer, so none is owed.";
    return `${head} ${fee} The confirm call was refused or its answer was lost, so Candle may or may not have ` + `recorded the launch: read getLaunchJob(clientLaunchId). If the job is not confirmed and this error's ` + `cause allows it, call ${confirmWith(args.feeOutcome === "landed" ? ", feeTxHash" : "")} with these same ` + `hashes. Nothing needs signing or sending.`;
  }
  if (args.feeOutcome === "unknown") {
    return `${head} The fee transfer MAY have paid: its outcome is unknown. Do NOT pay it again. ` + (feeTxHash ? `Check feeTxHash ${feeTxHash} and the payer wallet's history; a hash alone does not prove payment. ` : "Its hash is not known: reconcile the payer wallet's transactions before any payment decision. ") + `Once that exact fee is verified successful, call ${confirmWith(", feeTxHash")}.`;
  }
  const proof = args.feeOutcome === "reverted" ? `its receipt reverted${feeTxHash ? ` (feeTxHash ${feeTxHash})` : ""}` : `it was not broadcast${feeTxHash ? ` (feeTxHash ${feeTxHash} names the refused transaction, not a payment)` : ""}`;
  return `${head} The fee transfer did NOT pay: ${proof}. The launch is not recorded without it. Pay only the ` + `missing fee, to the original build's treasury in its quote asset and raw amount, then call ` + `${confirmWith(", feeTxHash")} with the successful fee hash.`;
}

class SelfLaunchOutcomeError extends Error {
  name = "SelfLaunchOutcomeError";
  chain = "hood";
  clientLaunchId;
  createCurveTxHash;
  stage = "executed";
  step;
  feeOutcome;
  cause;
  constructor(args) {
    super(selfLaunchOutcomeMessage(args), { cause: args.cause });
    this.clientLaunchId = args.clientLaunchId;
    this.createCurveTxHash = args.createCurveTxHash;
    this.step = args.step;
    this.feeOutcome = args.feeOutcome;
    if ("feeTxHash" in args && args.feeTxHash !== undefined)
      this.feeTxHash = args.feeTxHash;
    this.cause = args.cause;
  }
}
function isSolanaRpcErrorData(data) {
  if (typeof data !== "object" || data === null)
    return false;
  const candidate = data;
  if (!("err" in candidate))
    return false;
  return Array.isArray(candidate.logs) && candidate.logs.every((line) => typeof line === "string");
}

class JsonRpcError extends Error {
  code;
  data;
  constructor(args) {
    super(args.message);
    this.name = "JsonRpcError";
    this.code = args.code;
    this.data = args.data;
  }
}
function operationErrorMessage(cause, ids, flow) {
  const original = cause instanceof Error ? cause.message : String(cause);
  const isTrade = ids.clientTradeId !== undefined;
  const idName = isTrade ? "clientTradeId" : "clientLaunchId";
  const noun = isTrade ? "trade" : "launch";
  const read = isTrade ? "getTradeJob()" : "getLaunchJob()";
  const bundle = ids.bundleId !== undefined ? ` (bundleId ${ids.bundleId}, single-use: for logs only, never resubmitted)` : "";
  const head = `${original} -- ${idName} ${ids.clientTradeId ?? ids.clientLaunchId}${bundle}: ` + "the request may or may not have reached Candle.";
  const tail = `A call with a new id, or with none, is a second, independent ${noun}.`;
  if (flow === "server-executed") {
    return `${head} Read the job for this id (${read}), or retry the call with this same ${idName} and the same request. ${tail}`;
  }
  return `${head} This id identifies the job: read the job for this id (${read}), and check the wallet's recent ` + `transactions before sending again, because a call under the same id can sign and broadcast a second ` + `transaction. ${tail}`;
}

class CandleOperationError extends Error {
  constructor(args) {
    super(operationErrorMessage(args.cause, args.ids, args.flow), { cause: args.cause });
    this.name = "CandleOperationError";
    Object.assign(this, definedIds(args.ids));
  }
}
function definedIds(ids) {
  return {
    ...typeof ids.clientTradeId === "string" ? { clientTradeId: ids.clientTradeId } : {},
    ...typeof ids.clientLaunchId === "string" ? { clientLaunchId: ids.clientLaunchId } : {},
    ...typeof ids.bundleId === "string" ? { bundleId: ids.bundleId } : {}
  };
}
function operationIds(error) {
  if (error instanceof CandleApiError || error instanceof JsonRpcError || error instanceof TradeLandedFeeLegError || error instanceof TradeLegOutcomeError || error instanceof TradeLandedUnconfirmedError || error instanceof SelfLaunchOutcomeError || error instanceof CandleOperationError) {
    return definedIds(error);
  }
  return {};
}
function withOperationIds(error, ids, flow) {
  if (error instanceof CandleApiError || error instanceof JsonRpcError)
    return Object.assign(error, definedIds(ids));
  if (error instanceof TradeLandedFeeLegError || error instanceof TradeLegOutcomeError || error instanceof TradeLandedUnconfirmedError || error instanceof SelfLaunchOutcomeError)
    return error;
  if (error instanceof CandleOperationError) {
    return new CandleOperationError({ cause: error.cause, ids: { ...operationIds(error), ...definedIds(ids) }, flow });
  }
  return new CandleOperationError({ cause: error, ids, flow });
}
function envelopeError(body) {
  if (typeof body !== "object" || body === null)
    return null;
  const candidate = body;
  if (candidate.success !== false)
    return null;
  if (typeof candidate.error !== "object" || candidate.error === null)
    return null;
  const error = candidate.error;
  if (typeof error.code !== "string" || typeof error.message !== "string")
    return null;
  return {
    ...typeof error.routing === "object" && error.routing !== null && typeof error.routing.reason === "string" ? { routing: error.routing } : {},
    ...typeof error.discovery === "object" && error.discovery !== null ? { discovery: error.discovery } : {},
    ...error.coverage !== undefined ? { coverage: error.coverage } : {},
    ...typeof error.uiHint === "string" ? { uiHint: error.uiHint } : {},
    ...typeof error.docsPath === "string" ? { docsPath: error.docsPath } : {},
    code: error.code,
    message: error.message,
    ...typeof error.field === "string" ? { field: error.field } : {},
    ...typeof error.retryable === "boolean" ? { retryable: error.retryable } : {},
    ...Array.isArray(error.legs) ? { legs: error.legs } : {},
    ...typeof error.stage === "string" ? { stage: error.stage } : {},
    ...typeof error.signature === "string" ? { signature: error.signature } : {},
    ...typeof error.mint === "string" ? { mint: error.mint } : {},
    ...typeof error.recorded === "boolean" ? { recorded: error.recorded } : {},
    ...typeof error.feeRaw === "string" ? { feeRaw: error.feeRaw } : {},
    ...typeof error.quoteAsset === "string" ? { quoteAsset: error.quoteAsset } : {},
    ...typeof error.treasury === "string" ? { treasury: error.treasury } : {},
    ...typeof error.reason === "string" ? { reason: error.reason } : {},
    ...typeof error.refusal === "string" ? { refusal: error.refusal } : {},
    ...typeof error.detail === "string" ? { detail: error.detail } : {},
    ...typeof error.cause === "string" ? { refusalCause: error.cause } : {},
    ...typeof error.simulationError === "string" ? { simulationError: error.simulationError } : {},
    ...Array.isArray(error.programLogs) && error.programLogs.every((l) => typeof l === "string") ? { programLogs: error.programLogs } : {},
    ...typeof error.retryAfter === "number" ? { retryAfter: error.retryAfter } : {},
    ...shortfallOf(error.shortfall) ? { shortfall: shortfallOf(error.shortfall) } : {},
    ...typeof error.limit === "string" ? { limit: error.limit } : {},
    ...typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? { retryAfterMs: error.retryAfterMs } : {},
    ...recoveryEvidenceOf(candidate, error)
  };
}
function shortfallOf(value) {
  if (typeof value !== "object" || value === null)
    return;
  const fields = ["asset", "heldRaw", "neededRaw", "amountRaw", "networkFeeRaw", "rentReserveRaw", "walletAddress"];
  const record2 = value;
  if (!fields.every((field) => typeof record2[field] === "string"))
    return;
  return Object.fromEntries(fields.map((field) => [field, record2[field]]));
}
function recoveryEvidenceOf(top, error) {
  const pick = (key) => error[key] !== undefined ? error[key] : top[key];
  const out = {};
  for (const field of ["refId", "clearingCondition", "statusPath", "statusCommand"]) {
    const value = pick(field);
    if (typeof value === "string")
      out[field] = value;
  }
  const operationKind = pick("operationKind");
  if (operationKind === "trade" || operationKind === "swap" || operationKind === "launch" || operationKind === "transfer")
    out.operationKind = operationKind;
  const operationId = pick("operationId");
  if (typeof operationId === "string")
    out.operationId = operationId;
  const landed = pick("landedLegs");
  if (Array.isArray(landed)) {
    out.landedLegs = landed.filter((leg) => typeof leg === "object" && leg !== null && typeof leg.kind === "string" && typeof leg.hash === "string");
  }
  const legEvidence = pick("legEvidence");
  if (Array.isArray(legEvidence))
    out.legEvidence = legEvidence;
  const reconciliation = pick("reconciliation");
  if (reconciliation === "complete" || reconciliation === "pending")
    out.reconciliation = reconciliation;
  const recoveryRequired = pick("recoveryRequired");
  if (typeof recoveryRequired === "boolean")
    out.recoveryRequired = recoveryRequired;
  const safeAction = pick("safeAction");
  if (safeAction === "read_status" || safeAction === "continue_original" || safeAction === "none")
    out.safeAction = safeAction;
  const pollAfterMs = pick("pollAfterMs");
  if (typeof pollAfterMs === "number")
    out.pollAfterMs = pollAfterMs;
  const legIndex = pick("legIndex");
  if (typeof legIndex === "number")
    out.legIndex = legIndex;
  for (const key of ["legKind", "statusKind"]) {
    const value = pick(key);
    if (typeof value === "string")
      out[key] = value;
  }
  return out;
}
function candleApiErrorFromResponse(status, bodyText, requestId) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    parsed = undefined;
  }
  const payload = envelopeError(parsed);
  if (payload) {
    return new CandleApiError({
      ...payload,
      code: payload.code,
      message: payload.message,
      status,
      retryable: payload.retryable === true,
      ...requestId !== undefined ? { requestId } : {},
      ...payload.field !== undefined ? { field: payload.field } : {}
    });
  }
  return new CandleApiError({
    code: `HTTP_${status}`,
    message: bodyText || `HTTP ${status}`,
    status,
    retryable: false,
    ...requestId !== undefined ? { requestId } : {}
  });
}

// src/evm-tx.ts
var GAS_BUFFER_NUMERATOR = 12n;
var GAS_BUFFER_DENOMINATOR = 10n;
var DEFAULT_RECEIPT_TIMEOUT_MS = 120000;
var DEFAULT_RECEIPT_POLL_MS = 2000;
function sleep(ms) {
  return new Promise((resolve2) => setTimeout(resolve2, ms));
}
function hexToBigInt(hex) {
  return BigInt(hex);
}
function bigIntToHexQuantity(n) {
  if (n < 0n) {
    throw new Error(`bigIntToHexQuantity(): negative values are not valid hex quantities: ${n}`);
  }
  return `0x${n.toString(16)}`;
}
function decimalToHexQuantity(decimalString) {
  return bigIntToHexQuantity(BigInt(decimalString));
}
async function fetchNonce(rpc, from) {
  const hex = await rpc.call("eth_getTransactionCount", [from, "pending"]);
  return Number(hexToBigInt(hex));
}
async function fetchChainId(rpc) {
  const hex = await rpc.call("eth_chainId", []);
  return Number(hexToBigInt(hex));
}
async function fetchFeeData(rpc) {
  let priorityHex;
  try {
    priorityHex = await rpc.call("eth_maxPriorityFeePerGas", []);
  } catch {
    priorityHex = await rpc.call("eth_gasPrice", []);
  }
  const priority = hexToBigInt(priorityHex);
  const block = await rpc.callRaw("eth_getBlockByNumber", ["latest", false]);
  const baseFeePerGas = block?.baseFeePerGas;
  if (typeof baseFeePerGas !== "string") {
    throw new Error('fetchFeeData(): eth_getBlockByNumber("latest", false) response is missing baseFeePerGas -- ' + "this RPC node may not support EIP-1559");
  }
  const baseFee = hexToBigInt(baseFeePerGas);
  const maxFeePerGas = baseFee * 2n + priority;
  return {
    maxFeePerGasHex: bigIntToHexQuantity(maxFeePerGas),
    maxPriorityFeePerGasHex: bigIntToHexQuantity(priority)
  };
}
async function estimateGas(rpc, params) {
  const callParams = {
    from: params.from,
    to: params.to,
    data: params.data
  };
  if (params.value !== undefined)
    callParams.value = params.value;
  const raw = await rpc.call("eth_estimateGas", [callParams]);
  const buffered = hexToBigInt(raw) * GAS_BUFFER_NUMERATOR / GAS_BUFFER_DENOMINATOR;
  return bigIntToHexQuantity(buffered);
}
function assembleEvmTx(input) {
  return {
    from: input.from,
    to: input.to,
    nonce: input.nonce,
    chain_id: input.chainId,
    data: input.data,
    value: decimalToHexQuantity(input.valueDecimal),
    type: 2,
    gas_limit: input.gasLimitHex,
    max_fee_per_gas: input.feeData.maxFeePerGasHex,
    max_priority_fee_per_gas: input.feeData.maxPriorityFeePerGasHex
  };
}
async function waitForReceipt(rpc, txHash, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_RECEIPT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;; ) {
    const receipt = await rpc.callRaw("eth_getTransactionReceipt", [txHash]);
    if (receipt) {
      if (receipt.status === "0x0") {
        throw new Error(`waitForReceipt("${txHash}"): transaction reverted (receipt status 0x0)`);
      }
      return receipt;
    }
    if (Date.now() >= deadline) {
      throw new Error(`waitForReceipt("${txHash}") timed out after ${timeoutMs}ms waiting for a transaction receipt`);
    }
    await sleep(pollMs);
  }
}

// src/hide-echo.ts
var HIDE_NOT_CONFIRMED = "HIDE_NOT_CONFIRMED";
var TRUE = new Set([true, "true", 1, "1"]);
var FALSE = new Set([undefined, null, false, "false", 0, "0"]);
function hideRequested(value) {
  if (TRUE.has(value))
    return true;
  if (FALSE.has(value))
    return false;
  throw new CandleApiError({
    status: 400,
    code: "VALIDATION_FAILED",
    field: "hide",
    message: 'hide must be a boolean (true, "true" or 1)',
    retryable: false
  });
}
function hideField(value) {
  return hideRequested(value) ? { hide: true } : {};
}
function assertHideSupportedByDryRun(response, what) {
  if (response && typeof response === "object" && response.hide === true)
    return;
  throw new CandleApiError({
    status: 502,
    code: HIDE_NOT_CONFIRMED,
    message: `${what} asked for hide, but the API's dry run did not confirm it. Its server may predate hide; nothing was launched.`,
    retryable: false,
    field: "hide"
  });
}
function assertHideEchoed(requested, response, what) {
  if (!requested)
    return;
  if (response && typeof response === "object" && response.hide === true)
    return;
  throw new CandleApiError({
    status: 502,
    code: HIDE_NOT_CONFIRMED,
    message: `${what} asked for hide, but the API did not confirm it. Its server may predate hide, so the order may have been placed publicly. Check the order before sending another.`,
    retryable: false,
    field: "hide"
  });
}

// src/holder-exit.ts
class HolderExitError extends CandleApiError {
  details;
  outcome;
  calls;
  warnings;
  body;
  constructor(args) {
    super({
      ...args.requestId !== undefined ? { requestId: args.requestId } : {},
      code: args.code,
      message: args.message,
      status: args.status,
      retryable: args.retryable,
      ...args.stage !== undefined ? { stage: args.stage } : {},
      ...args.reason !== undefined ? { reason: args.reason } : {}
    });
    this.name = "HolderExitError";
    if (args.details !== undefined)
      this.details = args.details;
    if (args.outcome !== undefined)
      this.outcome = args.outcome;
    if (args.calls !== undefined)
      this.calls = args.calls;
    if (args.warnings !== undefined)
      this.warnings = args.warnings;
    this.body = args.body;
  }
}
var isObject2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var stringRecord = (value) => {
  if (!isObject2(value))
    return;
  const out = {};
  for (const [key, entry] of Object.entries(value))
    if (typeof entry === "string")
      out[key] = entry;
  return out;
};
function holderExitErrorFromResponse(status, text, requestId) {
  const rid = requestId !== undefined ? { requestId } : {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const fallback = { code: `HTTP_${status}`, message: text || `HTTP ${status}`, status, retryable: false, body, ...rid };
  if (!isObject2(body))
    return new HolderExitError(fallback);
  const top = body;
  const sequence = {
    ...typeof top.outcome === "string" ? { outcome: top.outcome } : {},
    ...Array.isArray(top.calls) ? { calls: top.calls } : {},
    ...Array.isArray(top.warnings) ? { warnings: top.warnings.filter((w) => typeof w === "string") } : {}
  };
  if (isObject2(top.error) && typeof top.error.code === "string" && typeof top.error.message === "string") {
    const error = top.error;
    const details = stringRecord(error.details);
    return new HolderExitError({
      code: error.code,
      message: error.message,
      status,
      retryable: error.retryable === true,
      ...typeof error.stage === "string" ? { stage: error.stage } : {},
      ...typeof error.reason === "string" ? { reason: error.reason } : {},
      ...details ? { details } : {},
      ...sequence,
      body,
      ...rid
    });
  }
  if (top.success === false && typeof top.error === "string" && typeof top.code === "string") {
    const details = stringRecord(top.details);
    return new HolderExitError({
      code: top.code,
      message: top.error,
      status,
      retryable: top.retryable === true,
      ...details ? { details } : {},
      body,
      ...rid
    });
  }
  if (top.error === true && typeof top.payload === "string") {
    return new HolderExitError({
      code: typeof top.code === "string" ? top.code : `HTTP_${status}`,
      message: top.payload,
      status,
      retryable: status === 503 || status === 429,
      body,
      ...rid
    });
  }
  return new HolderExitError(fallback);
}

// src/hyperliquid.ts
import { keccak_256 } from "@noble/hashes/sha3";

// src/hyperliquid-markets.ts
var INFO_URLS = {
  mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info"
};
var ONE = 10n ** 18n;
var DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

class PerpsMarketError extends Error {
  code;
  retryable;
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "PerpsMarketError";
    this.retryable = code === "PERPS_UNAVAILABLE";
  }
}
function unavailable() {
  throw new PerpsMarketError("PERPS_UNAVAILABLE", "Hyperliquid market data is unavailable; retry shortly.");
}
function usage(message) {
  throw new PerpsMarketError("PERPS_USAGE", message);
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function decimal(value) {
  return typeof value === "string" && value.length <= 100 && DECIMAL.test(value) && (value.split(".")[1]?.length ?? 0) <= 18;
}
function scaled(value) {
  const negative = value.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const result = BigInt(whole) * ONE + BigInt(fraction.padEnd(18, "0"));
  return negative ? -result : result;
}
function nonnegative(value) {
  return decimal(value) && !value.startsWith("-") ? scaled(value) : null;
}
function fixed(value, places) {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(18 - places);
  const rounded = (abs + divisor / 2n) / divisor;
  const digits = rounded.toString().padStart(places + 1, "0");
  return `${negative && rounded !== 0n ? "-" : ""}${places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits}`;
}
var DEX_COIN = /^([A-Za-z0-9]{1,12}):([A-Za-z0-9]{1,20})$/;
var MAIN_COIN = /^[A-Za-z0-9]{1,20}$/;
function parsePerpsCoin(coin) {
  if (typeof coin !== "string")
    return null;
  if (MAIN_COIN.test(coin))
    return { dex: "", coin };
  const m = DEX_COIN.exec(coin);
  if (!m || !m[1] || !m[2])
    return null;
  return { dex: m[1].toLowerCase(), coin: `${m[1].toLowerCase()}:${m[2]}` };
}
function parsePerpsDex(dex) {
  if (dex === undefined || dex === null || dex === "")
    return "";
  if (typeof dex !== "string" || !/^[A-Za-z0-9]{1,12}$/.test(dex))
    return null;
  return dex.toLowerCase();
}
function perpsAssetId(dexIndex, indexInMeta) {
  return dexIndex === 0 ? indexInMeta : 1e5 + dexIndex * 1e4 + indexInMeta;
}
function perpsMarginMode(meta) {
  return meta.onlyIsolated === true || meta.marginMode === "noCross" || meta.marginMode === "strictIsolated" ? "isolated" : "cross";
}
var COLLATERAL_NAMES = { 0: "USDC", 235: "USDE", 268: "USDT0", 360: "USDH" };
function perpsCollateralName(token) {
  return COLLATERAL_NAMES[token] ?? `spot token ${token}`;
}
var PERPS_MAIN_TAKER_FEE_PCT = "0.045";
var PERPS_MAIN_MAKER_FEE_PCT = "0.015";
var PERPS_FEE_WARNING_MULTIPLIER = 2;
function perpsFeeMultiplier(meta, dex) {
  if (dex === "")
    return "1";
  const share = nonnegative(meta.deployerFeeScale ?? "0") ?? 0n;
  let multiple = share <= ONE ? ONE + share : 2n * share;
  if (meta.growthMode === "enabled")
    multiple = multiple / 10n;
  return trim(multiple);
}
function trim(value) {
  return fixed(value, 18).replace(/\.?0+$/, "") || "0";
}
function perpsDexTerms(meta, dex, collateralToken) {
  const name = dex?.name ?? "";
  const multiplier = perpsFeeMultiplier(meta, name);
  const scaledMultiplier = scaled(multiplier);
  const pct = (base) => trim(scaled(base) * scaledMultiplier / ONE);
  return {
    dex: name,
    dexName: dex?.fullName ?? null,
    deployer: dex?.deployer ?? null,
    oracleSource: dex ? "deployer" : "validators",
    oracleSetters: dex?.oracleSetters ?? [],
    marginMode: perpsMarginMode(meta),
    collateral: perpsCollateralName(collateralToken),
    feeMultiplier: multiplier,
    takerFeePct: pct(PERPS_MAIN_TAKER_FEE_PCT),
    makerFeePct: pct(PERPS_MAIN_MAKER_FEE_PCT),
    feeWarning: scaledMultiplier > BigInt(PERPS_FEE_WARNING_MULTIPLIER) * ONE ? `${meta.name} charges ${multiplier}x the main exchange's fee (its deployer sets it), above Candle's ${PERPS_FEE_WARNING_MULTIPLIER}x warning line` : null
  };
}
function address(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}
function parsePerpDexs(value) {
  if (!Array.isArray(value))
    return unavailable();
  const dexes = [];
  for (const [index, entry] of value.entries()) {
    if (index === 0 || entry === null)
      continue;
    if (!object(entry) || typeof entry.name !== "string" || !/^[a-z0-9]{1,12}$/.test(entry.name) || !address(entry.deployer) || entry.oracleUpdater !== null && entry.oracleUpdater !== undefined && !address(entry.oracleUpdater))
      return unavailable();
    const setters = new Set;
    if (address(entry.oracleUpdater))
      setters.add(entry.oracleUpdater.toLowerCase());
    if (Array.isArray(entry.subDeployers)) {
      for (const pair of entry.subDeployers)
        if (Array.isArray(pair) && pair[0] === "setOracle" && Array.isArray(pair[1])) {
          for (const a of pair[1])
            if (address(a))
              setters.add(a.toLowerCase());
        }
    }
    if (setters.size === 0)
      setters.add(entry.deployer.toLowerCase());
    dexes.push({
      index,
      name: entry.name,
      fullName: typeof entry.fullName === "string" ? entry.fullName : entry.name,
      deployer: entry.deployer.toLowerCase(),
      oracleUpdater: address(entry.oracleUpdater) ? entry.oracleUpdater.toLowerCase() : null,
      oracleSetters: [...setters].sort()
    });
  }
  return dexes;
}
async function readHyperliquidPerpDexs(fetcher, network) {
  return parsePerpDexs(await info(fetcher, network, { type: "perpDexs" }));
}
function at(values, index) {
  const value = values[index];
  if (value === undefined)
    return unavailable();
  return value;
}
function integer(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function parseMarkets(value) {
  if (!Array.isArray(value) || value.length !== 2)
    return unavailable();
  const [meta, ctxs] = value;
  if (!object(meta) || !Array.isArray(meta.universe) || !Array.isArray(ctxs) || meta.universe.length !== ctxs.length)
    return unavailable();
  for (const row of meta.universe) {
    if (!object(row) || typeof row.name !== "string" || !integer(row.szDecimals) || row.szDecimals > 6 || !integer(row.maxLeverage))
      return unavailable();
    for (const key of ["isDelisted", "onlyIsolated"])
      if (row[key] !== undefined && typeof row[key] !== "boolean")
        return unavailable();
    if (row.marginTableId !== undefined && !integer(row.marginTableId))
      return unavailable();
    for (const key of ["marginMode", "growthMode"])
      if (row[key] !== undefined && row[key] !== null && typeof row[key] !== "string")
        return unavailable();
    if (row.deployerFeeScale !== undefined && nonnegative(row.deployerFeeScale) === null)
      return unavailable();
  }
  if (meta.collateralToken !== undefined && !integer(meta.collateralToken))
    return unavailable();
  for (const ctx of ctxs) {
    if (!object(ctx))
      return unavailable();
    for (const key of ["markPx", "midPx", "oraclePx", "openInterest", "funding", "dayNtlVlm", "prevDayPx", "premium"]) {
      if (ctx[key] !== undefined && ctx[key] !== null && !decimal(ctx[key]))
        return unavailable();
    }
    if (ctx.impactPxs != null && (!Array.isArray(ctx.impactPxs) || ctx.impactPxs.length !== 2 || !ctx.impactPxs.every(decimal)))
      return unavailable();
  }
  const marginTables = new Map;
  if (meta.marginTables !== undefined) {
    if (!Array.isArray(meta.marginTables))
      return unavailable();
    for (const entry of meta.marginTables) {
      if (!Array.isArray(entry) || !integer(entry[0]) || !object(entry[1]) || !Array.isArray(entry[1].marginTiers))
        return unavailable();
      const tiers = [];
      for (const tier of entry[1].marginTiers) {
        if (!object(tier) || nonnegative(tier.lowerBound) === null || !integer(tier.maxLeverage))
          return unavailable();
        tiers.push({ lowerBoundUsd: tier.lowerBound, maxLeverage: tier.maxLeverage });
      }
      marginTables.set(entry[0], tiers);
    }
  }
  return {
    universe: meta.universe,
    ctxs,
    marginTables,
    ...meta.collateralToken === undefined ? {} : { collateralToken: meta.collateralToken }
  };
}
async function info(fetcher, network, body) {
  try {
    const response = await fetcher(INFO_URLS[network], {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
      redirect: "error"
    });
    if (!response.ok)
      return unavailable();
    return JSON.parse(await response.text());
  } catch {
    return unavailable();
  }
}
async function readHyperliquidMarkets(fetcher, network, dex = "") {
  return parseMarkets(await info(fetcher, network, dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" }));
}
function perpsMarketGate(meta, ctx, minOpenInterestUsd, dex = {
  name: "",
  collateralToken: 0,
  opensRefused: []
}) {
  if (dex.name !== "" && dex.collateralToken !== 0)
    return { tradeable: false, reason: "collateral" };
  if (dex.name !== "" && dex.opensRefused.includes(dex.name))
    return { tradeable: false, reason: "dexOpensRefused" };
  if (meta.isDelisted === true)
    return { tradeable: false, reason: "delisted" };
  const mark = nonnegative(ctx.markPx);
  const mid = nonnegative(typeof ctx.midPx === "string" ? ctx.midPx : ctx.markPx);
  const oi = nonnegative(ctx.openInterest);
  if (mark === null || mid === null || oi === null)
    return { tradeable: false, reason: "noPrice" };
  const divisor = 10n ** 30n;
  const micros = (oi * mark + divisor - 1n) / divisor;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER))
    return unavailable();
  if (minOpenInterestUsd > 0 && micros < BigInt(minOpenInterestUsd) * 1000000n)
    return { tradeable: false, reason: "minOpenInterest" };
  return { tradeable: true, reason: null };
}
function resolve2(snapshot, coin) {
  const exact = snapshot.universe.findIndex((row) => row.name === coin);
  if (exact !== -1)
    return exact;
  const matches = snapshot.universe.map((row, i) => ({ row, i })).filter(({ row }) => row.name.toLowerCase() === coin.toLowerCase());
  if (matches.length === 1)
    return at(matches, 0).i;
  return notFound(coin);
}
function notFound(coin) {
  throw new PerpsMarketError("PERPS_MARKET_NOT_FOUND", coin.includes(":") ? `${coin} is not a market on that Hyperliquid builder dex.` : `${coin} is not a market on Hyperliquid's main perp exchange.`);
}
var PERPS_CANDLE_INTERVALS = [
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "8h",
  "12h",
  "1d",
  "3d",
  "1w",
  "1M"
];
var INTERVAL_MS = [
  60000,
  180000,
  300000,
  900000,
  1800000,
  3600000,
  7200000,
  14400000,
  28800000,
  43200000,
  86400000,
  259200000,
  604800000,
  2678400000
];
function perpsCandleWindow(opts, now) {
  const interval = opts.interval ?? "1h";
  const index = PERPS_CANDLE_INTERVALS.indexOf(interval);
  if (index < 0)
    return usage(`interval must be one of ${PERPS_CANDLE_INTERVALS.join(" ")}.`);
  const count = bounded(opts.count, 100, 1, 5000, "count");
  const raw = opts.end;
  const endTime = raw === undefined ? now : epoch(raw);
  const startTime = endTime - count * at(INTERVAL_MS, index);
  if (!Number.isSafeInteger(endTime) || endTime < 0 || endTime > now || startTime < 0)
    return usage("end must be an ISO 8601 time or epoch milliseconds, no later than now.");
  return { interval, count, startTime, endTime };
}
function epoch(raw) {
  return typeof raw === "number" || /^\d+$/.test(raw) ? Number(raw) : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : NaN;
}
var PERPS_FUNDING_HISTORY_MAX_MS = 30 * 86400000;
var PERPS_FUNDING_HISTORY_MAX_ROWS = 500;
function perpsFundingWindow(opts, now) {
  const endTime = opts.end === undefined ? now : epoch(opts.end);
  if (!Number.isSafeInteger(endTime) || endTime < 0 || endTime > now)
    return usage("end must be an ISO 8601 time or epoch milliseconds, no later than now.");
  const startTime = opts.start === undefined ? endTime - 86400000 : epoch(opts.start);
  if (!Number.isSafeInteger(startTime) || startTime < 0 || startTime > endTime)
    return usage("start must be an ISO 8601 time or epoch milliseconds, no later than end.");
  if (endTime - startTime > PERPS_FUNDING_HISTORY_MAX_MS)
    return usage("start must be at most 30 days before end.");
  return { startTime, endTime };
}
function bounded(value, fallback, min, max, name) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max)
    return usage(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}
function parsePerpsFundingHistory(value, coin, window) {
  if (!Array.isArray(value))
    return unavailable();
  const funding = [];
  for (const row of value) {
    if (!object(row) || row.coin !== coin || !integer(row.time) || !decimal(row.fundingRate) || !decimal(row.premium))
      return unavailable();
    if (row.time >= window.startTime && row.time <= window.endTime)
      funding.push({
        time: row.time,
        fundingRate: row.fundingRate,
        fundingAprPct: fixed(scaled(row.fundingRate) * 876000n, 2),
        premium: row.premium
      });
  }
  funding.sort((a, b) => a.time - b.time);
  return {
    funding: funding.slice(0, PERPS_FUNDING_HISTORY_MAX_ROWS),
    truncated: funding.length > PERPS_FUNDING_HISTORY_MAX_ROWS
  };
}

class PerpsMarketReader {
  opts;
  configPromise;
  coreCache;
  extrasCache;
  corePending;
  extrasPending;
  dexCache = new Map;
  dexPending = new Map;
  dexesCache;
  dexesPending;
  now;
  constructor(opts) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }
  key() {
    if (!this.opts.apiKey?.trim())
      throw new PerpsMarketError("PERPS_KEY_REQUIRED", "Configure a Candle agent key (any scope) to read perps markets.");
  }
  config() {
    this.key();
    this.configPromise ??= (async () => {
      try {
        const value = await this.opts.readConfig();
        if (!object(value) || !object(value.limits) || !integer(value.limits.minOpenInterestUsd) || value.network !== "mainnet" && value.network !== "testnet")
          throw new Error("config shape");
        const refused = value.limits.dexOpensRefused;
        return {
          minOpenInterestUsd: value.limits.minOpenInterestUsd,
          source: "server",
          network: value.network,
          dexOpensRefused: Array.isArray(refused) ? refused.filter((d) => typeof d === "string") : [],
          warnings: []
        };
      } catch {
        return {
          minOpenInterestUsd: 1e6,
          source: "default",
          dexOpensRefused: [],
          warnings: ["Candle config unavailable; using the release's default OI floor."]
        };
      }
    })();
    return this.configPromise;
  }
  core() {
    const ttl = this.opts.cacheMs ?? 5000;
    if (this.coreCache && ttl > 0 && this.now() - this.coreCache.at < ttl)
      return Promise.resolve(this.coreCache.value);
    this.corePending ??= readHyperliquidMarkets(this.opts.fetcher, this.opts.network).then((value) => {
      this.coreCache = { value, at: this.now() };
      return value;
    }).finally(() => {
      this.corePending = undefined;
    });
    return this.corePending;
  }
  dexCore(dex) {
    const ttl = this.opts.cacheMs ?? 5000;
    const hit = this.dexCache.get(dex);
    if (hit && ttl > 0 && this.now() - hit.at < ttl)
      return Promise.resolve(hit.value);
    let pending = this.dexPending.get(dex);
    if (!pending) {
      pending = readHyperliquidMarkets(this.opts.fetcher, this.opts.network, dex).then((value) => {
        this.dexCache.set(dex, { value, at: this.now() });
        return value;
      }).finally(() => {
        this.dexPending.delete(dex);
      });
      this.dexPending.set(dex, pending);
    }
    return pending;
  }
  dexes() {
    const ttl = this.opts.cacheMs ?? 5000;
    if (this.dexesCache && ttl > 0 && this.now() - this.dexesCache.at < ttl)
      return Promise.resolve(this.dexesCache.value);
    this.dexesPending ??= readHyperliquidPerpDexs(this.opts.fetcher, this.opts.network).then((value) => {
      this.dexesCache = { value, at: this.now() };
      return value;
    }).finally(() => {
      this.dexesPending = undefined;
    });
    return this.dexesPending;
  }
  async dex(name) {
    const found = (await this.dexes()).find((d) => d.name === name);
    if (!found)
      throw new PerpsMarketError("PERPS_MARKET_NOT_FOUND", `${name} is not a Hyperliquid builder dex.`);
    return found;
  }
  async locate(coin) {
    const parsed = parsePerpsCoin(coin);
    if (!parsed)
      return notFound(coin);
    if (parsed.dex === "") {
      const snapshot2 = await this.core();
      return { snapshot: snapshot2, index: resolve2(snapshot2, parsed.coin), dex: null };
    }
    const dex = await this.dex(parsed.dex);
    const snapshot = await this.dexCore(dex.name);
    return { snapshot, index: resolve2(snapshot, parsed.coin), dex };
  }
  extras() {
    const ttl = this.opts.cacheMs ?? 5000;
    if (this.extrasCache && ttl > 0 && this.now() - this.extrasCache.at < ttl)
      return Promise.resolve(this.extrasCache.value);
    this.extrasPending ??= (async () => {
      const warnings = [];
      const [predicted, cap] = await Promise.all([
        info(this.opts.fetcher, this.opts.network, { type: "predictedFundings" }).then((value2) => {
          if (!Array.isArray(value2))
            return unavailable();
          const map = new Map;
          for (const entry of value2) {
            if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1]))
              return unavailable();
            for (const venue of entry[1]) {
              if (!Array.isArray(venue) || typeof venue[0] !== "string")
                return unavailable();
              if (venue[0] === "HlPerp" && venue[1] !== null) {
                if (!object(venue[1]) || !decimal(venue[1].fundingRate) || !integer(venue[1].nextFundingTime))
                  return unavailable();
                map.set(entry[0], { fundingRate: venue[1].fundingRate, nextFundingTime: venue[1].nextFundingTime });
              }
            }
          }
          return map;
        }).catch(() => {
          warnings.push("Predicted funding unavailable.");
          return null;
        }),
        info(this.opts.fetcher, this.opts.network, { type: "perpsAtOpenInterestCap" }).then((value2) => {
          if (!Array.isArray(value2) || !value2.every((v) => typeof v === "string"))
            return unavailable();
          return new Set(value2);
        }).catch(() => {
          warnings.push("Open-interest caps unavailable.");
          return null;
        })
      ]);
      const value = { predicted, cap, warnings: warnings.sort() };
      this.extrasCache = { value, at: this.now() };
      return value;
    })().finally(() => {
      this.extrasPending = undefined;
    });
    return this.extrasPending;
  }
  envelope(config, warnings = [], readAt = this.now()) {
    const mismatch = config.network !== undefined && config.network !== this.opts.network;
    return {
      success: true,
      network: this.opts.network,
      readAt,
      gate: {
        minOpenInterestUsd: config.minOpenInterestUsd,
        source: config.source,
        ...config.dexOpensRefused.length > 0 ? { dexOpensRefused: config.dexOpensRefused } : {}
      },
      warnings: [
        ...config.warnings,
        ...warnings,
        ...mismatch ? ["Candle and client networks differ; tradeability is unknown."] : []
      ]
    };
  }
  row(core, extras, config, asset, dex = null) {
    const meta = at(core.universe, asset);
    const ctx = at(core.ctxs, asset);
    const collateralToken = core.collateralToken ?? 0;
    const mark = ctx.markPx == null ? null : scaled(ctx.markPx);
    const oi = ctx.openInterest == null ? null : scaled(ctx.openInterest);
    const prev = ctx.prevDayPx == null ? null : scaled(ctx.prevDayPx);
    const predicted = extras.predicted?.get(meta.name);
    return {
      coin: meta.name,
      asset: perpsAssetId(dex?.index ?? 0, asset),
      markPx: ctx.markPx ?? null,
      oraclePx: ctx.oraclePx ?? null,
      midPx: ctx.midPx ?? null,
      fundingRate: ctx.funding ?? null,
      fundingAprPct: ctx.funding == null ? null : fixed(scaled(ctx.funding) * 876000n, 2),
      predictedFundingRate: predicted?.fundingRate ?? null,
      nextFundingTime: predicted?.nextFundingTime ?? null,
      openInterest: ctx.openInterest ?? null,
      openInterestUsd: oi === null || mark === null ? null : fixed(oi * mark / ONE, 2),
      dayNotionalVolumeUsd: ctx.dayNtlVlm ?? null,
      prevDayPx: ctx.prevDayPx ?? null,
      change24hPct: prev === null || prev === 0n || mark === null ? null : fixed((mark - prev) * 100n * ONE / prev, 1),
      maxLeverage: meta.maxLeverage,
      onlyIsolated: perpsMarginMode(meta) === "isolated",
      isDelisted: meta.isDelisted === true,
      atOpenInterestCap: dex ? null : extras.cap?.has(meta.name) ?? null,
      candle: config.network !== undefined && config.network !== this.opts.network ? { tradeable: null, reason: "networkMismatch" } : perpsMarketGate(meta, ctx, config.minOpenInterestUsd, {
        name: dex?.name ?? "",
        collateralToken,
        opensRefused: config.dexOpensRefused
      }),
      dex: dex?.name ?? "",
      terms: perpsDexTerms(meta, dex, collateralToken)
    };
  }
  async markets(opts = {}) {
    this.key();
    const sort = opts.sort ?? "volume";
    if (!["volume", "oi", "funding", "change", "name"].includes(sort))
      return usage("sort must be volume, oi, funding, change or name.");
    const limit = opts.limit === undefined ? undefined : bounded(opts.limit, 500, 1, 500, "limit");
    const dexFilter = opts.dex === "all" ? "all" : parsePerpsDex(opts.dex);
    if (dexFilter === null)
      return usage("dex must be a builder dex name such as xyz, or all.");
    const main = dexFilter === "" || dexFilter === "all";
    const [config, core, extras] = await Promise.all([this.config(), main ? this.core() : null, this.extras()]);
    const listed = [];
    let dexes = null;
    const skipped = [];
    if (core)
      listed.push({ snapshot: core, dex: null });
    if (dexFilter !== "") {
      dexes = await this.dexes();
      const wanted = dexFilter === "all" ? dexes : [await this.dex(dexFilter)];
      const settled = await Promise.allSettled(wanted.map((d) => this.dexCore(d.name)));
      for (const [i, d] of wanted.entries()) {
        const result = at(settled, i);
        if (result.status === "fulfilled")
          listed.push({ snapshot: result.value, dex: d });
        else if (dexFilter === "all")
          skipped.push(d.name);
        else
          throw result.reason;
      }
    }
    const rows = listed.flatMap(({ snapshot, dex }) => snapshot.universe.map((_, asset) => this.row(snapshot, extras, config, asset, dex))).filter((row) => opts.all || row.candle.tradeable !== false);
    const field = {
      volume: "dayNotionalVolumeUsd",
      oi: "openInterestUsd",
      funding: "fundingRate",
      change: "change24hPct"
    };
    rows.sort((a, b) => {
      if (sort !== "name") {
        const av = a[field[sort]];
        const bv = b[field[sort]];
        if (av === null && bv !== null)
          return 1;
        if (bv === null && av !== null)
          return -1;
        if (av !== null && bv !== null) {
          const diff = scaled(bv) - scaled(av);
          if (diff !== 0n)
            return diff > 0n ? 1 : -1;
        }
      }
      return a.coin < b.coin ? -1 : a.coin > b.coin ? 1 : 0;
    });
    const dexRows = dexes === null ? undefined : await Promise.all((dexFilter === "all" ? dexes : dexes.filter((d) => d.name === dexFilter)).map(async (d) => {
      if (skipped.includes(d.name))
        return { ...d, collateral: null, tradeable: null };
      const token = (await this.dexCore(d.name)).collateralToken ?? 0;
      return {
        ...d,
        collateral: perpsCollateralName(token),
        tradeable: token === 0 && !config.dexOpensRefused.includes(d.name)
      };
    }));
    const warnings = [...extras.warnings, ...skipped.map((d) => `Builder dex ${d} markets unavailable.`)];
    return {
      ...this.envelope(config, warnings, Math.max(this.coreCache?.at ?? 0, this.extrasCache?.at ?? 0)),
      markets: limit === undefined ? rows : rows.slice(0, limit),
      ...dexRows ? { dexes: dexRows } : {}
    };
  }
  async market(coin) {
    this.key();
    const [config, located, extras] = await Promise.all([this.config(), this.locate(coin), this.extras()]);
    const core = located.snapshot;
    const asset = located.index;
    const meta = at(core.universe, asset);
    const ctx = at(core.ctxs, asset);
    const readAt = located.dex ? this.dexCache.get(located.dex.name)?.at ?? 0 : this.coreCache?.at ?? 0;
    return {
      ...this.envelope(config, extras.warnings, Math.max(readAt, this.extrasCache?.at ?? 0)),
      market: {
        ...this.row(core, extras, config, asset, located.dex),
        szDecimals: meta.szDecimals,
        maxPriceDecimals: 6 - meta.szDecimals,
        priceRule: "at most 5 significant figures",
        minOrderUsd: 10,
        impactBidPx: ctx.impactPxs?.[0] ?? null,
        impactAskPx: ctx.impactPxs?.[1] ?? null,
        premium: ctx.premium ?? null,
        marginTiers: core.marginTables.get(meta.marginTableId ?? -1) ?? [
          { lowerBoundUsd: "0", maxLeverage: meta.maxLeverage }
        ]
      }
    };
  }
  async book(coin, opts = {}) {
    this.key();
    const depth = bounded(opts.depth, 20, 1, 20, "depth");
    if (opts.sigFigs !== undefined)
      bounded(opts.sigFigs, 5, 2, 5, "sigFigs");
    const [config, located] = await Promise.all([this.config(), this.locate(coin)]);
    const canonical = at(located.snapshot.universe, located.index).name;
    const value = await info(this.opts.fetcher, this.opts.network, {
      type: "l2Book",
      coin: canonical,
      ...opts.sigFigs === undefined ? {} : { nSigFigs: opts.sigFigs }
    });
    if (!object(value) || value.coin !== canonical || !integer(value.time) || !Array.isArray(value.levels) || value.levels.length !== 2)
      return unavailable();
    const sides = [];
    for (const side of value.levels) {
      if (!Array.isArray(side))
        return unavailable();
      const levels = [];
      for (const level of side) {
        if (!object(level) || nonnegative(level.px) === null || nonnegative(level.sz) === null || !integer(level.n))
          return unavailable();
        levels.push({ px: level.px, sz: level.sz, n: level.n });
      }
      sides.push(levels);
    }
    const bids = at(sides, 0).sort((a, b) => scaled(a.px) > scaled(b.px) ? -1 : scaled(a.px) < scaled(b.px) ? 1 : 0).slice(0, depth);
    const asks = at(sides, 1).sort((a, b) => scaled(a.px) < scaled(b.px) ? -1 : scaled(a.px) > scaled(b.px) ? 1 : 0).slice(0, depth);
    const bid = bids[0];
    const ask = asks[0];
    const spread = bid && ask ? scaled(ask.px) - scaled(bid.px) : null;
    const mid = bid && ask ? (scaled(ask.px) + scaled(bid.px)) / 2n : null;
    return {
      ...this.envelope(config),
      coin: canonical,
      time: value.time,
      bids,
      asks,
      spreadPx: spread === null ? null : fixed(spread, 18).replace(/\.?0+$/, ""),
      midPx: mid === null ? null : fixed(mid, 18).replace(/\.?0+$/, ""),
      spreadBps: spread === null || mid === null || mid === 0n ? null : fixed(spread * 10000n * ONE / mid, 2)
    };
  }
  async candles(coin, opts = {}) {
    this.key();
    const window = perpsCandleWindow(opts, this.now());
    const [config, located] = await Promise.all([this.config(), this.locate(coin)]);
    const canonical = at(located.snapshot.universe, located.index).name;
    const value = await info(this.opts.fetcher, this.opts.network, {
      type: "candleSnapshot",
      req: { coin: canonical, interval: window.interval, startTime: window.startTime, endTime: window.endTime }
    });
    if (!Array.isArray(value))
      return unavailable();
    const candles = [];
    for (const c of value) {
      if (!object(c) || !integer(c.t) || !integer(c.T) || !integer(c.n) || ![c.o, c.h, c.l, c.c, c.v].every((v) => nonnegative(v) !== null) || c.s !== canonical || c.i !== window.interval)
        return unavailable();
      if (c.t <= window.endTime && c.T >= window.startTime)
        candles.push({
          t: c.t,
          T: c.T,
          o: c.o,
          h: c.h,
          l: c.l,
          c: c.c,
          v: c.v,
          n: c.n
        });
    }
    candles.sort((a, b) => a.t - b.t);
    return {
      ...this.envelope(config),
      coin: canonical,
      interval: window.interval,
      candles: candles.slice(-window.count)
    };
  }
  async fundingHistory(coin, opts = {}) {
    this.key();
    const window = perpsFundingWindow(opts, this.now());
    const [config, located] = await Promise.all([this.config(), this.locate(coin)]);
    const canonical = at(located.snapshot.universe, located.index).name;
    const value = await info(this.opts.fetcher, this.opts.network, {
      type: "fundingHistory",
      coin: canonical,
      startTime: window.startTime,
      endTime: window.endTime
    });
    return {
      ...this.envelope(config),
      coin: canonical,
      startTime: window.startTime,
      endTime: window.endTime,
      ...parsePerpsFundingHistory(value, canonical, window)
    };
  }
  async predictedFunding() {
    this.key();
    const [config, core, extras] = await Promise.all([this.config(), this.core(), this.extras()]);
    if (extras.predicted === null)
      return unavailable();
    const predicted = [];
    for (const meta of core.universe) {
      const row = extras.predicted.get(meta.name);
      if (row)
        predicted.push({
          coin: meta.name,
          fundingRate: row.fundingRate,
          fundingAprPct: fixed(scaled(row.fundingRate) * 876000n, 2),
          nextFundingTime: row.nextFundingTime
        });
    }
    predicted.sort((a, b) => a.coin < b.coin ? -1 : a.coin > b.coin ? 1 : 0);
    return { ...this.envelope(config, extras.warnings, this.extrasCache?.at ?? this.now()), predicted };
  }
}

// src/hyperliquid.ts
var HYPERLIQUID_ALLOWED_ACTION_TYPES = [
  "order",
  "cancel",
  "modify",
  "updateLeverage",
  "updateIsolatedMargin",
  "scheduleCancel",
  "agentSetAbstraction",
  "trailingStop"
];
var HYPERLIQUID_EXCHANGE_URLS = {
  mainnet: "https://api.hyperliquid.xyz/exchange",
  testnet: "https://api.hyperliquid-testnet.xyz/exchange"
};
var HYPERLIQUID_INFO_URLS = {
  mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info"
};
var CANDLE_HYPERLIQUID_BUILDER_ADDRESS = "0xc43ff1f6ad9f93fc94558e07c2071b8458e7470b";
function resolveHyperliquidBuilder(override, releasePin = CANDLE_HYPERLIQUID_BUILDER_ADDRESS) {
  const builder = override === undefined ? releasePin : override;
  if (typeof builder !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(builder) || /^0x0{40}$/.test(builder))
    throw new Error("PERPS_BUILD_REFUSED: no valid nonzero Hyperliquid builder address in the explicit override or release pin.");
  return builder.toLowerCase();
}
var HYPERLIQUID_MAX_BUILDER_FEE_TENTHS_BPS = 100;
var HYPERLIQUID_MAX_BUILDER_FEE_RATE = "0.1%";
var HYPERLIQUID_SIGNATURE_CHAIN_ID = "0xa4b1";
var ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
var UINT64_MAX = (1n << 64n) - 1n;
var INT64_MIN = -(1n << 63n);
function pushUint(out, value, width) {
  for (let i = width - 1;i >= 0; i--)
    out.push(Number(value >> BigInt(i * 8) & 0xffn));
}
function packInteger(out, value) {
  if (value >= 0n) {
    if (value > UINT64_MAX)
      throw new Error("msgpack: integer above uint64");
    if (value < 0x80n)
      out.push(Number(value));
    else if (value <= 0xffn) {
      out.push(204);
      pushUint(out, value, 1);
    } else if (value <= 0xffffn) {
      out.push(205);
      pushUint(out, value, 2);
    } else if (value <= 0xffffffffn) {
      out.push(206);
      pushUint(out, value, 4);
    } else {
      out.push(207);
      pushUint(out, value, 8);
    }
    return;
  }
  if (value < INT64_MIN)
    throw new Error("msgpack: integer below int64");
  if (value >= -32n)
    out.push(Number(value & 0xffn));
  else if (value >= -128n) {
    out.push(208);
    pushUint(out, value & 0xffn, 1);
  } else if (value >= -32768n) {
    out.push(209);
    pushUint(out, value & 0xffffn, 2);
  } else if (value >= -2147483648n) {
    out.push(210);
    pushUint(out, value & 0xffffffffn, 4);
  } else {
    out.push(211);
    pushUint(out, value & UINT64_MAX, 8);
  }
}
function packHeader(out, length, fixBase, fixMax, codes) {
  if (length <= fixMax) {
    out.push(fixBase | length);
    return;
  }
  const [c8, c16, c32] = codes;
  if (c8 !== undefined && c8 !== 0 && length <= 255) {
    out.push(c8);
    pushUint(out, BigInt(length), 1);
  } else if (length <= 65535) {
    out.push(c16);
    pushUint(out, BigInt(length), 2);
  } else {
    out.push(c32);
    pushUint(out, BigInt(length), 4);
  }
}
function packValue(out, value) {
  if (value === null)
    out.push(192);
  else if (value === false)
    out.push(194);
  else if (value === true)
    out.push(195);
  else if (typeof value === "bigint")
    packInteger(out, value);
  else if (typeof value === "number") {
    if (!Number.isSafeInteger(value))
      throw new Error(`msgpack: ${value} is not a safe integer`);
    packInteger(out, BigInt(value));
  } else if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    packHeader(out, bytes.length, 160, 31, [217, 218, 219]);
    for (const b of bytes)
      out.push(b);
  } else if (Array.isArray(value)) {
    packHeader(out, value.length, 144, 15, [0, 220, 221]);
    for (const item of value)
      packValue(out, item);
  } else if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    for (const [key] of entries) {
      if (/^(0|[1-9][0-9]*)$/.test(key))
        throw new Error(`msgpack: integer-like key "${key}"`);
    }
    packHeader(out, entries.length, 128, 15, [0, 222, 223]);
    for (const [key, item] of entries) {
      packValue(out, key);
      packValue(out, item);
    }
  } else {
    throw new Error(`msgpack: cannot encode a ${typeof value}`);
  }
}
function msgpackEncode(value) {
  const out = [];
  packValue(out, value);
  return Uint8Array.from(out);
}
function toHex(bytes) {
  let out = "";
  for (const b of bytes)
    out += b.toString(16).padStart(2, "0");
  return out;
}
function hyperliquidActionHash(action, nonce) {
  const n = BigInt(nonce);
  if (n < 0n || n > UINT64_MAX)
    throw new Error("hyperliquidActionHash: nonce out of range");
  const out = Array.from(msgpackEncode(action));
  pushUint(out, n, 8);
  out.push(0);
  return `0x${toHex(keccak_256(Uint8Array.from(out)))}`;
}
function hyperliquidL1TypedData(connectionId, network) {
  return {
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: ZERO_ADDRESS },
    types: {
      Agent: [
        { name: "source", type: "string" },
        { name: "connectionId", type: "bytes32" }
      ]
    },
    primary_type: "Agent",
    message: { source: network === "mainnet" ? "a" : "b", connectionId }
  };
}
function hyperliquidApproveBuilderFeeTypedData(builder, nonce) {
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: ZERO_ADDRESS },
    types: {
      "HyperliquidTransaction:ApproveBuilderFee": [
        { name: "hyperliquidChain", type: "string" },
        { name: "maxFeeRate", type: "string" },
        { name: "builder", type: "address" },
        { name: "nonce", type: "uint64" }
      ]
    },
    primary_type: "HyperliquidTransaction:ApproveBuilderFee",
    message: {
      hyperliquidChain: "Mainnet",
      maxFeeRate: HYPERLIQUID_MAX_BUILDER_FEE_RATE,
      builder: builder.toLowerCase(),
      nonce
    }
  };
}
function canonical(value) {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map(canonical).join(",")}]`;
  const record2 = value;
  return `{${Object.keys(record2).sort().map((key) => `${JSON.stringify(key)}:${canonical(record2[key])}`).join(",")}}`;
}
function sameValue(a, b) {
  return canonical(a) === canonical(b);
}

class HyperliquidOrderGone extends Error {
}
var ORDER_FINISHED_RE = /^(?:filled|canceled|rejected|scheduledCancel|[a-zA-Z]+Canceled|[a-zA-Z]+Rejected)$/;
var CANCEL_TARGET_GONE_RE = /^Order was never placed, already canceled, or filled\b/;
function hyperliquidCancelTargetGone(outcome) {
  if (outcome.status !== "rejected" || outcome.legs.length === 0)
    return false;
  return outcome.legs.every((s) => !!s && typeof s === "object" && CANCEL_TARGET_GONE_RE.test(String(s.error ?? "")));
}
var EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
var HYPERLIQUID_CLOID_RE = /^0x[0-9a-f]{32}$/;
var HYPERLIQUID_STANDARD_ACCOUNT_MODES = ["default", "disabled"];
async function hyperliquidAccountMode(fetcher, network, address2) {
  const res = await fetcher(HYPERLIQUID_INFO_URLS[network], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "userAbstraction", user: address2.toLowerCase() })
  });
  if (!res.ok)
    throw new Error("Cannot read the account mode from Hyperliquid");
  let mode;
  try {
    mode = JSON.parse(await res.text());
  } catch {
    throw new Error("Hyperliquid returned an unreadable account mode");
  }
  if (typeof mode !== "string" || mode.length === 0 || mode.length > 64)
    throw new Error("Hyperliquid returned an unreadable account mode");
  return mode;
}
function perpsSetupStatusProblem(status, expect) {
  if (!HYPERLIQUID_STANDARD_ACCOUNT_MODES.includes(expect.mode) && expect.mode !== "unifiedAccount")
    return `the account is in ${expect.mode} mode on Hyperliquid; Candle trades a unified account (or a standard one setup has not switched yet)`;
  if (status.network !== expect.network)
    return `the setup answer is for ${String(status.network)}`;
  if (typeof status.address !== "string" || status.address.toLowerCase() !== expect.address.toLowerCase())
    return "the setup answer is for a different wallet";
  if (status.mode !== expect.mode)
    return "the setup answer reports a mode Hyperliquid does not";
  if (status.standardMode !== true && expect.mode !== "unifiedAccount")
    return "the setup answer does not report standard mode";
  if (typeof status.builder !== "string" || status.builder.toLowerCase() !== expect.builder.toLowerCase())
    return "the setup answer names a builder that is not Candle's";
  if (status.ready === true && (typeof status.approvedFeeTenthsBps !== "number" || status.approvedFeeTenthsBps < HYPERLIQUID_MAX_BUILDER_FEE_TENTHS_BPS))
    return "the setup answer reports ready without Candle's builder approval";
  if (status.ready !== true && status.action?.type === "agentSetAbstraction") {
    if (!HYPERLIQUID_STANDARD_ACCOUNT_MODES.includes(expect.mode))
      return "the setup answer switches an account that is not in standard mode";
    if (typeof status.approvedFeeTenthsBps !== "number" || status.approvedFeeTenthsBps < HYPERLIQUID_MAX_BUILDER_FEE_TENTHS_BPS)
      return "the setup answer switches the account before Candle's builder approval";
  }
  return null;
}
function checkBuilderField(action, builder) {
  if (!("builder" in action) || action.builder === undefined)
    return null;
  const field = action.builder;
  if (typeof field !== "object" || field === null)
    return "builder field is not an object";
  if (typeof field.b !== "string" || field.b.toLowerCase() !== builder.toLowerCase()) {
    return "the order names a builder that is not Candle's";
  }
  if (typeof field.f !== "number" || !Number.isInteger(field.f) || field.f <= 0 || field.f > HYPERLIQUID_MAX_BUILDER_FEE_TENTHS_BPS) {
    return "the builder fee is outside Candle's 0.1% maximum";
  }
  return null;
}
function decimal2(value) {
  if (typeof value !== "string" || !/^-?(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/.test(value))
    return null;
  const negative = value.startsWith("-");
  const [whole = "0", frac = ""] = (negative ? value.slice(1) : value).split(".");
  const n = BigInt(whole) * 10n ** 18n + BigInt(frac.padEnd(18, "0"));
  return negative ? -n : n;
}
var ACTION_KEYS = {
  order: { required: ["type", "orders", "grouping"], optional: ["builder"] },
  cancel: { required: ["type", "cancels"], optional: [] },
  modify: { required: ["type", "oid", "order"], optional: [] },
  updateLeverage: { required: ["type", "asset", "isCross", "leverage"], optional: [] },
  updateIsolatedMargin: { required: ["type", "asset", "isBuy", "ntli"], optional: [] },
  scheduleCancel: { required: ["type"], optional: ["time"] },
  agentSetAbstraction: { required: ["type", "abstraction"], optional: [] },
  trailingStop: {
    required: ["type", "asset", "isBuy", "sz", "reduceOnly", "retracement", "activationPx"],
    optional: []
  }
};
function exactKeys(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const keys = Object.keys(value);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
}
function actionShapeProblem(action) {
  const shape = ACTION_KEYS[String(action.type)];
  if (!shape)
    return null;
  if (!exactKeys(action, shape.required, shape.optional))
    return `the ${String(action.type)} action carries unexpected or missing fields`;
  if (action.type === "agentSetAbstraction" && action.abstraction !== "u")
    return "Candle switches an account only to unified";
  if (action.type === "order") {
    if (!["na", "normalTpsl", "positionTpsl"].includes(action.grouping))
      return "unexpected order grouping";
    if (action.builder !== undefined && !exactKeys(action.builder, ["b", "f"]))
      return "builder field is not an object";
  }
  const orders = action.type === "order" ? action.orders : action.type === "modify" ? [action.order] : [];
  if (!Array.isArray(orders))
    return "invalid orders";
  for (const raw of orders) {
    if (!exactKeys(raw, ["a", "b", "p", "s", "r", "t"], ["c"]))
      return "an order carries unexpected or missing fields";
    const o = raw;
    const t = o.t;
    const limit = exactKeys(t, ["limit"]) && exactKeys(t.limit, ["tif"]);
    const trigger = exactKeys(t, ["trigger"]) && exactKeys(t.trigger, ["isMarket", "triggerPx", "tpsl"]);
    if (!limit && !trigger)
      return "an order type carries unexpected or missing fields";
    if (o.c !== undefined && (typeof o.c !== "string" || !HYPERLIQUID_CLOID_RE.test(o.c)))
      return "an order carries a malformed client order id";
  }
  if (action.type === "cancel") {
    const cancels = action.cancels;
    if (!Array.isArray(cancels) || cancels.some((c) => !exactKeys(c, ["a", "o"]) || !Number.isSafeInteger(c.o) || c.o < 0))
      return "a cancel carries unexpected or missing fields";
  }
  if (action.type === "modify") {
    const oid = action.oid;
    if (!(Number.isSafeInteger(oid) && oid >= 0) && !(typeof oid === "string" && HYPERLIQUID_CLOID_RE.test(oid)))
      return "the modify names no order";
  }
  if (action.type === "scheduleCancel" && "time" in action && (!Number.isSafeInteger(action.time) || action.time <= 0))
    return "the scheduled cancel carries an invalid time";
  if (action.type === "trailingStop")
    return trailingShapeProblem(action);
  return null;
}
var HYPERLIQUID_TRAILING_MIN_BPS = 10;
var HYPERLIQUID_TRAILING_MAX_BPS = 2500;
var TRAILING_PCT_RE = /^(0|[1-9][0-9]*)(\.[0-9]{0,3}[1-9])?%$/;
var WIRE_DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]{0,7}[1-9])?$/;
function trailingPctWire(percent) {
  if (typeof percent !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(percent))
    return null;
  const [whole = "0", frac = ""] = percent.split(".");
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > 4)
    return null;
  return `${whole}${trimmed ? `.${trimmed}` : ""}%`;
}
function wireDecimal(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value))
    return null;
  const [whole = "0", frac = ""] = value.split(".");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed.length > 8 ? null : `${whole}${trimmed ? `.${trimmed}` : ""}`;
}
function trailingShapeProblem(action) {
  if (Object.keys(action).join() !== (ACTION_KEYS.trailingStop?.required ?? []).join())
    return "the trailingStop fields are not in Hyperliquid's order";
  if (action.reduceOnly !== true)
    return "a trailing stop must be reduce-only";
  if (!hyperliquidPerpAsset(action.asset))
    return "the trailing stop is not on a Hyperliquid perp market";
  if (typeof action.isBuy !== "boolean")
    return "the trailing stop has no side";
  if (typeof action.sz !== "string" || !WIRE_DECIMAL_RE.test(action.sz) || (decimal2(action.sz) ?? 0n) <= 0n)
    return "the trailing stop's size is not a plain positive decimal";
  const r = action.retracement;
  if (exactKeys(r, ["pct"])) {
    if (!TRAILING_PCT_RE.test(String(r.pct)))
      return "the trailing percent is not in Candle's form (at most 4 decimals, then %)";
  } else if (exactKeys(r, ["px"])) {
    const px = r.px;
    if (typeof px !== "string" || !WIRE_DECIMAL_RE.test(px) || (decimal2(px) ?? 0n) <= 0n)
      return "the trailing price distance is not a plain positive decimal";
  } else
    return "the trailing distance must be one pct or one px";
  const activation = action.activationPx;
  if (activation !== null && (typeof activation !== "string" || !WIRE_DECIMAL_RE.test(activation) || (decimal2(activation) ?? 0n) <= 0n))
    return "the activation price is not a plain positive decimal or null";
  return null;
}
function hyperliquidTrailingStopProblem(action, target) {
  if (action.type !== "trailingStop")
    return "the action is not a trailing stop";
  const keys = ACTION_KEYS.trailingStop;
  if (!exactKeys(action, keys.required, keys.optional))
    return "the trailingStop action carries unexpected or missing fields";
  const shape = trailingShapeProblem(action);
  if (shape)
    return shape;
  if (action.asset !== target.asset)
    return "the trailing stop is not on the position's market";
  if (action.isBuy !== target.isBuy)
    return "the trailing stop is not on the side that closes the position";
  const held = decimal2(target.held.replace(/^-/, ""));
  if (held === null || held <= 0n)
    return "no position to protect";
  if ((decimal2(action.sz) ?? 0n) > held)
    return "the trailing stop is larger than the position held";
  const mark = decimal2(target.markPx);
  if (mark === null || mark <= 0n)
    return "no mark price to check the trailing stop against";
  const activation = action.activationPx === null ? null : decimal2(action.activationPx);
  if (activation !== null && (target.isBuy ? activation >= mark : activation <= mark))
    return "the activation price must be above the mark for a stop that sells and below it for one that buys";
  const reference = activation ?? mark;
  const r = action.retracement;
  const lo = BigInt(HYPERLIQUID_TRAILING_MIN_BPS);
  const hi = BigInt(HYPERLIQUID_TRAILING_MAX_BPS);
  const [num, den] = r.pct !== undefined ? [(decimal2(r.pct.slice(0, -1)) ?? 0n) * 100n, 10n ** 18n] : [(decimal2(r.px) ?? 0n) * 10000n, reference];
  if (num < lo * den || num > hi * den)
    return `the trailing distance must be between ${Number(lo) / 100}% and ${Number(hi) / 100}% of the price it starts from`;
  return null;
}
function hyperliquidTrailingTarget(snapshot, coin) {
  const position = snapshotPosition(snapshot, coin);
  if (!position)
    throw new Error(`No ${coin} position on Hyperliquid to protect`);
  const index = position.asset - (snapshot.assetBase ?? 0);
  const mark = snapshot.marks[index];
  const szDecimals = snapshot.universe[index]?.szDecimals;
  if (!mark || szDecimals === undefined)
    throw new Error(`No Hyperliquid mark for ${position.coin}`);
  return {
    asset: position.asset,
    isBuy: position.szi.startsWith("-"),
    held: position.szi.replace(/^-/, ""),
    markPx: mark,
    szDecimals
  };
}
function hyperliquidPerpAsset(a) {
  return typeof a === "number" && Number.isSafeInteger(a) && a >= 0 && (a < 1e4 || a >= 110000 && a < 1e8);
}
function hyperliquidCoinDex(coin) {
  return parsePerpsCoin(coin)?.dex ?? null;
}
async function venueUniverse(read, dex, withCtxs) {
  let base = 0;
  if (dex !== "") {
    const found = parsePerpDexs(await read({ type: "perpDexs" })).find((d) => d.name === dex);
    if (!found)
      throw new Error(`Hyperliquid has no builder dex ${dex}`);
    base = perpsAssetId(found.index, 0);
  }
  const body = withCtxs ? { type: "metaAndAssetCtxs" } : { type: "meta" };
  const answer = await read(dex === "" ? body : { ...body, dex });
  const meta = withCtxs && Array.isArray(answer) ? answer[0] : answer;
  if (!meta || !Array.isArray(meta.universe))
    throw new Error("Hyperliquid returned an unreadable market list");
  const ctxs = withCtxs && Array.isArray(answer) && Array.isArray(answer[1]) ? answer[1] : null;
  return { dex, base, universe: meta.universe, ctxs };
}
function venueIndex(venue, coin) {
  const upper = coin.toUpperCase();
  return venue.universe.findIndex((m) => typeof m?.name === "string" && m.name.toUpperCase() === upper);
}
function withinBps(px, reference, isBuy, bps) {
  const bound = BigInt(bps);
  return isBuy ? px * 10000n <= reference * (10000n + bound) : px * 10000n >= reference * (10000n - bound);
}
function checkActionIntent(action, opts) {
  const intent = opts.intent;
  const perpAsset = hyperliquidPerpAsset;
  const orderList = action.type === "order" ? action.orders : action.type === "modify" ? [action.order] : [];
  if (!Array.isArray(orderList))
    return "invalid orders";
  for (const raw of orderList) {
    if (!raw || typeof raw !== "object")
      return "invalid order";
    const o = raw;
    if (!perpAsset(o.a))
      return "order asset is not a Hyperliquid perp market (spot and outcome markets are refused)";
    if (typeof o.b !== "boolean" || typeof o.r !== "boolean" || (decimal2(o.s) ?? 0n) <= 0n || (decimal2(o.p) ?? 0n) <= 0n)
      return "invalid order side, size, price or reduce-only flag";
    if (opts.keyReduceOnly === true && o.r !== true)
      return "this key is reduce-only and the build is not reducing";
  }
  if (action.type === "cancel") {
    if (!Array.isArray(action.cancels) || action.cancels.length !== 1 || !perpAsset(action.cancels[0]?.a))
      return "invalid cancel asset";
  }
  if ((action.type === "updateLeverage" || action.type === "updateIsolatedMargin") && !perpAsset(action.asset))
    return "invalid action asset";
  if (!intent)
    return null;
  const { method, params: p } = intent;
  const types = {
    setup: "approveBuilderFee",
    open: "order",
    close: "order",
    cancel: "cancel",
    modify: "modify",
    leverage: "updateLeverage",
    margin: "updateIsolatedMargin",
    tpsl: "order",
    scheduleCancel: "scheduleCancel",
    trailingStop: "trailingStop"
  };
  const setupSwitch = method === "setup" && action.type === "agentSetAbstraction";
  if (action.type !== types[method] && !setupSwitch)
    return "action type does not match the requested method";
  if (opts.keyReduceOnly === true && method === "open")
    return "this key is reduce-only and an open is not reducing";
  if (method === "cancel" && opts.cancelTarget) {
    const target = action.cancels[0];
    if (target?.a !== opts.cancelTarget.asset || target?.o !== opts.cancelTarget.oid)
      return "the cancel does not name the order Hyperliquid shows for this request";
  }
  if (method === "leverage") {
    const wanted = p.leverage ?? opts.leverageTarget?.leverage;
    const deferred = wanted === undefined && opts.awaitingVenue === true && Number.isSafeInteger(action.leverage);
    if (!deferred && (typeof wanted !== "number" || action.leverage !== wanted) || action.isCross !== (p.mode !== "isolated"))
      return "leverage or mode does not match the request";
    const target = opts.leverageTarget;
    if (target) {
      if (action.asset !== target.asset)
        return "leverage asset is not the requested coin's on Hyperliquid";
      const mode = action.isCross ? "cross" : "isolated";
      if (mode !== target.mode && !target.flat)
        return "a margin-mode change needs no position and no resting order in the coin; close and cancel first";
      if (opts.keyReduceOnly === true && (mode !== target.mode || action.leverage > target.leverage))
        return "this key is reduce-only: no leverage increase or margin-mode change";
    }
  }
  if (method === "margin") {
    const amount = decimal2(p.amount);
    if (amount === null || amount % 10n ** 12n !== 0n || !Number.isSafeInteger(action.ntli) || BigInt(action.ntli) !== amount / 10n ** 12n || action.isBuy !== true)
      return "isolated margin amount does not match the request";
    if (opts.marginTarget && action.asset !== opts.marginTarget.asset)
      return "margin asset is not the requested coin's on Hyperliquid";
    if (opts.keyReduceOnly === true && action.ntli <= 0)
      return "this key is reduce-only: margin may only be added";
  }
  if (method === "scheduleCancel") {
    if (p.clear === true) {
      if ("time" in action)
        return "a clear must omit the time";
    } else {
      const seconds = p.seconds;
      const time = action.time;
      if (!Number.isSafeInteger(seconds) || seconds < 5)
        return "a scheduled cancel needs at least 5 seconds";
      if (!Number.isSafeInteger(time))
        return "a scheduled cancel without a time";
      if (opts.clock) {
        const lead = time - opts.clock.now;
        if (lead < HYPERLIQUID_SCHEDULE_CANCEL_MIN_LEAD_MS)
          return "the scheduled time is less than 5 seconds ahead; build it again";
        if (Math.abs(time - (opts.clock.now + seconds * 1000)) > HYPERLIQUID_SCHEDULE_CANCEL_DRIFT_MS)
          return "the scheduled time is not the requested delay from now";
      }
    }
  }
  if (method === "trailingStop") {
    const r = action.retracement;
    if (p.trailPct == null === (p.trailPx == null))
      return "a trailing stop takes one distance: trailPct or trailPx";
    const wanted = p.trailPct != null ? { pct: trailingPctWire(p.trailPct) } : { px: wireDecimal(p.trailPx) };
    if (Object.values(wanted)[0] === null || !sameValue(r, wanted))
      return "the trailing distance does not match the request";
    const activation = p.activationPx == null ? null : wireDecimal(p.activationPx);
    if (p.activationPx != null && activation === null || action.activationPx !== activation)
      return "the activation price does not match the request";
    if (action.reduceOnly !== true)
      return "a trailing stop must be reduce-only";
    const target = opts.trailingTarget;
    if (target) {
      const problem = hyperliquidTrailingStopProblem(action, target);
      if (problem)
        return problem;
      const asked = p.size == null ? target.held : String(p.size);
      if (decimal2(asked) === null)
        return "the requested size is not a plain decimal";
      if (action.sz !== hyperliquidFloorSize(asked, target.szDecimals))
        return "the trailing stop's size does not match the request";
    } else if (p.size != null && (decimal2(action.sz) ?? 0n) > (decimal2(String(p.size)) ?? 0n))
      return "the trailing stop is larger than the request";
  }
  if (method === "tpsl") {
    const list = orderList;
    const leg = list[0];
    if (list.length !== 1 || !leg || action.grouping !== "positionTpsl")
      return "a take-profit / stop-loss attach is one positionTpsl order";
    const trigger = leg.t?.trigger;
    if (!trigger || leg.r !== true || trigger.isMarket !== true || trigger.tpsl !== p.leg || decimal2(trigger.triggerPx) !== decimal2(p.triggerPx))
      return "trigger leg, reduce-only flag or price does not match the request";
    if (typeof leg.c !== "string" || !HYPERLIQUID_CLOID_RE.test(leg.c))
      return "the trigger leg carries no client order id";
    const triggerPx = decimal2(trigger.triggerPx) ?? 0n;
    if (triggerPx <= 0n || !withinBps(decimal2(leg.p) ?? 0n, triggerPx, leg.b === true, HYPERLIQUID_TPSL_SLIPPAGE_BPS + HYPERLIQUID_MID_DRIFT_BPS))
      return "trigger order price is outside its slippage of the trigger price";
    const target = opts.tpslTarget;
    if (target) {
      if (leg.a !== target.asset || leg.b !== target.isBuy || decimal2(leg.s) !== decimal2(target.size))
        return "trigger side, asset or size does not match the position Hyperliquid shows";
      const mark = decimal2(target.markPx) ?? 0n;
      const above = triggerPx > mark;
      const ok = p.leg === "tp" === !target.isBuy ? above : triggerPx < mark;
      if (mark <= 0n || !ok)
        return "the trigger is already crossed or on the wrong side of the mark";
    }
  }
  if (method === "open" || method === "close" || method === "modify") {
    const list = orderList;
    const first = list[0];
    if (!first)
      return "missing requested order";
    if ((method === "open" || method === "close") && p.clientId != null) {
      const clientId = typeof p.clientId === "string" ? p.clientId.toLowerCase() : null;
      if (clientId === null || !HYPERLIQUID_CLOID_RE.test(clientId) || first.c !== clientId)
        return "the order does not carry the requested client order id";
      const ids = list.map((o) => o.c);
      if (ids.some((c) => typeof c !== "string" || !HYPERLIQUID_CLOID_RE.test(c)) || new Set(ids).size !== ids.length)
        return "the order legs do not carry distinct client order ids";
    }
    const typ = first.t;
    if (!typ?.limit)
      return "requested order is not a limit/IOC order";
    if (method === "open") {
      const buy = p.side === "long" || p.side === "buy";
      if (first.b !== buy || first.r !== false || decimal2(first.s) !== decimal2(p.size))
        return "order side, size or reduce-only flag does not match the request";
      const tif = (p.type ?? (p.price === undefined ? "market" : "limit")) === "market" ? "Ioc" : p.tif ?? "Gtc";
      if (typ.limit.tif !== tif)
        return "order time in force does not match the request";
      const triggers = [
        ["takeProfit", "tp"],
        ["stopLoss", "sl"]
      ].filter(([field]) => p[field] != null);
      if (list.length !== 1 + triggers.length || action.grouping !== (triggers.length ? "normalTpsl" : "na"))
        return "unexpected extra orders or grouping";
      for (let i = 0;i < triggers.length; i++) {
        const [field, kind] = triggers[i];
        const leg = list[i + 1];
        if (!leg)
          return "missing trigger order";
        const trigger = leg.t?.trigger;
        if (leg.a !== first.a || leg.b !== !buy || leg.r !== true || decimal2(leg.s) !== decimal2(p.size) || trigger?.tpsl !== kind || trigger.isMarket !== true || decimal2(trigger.triggerPx) !== decimal2(p[field]))
          return "trigger side, size, reduce-only flag or price does not match the request";
        const px = decimal2(leg.p) ?? 0n;
        const triggerPx = decimal2(trigger.triggerPx) ?? 0n;
        if (triggerPx <= 0n || !withinBps(px, triggerPx, leg.b === true, HYPERLIQUID_TPSL_SLIPPAGE_BPS + HYPERLIQUID_MID_DRIFT_BPS))
          return "trigger order price is outside its slippage of the trigger price";
      }
    } else {
      if (list.length !== 1)
        return "unexpected extra orders";
      if (method === "close" && p.pct != null && p.size != null)
        return "a close takes a size or a percentage, not both";
      if (method === "close" && (first.r !== true || typ.limit.tif !== "Ioc" || action.grouping !== "na" || p.size != null && (decimal2(first.s) ?? 0n) > (decimal2(p.size) ?? 0n)))
        return "close size or reduce-only flag does not match the request";
      if (method === "modify" && p.size != null && decimal2(first.s) !== decimal2(p.size))
        return "replacement size does not match the request";
    }
    if (p.price != null && decimal2(first.p) !== decimal2(p.price))
      return "order price does not match the request";
  }
  return null;
}
function hyperliquidClosePct(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,2})(\.[0-9]{1,4})?$/.test(value))
    return null;
  const [whole = "0", frac = ""] = value.split(".");
  const millionths = BigInt(whole) * 10000n + BigInt(frac.padEnd(4, "0"));
  return millionths > 0n && millionths <= 1000000n ? millionths : null;
}
function hyperliquidPctSize(held, pct, szDecimals) {
  const scaled2 = decimal2(held);
  if (scaled2 === null || scaled2 < 0n)
    throw new Error("Invalid held size");
  if (pct === 1000000n)
    return held;
  return hyperliquidFloorSize(formatScaled(scaled2 * pct / 1000000n), szDecimals);
}
function hyperliquidFloorSize(value, szDecimals) {
  const scaled2 = decimal2(value);
  if (scaled2 === null || scaled2 < 0n)
    throw new Error("Invalid size");
  const unit = 10n ** BigInt(18 - Math.max(0, Math.min(18, szDecimals)));
  return formatScaled(scaled2 / unit * unit);
}
function formatScaled(value) {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 10n ** 18n;
  const frac = (abs % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}
async function hyperliquidCloseOrder(fetcher, network, address2, params) {
  const read = async (body) => {
    const res = await fetcher(HYPERLIQUID_INFO_URLS[network], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok)
      throw new Error("Cannot read the close position from Hyperliquid");
    return JSON.parse(await res.text());
  };
  const dex = hyperliquidCoinDex(params.coin);
  if (dex === null)
    throw new Error("coin must be a market name such as BTC, or xyz:TSLA on a builder dex");
  const [venue, state] = await Promise.all([
    venueUniverse(read, dex, false),
    read(dex === "" ? { type: "clearinghouseState", user: address2 } : { type: "clearinghouseState", user: address2, dex })
  ]);
  return closeOrderFrom(venue, state, dex, params);
}
function closeOrderFrom(venue, state, dex, params) {
  const coin = String(params.coin).toUpperCase();
  const universe = venue.universe;
  const index = venueIndex(venue, coin);
  const rows = state?.assetPositions;
  if (!Array.isArray(rows))
    throw new Error("Hyperliquid returned an unreadable account state");
  const szi = rows.find((p) => typeof p?.position?.coin === "string" && p.position.coin.toUpperCase() === coin)?.position?.szi;
  const signed = decimal2(szi);
  if (index < 0 || index >= 1e4 || signed === null || signed === 0n)
    throw new Error(dex === "" ? "No main-universe position to close" : `No position to close on builder dex ${dex}`);
  const asset = venue.base + index;
  const held = signed < 0n ? -signed : signed;
  const heldSz = String(szi).replace(/^-/, "");
  if (params.pct != null) {
    if (params.size != null)
      throw new Error("A close takes a size or a percentage, not both");
    const pct = hyperliquidClosePct(params.pct);
    const szDecimals = universe[index]?.szDecimals;
    if (pct === null)
      throw new Error("pct must be above 0 and at most 100, with at most 4 decimals");
    if (!Number.isInteger(szDecimals))
      throw new Error("Hyperliquid did not report this market's size precision");
    const size2 = hyperliquidPctSize(heldSz, pct, szDecimals);
    if ((decimal2(size2) ?? 0n) <= 0n)
      throw new Error("This percentage of the position rounds to zero at the market's size step");
    return { asset, isBuy: signed < 0n, size: size2 };
  }
  const asked = params.size == null ? held : decimal2(params.size);
  if (asked === null || asked <= 0n)
    throw new Error("Invalid close size");
  const size = asked < held ? String(params.size) : heldSz;
  return { asset, isBuy: signed < 0n, size };
}
var HYPERLIQUID_DEFAULT_SLIPPAGE_BPS = 100;
var HYPERLIQUID_MID_DRIFT_BPS = 100;
var HYPERLIQUID_TPSL_SLIPPAGE_BPS = 500;
async function hyperliquidOrderMarket(fetcher, network, address2, method, params) {
  const read = async (body) => {
    const res = await fetcher(HYPERLIQUID_INFO_URLS[network], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok)
      throw new Error("Cannot read the market from Hyperliquid");
    return JSON.parse(await res.text());
  };
  let coin = String(params.coin ?? "").toUpperCase();
  let order;
  if (method === "modify") {
    const status = await read({ type: "orderStatus", user: address2, oid: params.cloid });
    const resting = status?.order?.order ?? null;
    if (!resting || typeof resting.coin !== "string" || decimal2(resting.limitPx) === null)
      throw new Error("No resting order with this cloid on Hyperliquid");
    if (resting.isTrigger === true)
      throw new Error("A take-profit or stop-loss leg cannot be modified; cancel it instead");
    coin = resting.coin.toUpperCase();
    const tif = typeof resting.tif === "string" && ["Gtc", "Alo", "Ioc"].includes(resting.tif) ? resting.tif : "Gtc";
    order = {
      isBuy: resting.side === "B",
      limitPx: String(resting.limitPx),
      ...decimal2(resting.sz) !== null ? { size: String(resting.sz) } : {},
      reduceOnly: resting.reduceOnly === true,
      tif,
      ...Number.isSafeInteger(resting.oid) ? { oid: resting.oid } : {}
    };
  }
  const dex = hyperliquidCoinDex(coin);
  if (dex === null)
    throw new Error("No perp market for this coin on Hyperliquid (spot and outcome markets are refused)");
  const venue = await venueUniverse(read, dex, true);
  const index = venueIndex(venue, coin);
  if (index < 0 || index >= 1e4)
    throw new Error(dex === "" ? "No main-universe market for this coin on Hyperliquid" : `No ${coin} market on builder dex ${dex}`);
  const context = venue.ctxs?.[index];
  const midPx = context?.midPx ?? context?.markPx;
  if ((decimal2(midPx) ?? 0n) <= 0n)
    throw new Error("No Hyperliquid price for this coin");
  return { asset: venue.base + index, midPx: String(midPx), ...order ? { order } : {} };
}
function checkOrderMarket(action, intent, market) {
  const list = action.type === "modify" ? [action.order] : action.orders;
  if (!Array.isArray(list) || list.length === 0)
    return "missing requested order";
  if (list.some((o) => !o || o.a !== market.asset))
    return "order asset is not the requested coin's on Hyperliquid";
  const first = list[0];
  const p = intent.params;
  if (intent.method === "open" && p.price == null) {
    const requested = p.slippageBps;
    const slippage = typeof requested === "number" && Number.isInteger(requested) && requested > 0 ? requested : HYPERLIQUID_DEFAULT_SLIPPAGE_BPS;
    const bound = BigInt(slippage + HYPERLIQUID_MID_DRIFT_BPS);
    const px = decimal2(first.p) ?? 0n;
    const mid = decimal2(market.midPx) ?? 0n;
    const within = first.b === true ? px * 10000n <= mid * (10000n + bound) : px * 10000n >= mid * (10000n - bound);
    if (mid <= 0n || !within)
      return "market order price is outside its slippage of Hyperliquid's mid";
  }
  if (intent.method === "modify") {
    if (!market.order)
      return "no resting order on Hyperliquid to check the modify against";
    if (first.b !== market.order.isBuy)
      return "modify changes the resting order's side";
    if (p.price == null && decimal2(first.p) !== decimal2(market.order.limitPx))
      return "modify changes the resting order's price";
    const requested = typeof p.cloid === "string" ? p.cloid.toLowerCase() : null;
    const byOid = market.order.oid !== undefined && action.oid === market.order.oid;
    const byCloid = requested !== null && typeof action.oid === "string" && action.oid.toLowerCase() === requested;
    if (!byOid && !byCloid)
      return "modify does not name the resting order Hyperliquid shows for this cloid";
    if (first.r !== market.order.reduceOnly)
      return "modify changes the resting order's reduce-only flag";
    if (first.t?.limit?.tif !== market.order.tif)
      return "modify changes the resting order's time in force";
    if (p.size == null && (market.order.size === undefined || decimal2(first.s) !== decimal2(market.order.size)))
      return "modify changes the resting order's size";
  }
  return null;
}
function verifyPerpsBuild(build, opts) {
  try {
    const network = opts.network ?? "mainnet";
    if (!EVM_ADDRESS_RE.test(opts.builder) || opts.builder.toLowerCase() === ZERO_ADDRESS)
      return { ok: false, reason: "no valid Candle builder address to check against" };
    if (build.network !== undefined && build.network !== network) {
      return { ok: false, reason: `the build is for ${build.network}, this client trades ${network}` };
    }
    if (opts.address && build.address && build.address.toLowerCase() !== opts.address.toLowerCase()) {
      return { ok: false, reason: "the build is for a different wallet" };
    }
    if (!Number.isSafeInteger(build.nonce) || build.nonce <= 0)
      return { ok: false, reason: "invalid nonce" };
    const typed = build.typedData;
    if (!typed || typeof typed !== "object")
      return { ok: false, reason: "no typed data" };
    const action = build.action;
    if (!action || typeof action !== "object")
      return { ok: false, reason: "no action" };
    const intentRefusal = checkActionIntent(action, opts);
    if (intentRefusal)
      return { ok: false, reason: intentRefusal };
    if (opts.closeOrder) {
      const order = action.orders[0];
      if (!order || order.a !== opts.closeOrder.asset || order.b !== opts.closeOrder.isBuy || decimal2(order.s) !== decimal2(opts.closeOrder.size) || order.r !== true)
        return { ok: false, reason: "close side, asset or size does not match the requested position" };
      if (opts.closeOrder.midPx !== undefined) {
        const mid = decimal2(opts.closeOrder.midPx) ?? 0n;
        const bound = HYPERLIQUID_DEFAULT_SLIPPAGE_BPS + HYPERLIQUID_MID_DRIFT_BPS;
        if (mid <= 0n || !withinBps(decimal2(order.p) ?? 0n, mid, opts.closeOrder.isBuy, bound))
          return { ok: false, reason: "close price is outside its slippage of Hyperliquid's price", limit: "price" };
      }
    }
    if (opts.market) {
      if (opts.intent?.method !== "open" && opts.intent?.method !== "modify")
        return { ok: false, reason: "a market check needs an open or modify intent" };
      const marketRefusal = checkOrderMarket(action, opts.intent, opts.market);
      if (marketRefusal)
        return { ok: false, reason: marketRefusal };
    }
    if (typed.primary_type === "Agent") {
      const type = action.type;
      if (typeof type !== "string" || !HYPERLIQUID_ALLOWED_ACTION_TYPES.includes(type)) {
        return { ok: false, reason: `action type ${String(type)} is not one Candle builds` };
      }
      const shapeRefusal = actionShapeProblem(action);
      if (shapeRefusal)
        return { ok: false, reason: shapeRefusal };
      if (type === "order") {
        const refusal = checkBuilderField(action, opts.builder);
        if (refusal)
          return { ok: false, reason: refusal };
      } else if ("builder" in action) {
        return { ok: false, reason: `a ${type} action carries no builder` };
      }
      if ("vaultAddress" in action)
        return { ok: false, reason: "the action names a vault" };
      const expected = hyperliquidL1TypedData(hyperliquidActionHash(action, build.nonce), network);
      if (!sameValue(typed, expected)) {
        return { ok: false, reason: "the typed data does not commit to this action and nonce" };
      }
      return { ok: true, kind: "l1" };
    }
    if (typed.primary_type === "HyperliquidTransaction:ApproveBuilderFee") {
      const expected = hyperliquidApproveBuilderFeeTypedData(opts.builder, build.nonce);
      if (!sameValue(typed, expected)) {
        return { ok: false, reason: "the builder approval is not Candle's builder at 0.1% on Mainnet" };
      }
      const expectedAction = {
        type: "approveBuilderFee",
        hyperliquidChain: "Mainnet",
        signatureChainId: HYPERLIQUID_SIGNATURE_CHAIN_ID,
        maxFeeRate: HYPERLIQUID_MAX_BUILDER_FEE_RATE,
        builder: opts.builder.toLowerCase(),
        nonce: build.nonce
      };
      if (!sameValue(action, expectedAction)) {
        return { ok: false, reason: "the approval action does not match its typed data" };
      }
      return { ok: true, kind: "approveBuilderFee" };
    }
    return { ok: false, reason: `primary type ${String(typed.primary_type)} is not one the relay signs` };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "unreadable build" };
  }
}
var HYPERLIQUID_SCHEDULE_CANCEL_MIN_LEAD_MS = 5000;
var HYPERLIQUID_SCHEDULE_CANCEL_DRIFT_MS = 60000;
var HYPERLIQUID_SNAPSHOT_MAX_AGE_MS = 30000;
async function hyperliquidInfoRead(fetcher, network, body) {
  return infoRead(fetcher, network, body);
}
async function infoRead(fetcher, network, body) {
  const res = await fetcher(HYPERLIQUID_INFO_URLS[network], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok)
    throw new Error(`Hyperliquid ${String(body.type)} answered ${res.status ?? "an error"}`);
  try {
    return JSON.parse(await res.text());
  } catch {
    throw new Error(`Hyperliquid returned an unreadable ${String(body.type)}`);
  }
}
var SPOT_INDEX_COIN_RE = /^@(0|[1-9][0-9]{0,5})$/;
function isSpotVenueCoin(coin) {
  return SPOT_INDEX_COIN_RE.test(coin) || coin === "PURR/USDC";
}
async function hyperliquidWalletSnapshot(fetcher, network, address2, now = Date.now, dex = "") {
  const user = address2.toLowerCase();
  const withDex = (body) => dex === "" ? body : { ...body, dex };
  let assetBase = 0;
  if (dex !== "") {
    const found = parsePerpDexs(await infoRead(fetcher, network, { type: "perpDexs" })).find((d) => d.name === dex);
    if (!found)
      throw new Error(`Hyperliquid has no builder dex ${dex}`);
    assetBase = perpsAssetId(found.index, 0);
  }
  const [metaAndCtxs, state, open] = await Promise.all([
    infoRead(fetcher, network, withDex({ type: "metaAndAssetCtxs" })),
    infoRead(fetcher, network, withDex({ type: "clearinghouseState", user })),
    infoRead(fetcher, network, withDex({ type: "frontendOpenOrders", user }))
  ]);
  return hyperliquidSnapshotFrom({ metaAndCtxs, state, open }, { dex, assetBase, readAt: now() });
}
function hyperliquidSnapshotFrom(answers, at2) {
  const { metaAndCtxs, state, open } = answers;
  const { dex, assetBase, readAt } = at2;
  if (!Array.isArray(metaAndCtxs) || metaAndCtxs.length < 2 || !Array.isArray(metaAndCtxs[1]))
    throw new Error("Hyperliquid returned an unreadable market list");
  const rawUniverse = metaAndCtxs[0]?.universe;
  if (!Array.isArray(rawUniverse))
    throw new Error("Hyperliquid returned an unreadable market list");
  const universe = rawUniverse.map((m) => {
    const row = m;
    if (typeof row.name !== "string" || !Number.isInteger(row.szDecimals) || !Number.isInteger(row.maxLeverage))
      throw new Error("Hyperliquid returned an unreadable market");
    return {
      name: row.name,
      szDecimals: row.szDecimals,
      maxLeverage: row.maxLeverage,
      onlyIsolated: row.onlyIsolated === true
    };
  });
  const ctxs = metaAndCtxs[1];
  const marks = universe.map((_, i) => {
    const mark = ctxs[i]?.markPx;
    return typeof mark === "string" && (decimal2(mark) ?? 0n) > 0n ? mark : null;
  });
  const indexOf = (coin) => universe.findIndex((m) => m.name === coin);
  const assetOf = (coin) => {
    const index = indexOf(coin);
    return index < 0 || index >= 1e4 ? -1 : assetBase + index;
  };
  const unsupported = [];
  const positionsRaw = state?.assetPositions;
  if (!Array.isArray(positionsRaw))
    throw new Error("Hyperliquid returned an unreadable account state");
  const positions = [];
  for (const entry of positionsRaw) {
    const p = entry?.position;
    const coin = p?.coin;
    const lev = p?.leverage;
    const szi = p?.szi;
    if (typeof coin !== "string" || typeof szi !== "string" || decimal2(szi) === null) {
      unsupported.push(`an unreadable position (${JSON.stringify(coin ?? null)})`);
      continue;
    }
    const asset = assetOf(coin);
    if (asset < 0 || lev?.type !== "cross" && lev?.type !== "isolated" || !Number.isInteger(lev.value)) {
      unsupported.push(`position ${coin}`);
      continue;
    }
    if (decimal2(szi) === 0n)
      continue;
    positions.push({ coin, asset, szi, leverage: { type: lev.type, value: lev.value } });
  }
  if (!Array.isArray(open))
    throw new Error("Hyperliquid returned an unreadable order list");
  const orders = [];
  const spotOrders = [];
  for (const raw of open) {
    const o = raw;
    const coin = o?.coin;
    if (typeof coin !== "string") {
      unsupported.push("an unreadable order");
      continue;
    }
    const asset = assetOf(coin);
    const oid = o.oid;
    const spot = asset < 0 && dex === "" && isSpotVenueCoin(coin);
    if (asset < 0 && !spot || !Number.isSafeInteger(oid) || o.side !== "A" && o.side !== "B" || decimal2(o.sz) === null || decimal2(o.limitPx) === null) {
      unsupported.push(`order ${coin}${Number.isSafeInteger(oid) ? ` ${oid}` : ""}`);
      continue;
    }
    const orderType = typeof o.orderType === "string" ? o.orderType : "";
    const isTrigger = o.isTrigger === true;
    const tpsl = isTrigger ? orderType.startsWith("Take Profit") ? "tp" : orderType.startsWith("Stop") ? "sl" : null : null;
    const trailing = isTrigger && orderType.startsWith("Trailing Stop");
    if (isTrigger && tpsl === null && !trailing) {
      unsupported.push(`order ${coin} ${oid} (${orderType || "unknown trigger"})`);
      continue;
    }
    const cloid = typeof o.cloid === "string" ? o.cloid.toLowerCase() : null;
    if (spot) {
      spotOrders.push({ coin, oid, cloid });
      continue;
    }
    orders.push({
      coin,
      asset,
      oid,
      cloid,
      isBuy: o.side === "B",
      sz: o.sz,
      limitPx: o.limitPx,
      reduceOnly: o.reduceOnly === true,
      isTrigger,
      triggerPx: typeof o.triggerPx === "string" ? o.triggerPx : null,
      tpsl,
      trailing
    });
  }
  orders.sort((a, b) => a.asset - b.asset || a.oid - b.oid);
  spotOrders.sort((a, b) => a.oid - b.oid);
  positions.sort((a, b) => a.asset - b.asset);
  const collateralToken = metaAndCtxs[0]?.collateralToken;
  return {
    readAt,
    ...dex === "" ? {} : { dex, assetBase },
    ...Number.isSafeInteger(collateralToken) ? { collateralToken } : {},
    universe,
    marks,
    positions,
    orders,
    spotOrders,
    unsupported
  };
}
function snapshotPosition(snapshot, coin) {
  const upper = coin.toUpperCase();
  return snapshot.positions.find((p) => p.coin.toUpperCase() === upper) ?? null;
}
function hyperliquidTpslTarget(snapshot, coin) {
  const position = snapshotPosition(snapshot, coin);
  if (!position)
    throw new Error(`No ${coin} position on Hyperliquid to protect`);
  const index = position.asset - (snapshot.assetBase ?? 0);
  const mark = snapshot.marks[index];
  const szDecimals = snapshot.universe[index]?.szDecimals;
  if (!mark || szDecimals === undefined)
    throw new Error(`No Hyperliquid mark for ${position.coin}`);
  const held = position.szi.replace(/^-/, "");
  const size = hyperliquidFloorSize(held, szDecimals);
  return { asset: position.asset, isBuy: position.szi.startsWith("-"), size, markPx: mark };
}
async function venueEvidence(fetcher, network, address2, intent, now, venues) {
  const p = intent.params;
  const coinDex = p.coin === undefined ? "" : hyperliquidCoinDex(p.coin);
  if (coinDex === null)
    throw new Error("coin must be a market name such as BTC, or xyz:TSLA on a builder dex");
  switch (intent.method) {
    case "open":
    case "modify":
      return { market: await hyperliquidOrderMarket(fetcher, network, address2, intent.method, p) };
    case "close":
      if (venues)
        return flattenCloseEvidence(fetcher, network, address2, p, coinDex, freshVenue(venues, coinDex, now));
      return { closeOrder: await hyperliquidCloseOrder(fetcher, network, address2, p) };
    case "cancel": {
      if (p.oid !== undefined && venues) {
        const answer = await infoRead(fetcher, network, {
          type: "orderStatus",
          user: address2.toLowerCase(),
          oid: p.oid
        });
        const resting2 = answer?.order?.order;
        if (answer?.status !== "order" || typeof resting2?.coin !== "string" || resting2.oid !== p.oid)
          throw new Error("Hyperliquid shows no such open order on this wallet");
        if (p.coin !== undefined && resting2.coin.toUpperCase() !== String(p.coin).toUpperCase())
          throw new Error("Hyperliquid shows that order in another coin");
        const restingDex2 = hyperliquidCoinDex(resting2.coin);
        if (restingDex2 === null)
          throw new Error("The order is not on a Hyperliquid perp exchange");
        const status2 = answer.order?.status;
        if (typeof status2 === "string" && ORDER_FINISHED_RE.test(status2))
          throw new HyperliquidOrderGone(`Hyperliquid shows the order ${status2}`);
        if (status2 !== "open") {
          const open = await infoRead(fetcher, network, {
            type: "frontendOpenOrders",
            user: address2.toLowerCase(),
            ...restingDex2 === "" ? {} : { dex: restingDex2 }
          });
          if (!Array.isArray(open))
            throw new Error("Hyperliquid's open orders could not be read");
          const listed = open.find((o) => o?.oid === p.oid);
          if (!listed)
            throw new HyperliquidOrderGone(`Hyperliquid shows the order ${String(status2)} and no longer open`);
          if (listed.coin !== resting2.coin)
            throw new Error("Hyperliquid lists that order in another coin");
        }
        const venue2 = freshVenue(venues, restingDex2, now);
        const index2 = venue2.universe.findIndex((m) => m.name === resting2.coin);
        if (index2 < 0 || index2 >= 1e4)
          throw new Error("The order is not on a Hyperliquid perp exchange");
        return { cancelTarget: { asset: venue2.base + index2, oid: p.oid } };
      }
      if (p.oid !== undefined) {
        const snapshot = await hyperliquidWalletSnapshot(fetcher, network, address2, now, coinDex);
        const order = snapshot.orders.find((o) => o.oid === p.oid && (p.coin === undefined || o.coin.toUpperCase() === String(p.coin).toUpperCase()));
        if (!order)
          throw new Error("Hyperliquid shows no such open order on this wallet");
        return { cancelTarget: { asset: order.asset, oid: order.oid } };
      }
      const status = await infoRead(fetcher, network, {
        type: "orderStatus",
        user: address2.toLowerCase(),
        oid: p.cloid
      });
      const resting = status?.order?.order;
      if (!resting || typeof resting.coin !== "string" || !Number.isSafeInteger(resting.oid))
        throw new Error("Hyperliquid shows no order with this cloid on this wallet");
      const restingDex = hyperliquidCoinDex(resting.coin);
      if (restingDex === null)
        throw new Error("The order is not on a Hyperliquid perp exchange");
      const venue = await venueUniverse((body) => infoRead(fetcher, network, body), restingDex, false);
      const index = venue.universe.findIndex((m) => m.name === resting.coin);
      if (index < 0 || index >= 1e4)
        throw new Error("The order is not on a Hyperliquid perp exchange");
      return { cancelTarget: { asset: venue.base + index, oid: resting.oid } };
    }
    case "leverage": {
      const snapshot = await hyperliquidWalletSnapshot(fetcher, network, address2, now, coinDex);
      const coin = String(p.coin ?? "").toUpperCase();
      const index = snapshot.universe.findIndex((m) => m.name.toUpperCase() === coin);
      if (index < 0 || index >= 1e4)
        throw new Error("No perp market for this coin on Hyperliquid");
      const asset = (snapshot.assetBase ?? 0) + index;
      const name = snapshot.universe[index]?.name;
      const data = await infoRead(fetcher, network, {
        type: "activeAssetData",
        user: address2.toLowerCase(),
        coin: name
      });
      const lev = data?.leverage;
      if (lev?.type !== "cross" && lev?.type !== "isolated" || !Number.isInteger(lev.value))
        throw new Error("Hyperliquid did not report this market's leverage");
      const flat = !snapshot.positions.some((x) => x.asset === asset) && !snapshot.orders.some((o) => o.asset === asset);
      return { leverageTarget: { asset, leverage: lev.value, mode: lev.type, flat } };
    }
    case "margin": {
      const snapshot = await hyperliquidWalletSnapshot(fetcher, network, address2, now, coinDex);
      const position = snapshotPosition(snapshot, String(p.coin ?? ""));
      if (!position || position.leverage.type !== "isolated")
        throw new Error("Hyperliquid shows no isolated position in this coin");
      return { marginTarget: { asset: position.asset } };
    }
    case "tpsl": {
      const snapshot = await hyperliquidWalletSnapshot(fetcher, network, address2, now, coinDex);
      return { tpslTarget: hyperliquidTpslTarget(snapshot, String(p.coin ?? "")) };
    }
    case "trailingStop": {
      const snapshot = await hyperliquidWalletSnapshot(fetcher, network, address2, now, coinDex);
      return { trailingTarget: hyperliquidTrailingTarget(snapshot, String(p.coin ?? "")) };
    }
    case "scheduleCancel":
      return { clock: { now: now() } };
    default:
      return {};
  }
}
async function verifyPerpsBuildAgainstVenue(build, opts) {
  const { fetcher, now = Date.now, venues, ...verify } = opts;
  const first = verifyPerpsBuild(build, { ...verify, awaitingVenue: true });
  if (!first.ok)
    return first;
  let evidence;
  try {
    evidence = await venueEvidence(fetcher, verify.network ?? "mainnet", opts.address, opts.intent, now, venues);
  } catch (err) {
    if (err instanceof HyperliquidOrderGone)
      return { ok: false, reason: err.message, limit: "orderGone" };
    return {
      ok: false,
      reason: `could not check it against Hyperliquid: ${err instanceof Error ? err.message : "read failed"}`
    };
  }
  const { note, ...found } = evidence;
  const check = verifyPerpsBuild(build, { ...verify, ...found });
  return check.ok && note ? { ...check, note } : check;
}
function freshVenue(venues, dex, now) {
  const venue = venues.get(dex);
  if (!venue || now() - venue.readAt > HYPERLIQUID_SNAPSHOT_MAX_AGE_MS)
    throw new Error(`no fresh market list for ${dex === "" ? "the main exchange" : `builder dex ${dex}`}`);
  return venue;
}
async function flattenCloseEvidence(fetcher, network, address2, p, dex, venue) {
  const user = address2.toLowerCase();
  const withDex = (body) => dex === "" ? body : { ...body, dex };
  const [state, mids] = await Promise.all([
    infoRead(fetcher, network, withDex({ type: "clearinghouseState", user })),
    infoRead(fetcher, network, withDex({ type: "allMids" }))
  ]);
  const close = closeOrderFrom(venue, state, dex, p);
  const index = close.asset - venue.base;
  const name = venue.universe[index]?.name;
  const mid = mids?.[name];
  if (typeof mid === "string" && (decimal2(mid) ?? 0n) > 0n)
    return { closeOrder: { ...close, midPx: mid } };
  const answer = await infoRead(fetcher, network, withDex({ type: "metaAndAssetCtxs" }));
  const listed = Array.isArray(answer) ? answer[0]?.universe : null;
  const ctx = Array.isArray(answer) && Array.isArray(answer[1]) ? answer[1][index] : null;
  const mark = ctx?.markPx;
  if (!Array.isArray(listed) || listed[index]?.name !== name || typeof mark !== "string" || (decimal2(mark) ?? 0n) <= 0n)
    throw new Error(`Hyperliquid shows no mid and no mark price for ${name}`);
  return {
    closeOrder: { ...close, midPx: mark },
    note: `Checked against Hyperliquid's mark price for ${name}: the market had no mid.`
  };
}
var HYPERLIQUID_SPOT_ASSET_OFFSET = 1e4;
function hyperliquidSpotAsset(a) {
  return typeof a === "number" && Number.isSafeInteger(a) && a >= 1e4 && a < 1e5;
}
function hyperliquidSpotPair(answer, market) {
  if (!Array.isArray(answer) || !answer[0] || typeof answer[0] !== "object" || !Array.isArray(answer[1]))
    return null;
  const meta = answer[0];
  if (!Array.isArray(meta.universe) || !Array.isArray(meta.tokens))
    return null;
  const tokens = new Map;
  for (const t of meta.tokens)
    if (typeof t?.name === "string" && Number.isSafeInteger(t.index))
      tokens.set(t.index, t.name);
  const pairs = [];
  for (const p of meta.universe) {
    if (typeof p?.name !== "string" || !Number.isSafeInteger(p.index) || !Array.isArray(p.tokens))
      continue;
    const [b, q] = p.tokens;
    const base = tokens.get(b);
    const quote = tokens.get(q);
    if (base === undefined || quote === undefined)
      continue;
    const ctx = answer[1].find((c) => c?.coin === p.name);
    pairs.push({
      name: p.name,
      index: p.index,
      base,
      quote,
      quoteToken: q,
      midPx: typeof ctx?.midPx === "string" ? ctx.midPx : null
    });
  }
  if (SPOT_INDEX_COIN_RE.test(market))
    return pairs.find((p) => p.index === Number(market.slice(1))) ?? null;
  const venue = pairs.find((p) => p.name === market);
  if (venue)
    return venue;
  const exact = pairs.filter((p) => `${p.base}/${p.quote}` === market);
  if (exact.length === 1)
    return exact[0] ?? null;
  if (exact.length > 1)
    return null;
  const folded = pairs.filter((p) => `${p.base}/${p.quote}`.toLowerCase() === market.toLowerCase());
  return folded.length === 1 ? folded[0] ?? null : null;
}
async function verifySpotBuildAgainstVenue(build, opts) {
  try {
    const network = opts.network ?? "mainnet";
    const p = opts.intent.params;
    if (!EVM_ADDRESS_RE.test(opts.builder) || opts.builder.toLowerCase() === ZERO_ADDRESS)
      return { ok: false, reason: "no valid Candle builder address to check against" };
    if (build.network !== undefined && build.network !== network)
      return { ok: false, reason: `the build is for ${build.network}, this client trades ${network}` };
    if (build.address && build.address.toLowerCase() !== opts.address.toLowerCase())
      return { ok: false, reason: "the build is for a different wallet" };
    if (!Number.isSafeInteger(build.nonce) || build.nonce <= 0)
      return { ok: false, reason: "invalid nonce" };
    const action = build.action;
    const typed = build.typedData;
    if (!action || typeof action !== "object")
      return { ok: false, reason: "no action" };
    if (!typed || typeof typed !== "object" || typed.primary_type !== "Agent")
      return { ok: false, reason: "a spot build must be an L1 Agent signature" };
    if ("vaultAddress" in action)
      return { ok: false, reason: "the action names a vault" };
    const shape = actionShapeProblem(action);
    if (shape)
      return { ok: false, reason: shape };
    if (opts.intent.method === "spotOrder") {
      if (action.type !== "order")
        return { ok: false, reason: "action type does not match the requested method" };
      const orders = action.orders;
      if (!Array.isArray(orders) || orders.length !== 1 || action.grouping !== "na")
        return { ok: false, reason: "a spot order is exactly one order with no grouping" };
      const o = orders[0];
      if (!o || typeof o !== "object" || !hyperliquidSpotAsset(o.a))
        return { ok: false, reason: "order asset is not a Hyperliquid spot market" };
      const isBuy = p.side === "buy";
      if (p.side !== "buy" && p.side !== "sell")
        return { ok: false, reason: "side must be buy or sell" };
      if (opts.keyReduceOnly === true && isBuy)
        return { ok: false, reason: "this key is reduce-only and a buy is not reducing" };
      if (o.b !== isBuy || o.r !== false || decimal2(o.s) === null || decimal2(o.s) !== decimal2(p.size))
        return { ok: false, reason: "order side, size or reduce-only flag does not match the request" };
      const tif = o.t?.limit?.tif;
      const marketOrder = (p.type ?? (p.price === undefined ? "market" : "limit")) === "market";
      if (tif !== (marketOrder ? "Ioc" : p.tif ?? "Gtc"))
        return { ok: false, reason: "order time in force does not match the request" };
      if (p.price != null && decimal2(o.p) !== decimal2(p.price))
        return { ok: false, reason: "order price does not match the request" };
      if ((decimal2(o.p) ?? 0n) <= 0n)
        return { ok: false, reason: "invalid order price" };
      if (p.clientId != null) {
        const clientId = typeof p.clientId === "string" ? p.clientId.toLowerCase() : null;
        if (clientId === null || !HYPERLIQUID_CLOID_RE.test(clientId) || o.c !== clientId)
          return { ok: false, reason: "the order does not carry the requested client order id" };
      }
      if (o.c !== undefined && (typeof o.c !== "string" || !HYPERLIQUID_CLOID_RE.test(o.c)))
        return { ok: false, reason: "invalid client order id" };
      if (isBuy && "builder" in action && action.builder !== undefined)
        return { ok: false, reason: "a spot buy carries no builder fee on Hyperliquid, so no builder field" };
      const builderRefusal = checkBuilderField(action, opts.builder);
      if (builderRefusal)
        return { ok: false, reason: builderRefusal };
      if (typeof p.market !== "string")
        return { ok: false, reason: "no market in the request" };
      const pair = hyperliquidSpotPair(await infoRead(opts.fetcher, network, { type: "spotMetaAndAssetCtxs" }), p.market);
      if (!pair)
        return { ok: false, reason: "Hyperliquid lists no such spot pair" };
      if (pair.quoteToken !== 0)
        return { ok: false, reason: "the pair is not quoted in USDC" };
      if (o.a !== HYPERLIQUID_SPOT_ASSET_OFFSET + pair.index)
        return { ok: false, reason: "order asset is not the requested pair's on Hyperliquid" };
      if (marketOrder) {
        const mid = decimal2(pair.midPx);
        const slippage = typeof p.slippageBps === "number" ? p.slippageBps : 100;
        if (mid === null || mid <= 0n)
          return { ok: false, reason: "Hyperliquid shows no mid price for the pair" };
        if (!withinBps(decimal2(o.p) ?? 0n, mid, isBuy, slippage + HYPERLIQUID_MID_DRIFT_BPS))
          return { ok: false, reason: "order price is outside its slippage of Hyperliquid's mid" };
      }
    } else {
      if (action.type !== "cancel")
        return { ok: false, reason: "action type does not match the requested method" };
      const cancels = action.cancels;
      if (!Array.isArray(cancels) || cancels.length !== 1 || !hyperliquidSpotAsset(cancels[0]?.a))
        return { ok: false, reason: "invalid spot cancel asset" };
      if ("builder" in action)
        return { ok: false, reason: "a cancel action carries no builder" };
      const status = await infoRead(opts.fetcher, network, {
        type: "orderStatus",
        user: opts.address.toLowerCase(),
        oid: p.cloid
      });
      const resting = status?.order?.order;
      if (!resting || typeof resting.coin !== "string" || !Number.isSafeInteger(resting.oid))
        return { ok: false, reason: "Hyperliquid shows no order with this cloid on this wallet" };
      const pair = hyperliquidSpotPair(await infoRead(opts.fetcher, network, { type: "spotMetaAndAssetCtxs" }), resting.coin);
      if (!pair || pair.name !== resting.coin)
        return { ok: false, reason: "the order is not on a Hyperliquid spot pair" };
      if (cancels[0]?.a !== HYPERLIQUID_SPOT_ASSET_OFFSET + pair.index || cancels[0]?.o !== resting.oid)
        return { ok: false, reason: "the cancel does not name the order Hyperliquid shows for this request" };
    }
    const expected = hyperliquidL1TypedData(hyperliquidActionHash(action, build.nonce), network);
    if (!sameValue(typed, expected))
      return { ok: false, reason: "the typed data does not commit to this action and nonce" };
    return { ok: true, kind: "l1" };
  } catch (err) {
    return {
      ok: false,
      reason: `could not check it against Hyperliquid: ${err instanceof Error ? err.message : "read failed"}`
    };
  }
}
function hyperliquidExchangeOutcome(exchange) {
  if (!exchange || typeof exchange !== "object")
    return { status: "unknown", error: "Hyperliquid returned no answer" };
  const answer = exchange;
  if (answer.status === "err")
    return {
      status: "rejected",
      error: typeof answer.response === "string" ? answer.response : JSON.stringify(answer.response ?? null),
      legs: []
    };
  if (answer.status !== "ok")
    return { status: "unknown", error: "Hyperliquid's answer has no status" };
  const response = answer.response;
  const statuses = response?.data?.statuses;
  if (statuses === undefined) {
    return response?.type === "default" || response?.type === "scheduleCancel" || response?.type === "cancel" ? { status: "confirmed", legs: [] } : { status: "unknown", error: "Hyperliquid's answer is not one this client knows" };
  }
  if (!Array.isArray(statuses))
    return { status: "unknown", error: "Hyperliquid's answer has unreadable statuses" };
  const errors = statuses.filter((s) => s && typeof s === "object" && ("error" in s)).map((s) => String(s.error));
  if (errors.length > 0)
    return { status: "rejected", error: errors.join("; "), legs: statuses };
  return { status: "confirmed", legs: statuses };
}
function hyperliquidLandedWithRefusedLegs(action, outcome) {
  if (outcome.status !== "rejected")
    return null;
  const orders = action?.orders;
  if (action.type !== "order" || !Array.isArray(orders) || orders.length < 2)
    return null;
  if (outcome.legs.length !== orders.length)
    return null;
  const first = outcome.legs[0];
  if (!first || typeof first !== "object")
    return null;
  const landed = "filled" in first ? "filled" : ("resting" in first) ? "resting" : null;
  if (landed === null)
    return null;
  const refused = [];
  for (let i = 1;i < orders.length; i++) {
    const status = outcome.legs[i];
    if (!status || typeof status !== "object" || !("error" in status))
      continue;
    const order = orders[i];
    const tpsl = order?.t?.trigger?.tpsl;
    if (tpsl !== "tp" && tpsl !== "sl")
      return null;
    refused.push({
      leg: tpsl === "tp" ? "take-profit" : "stop-loss",
      cloid: typeof order?.c === "string" ? order.c : null,
      error: String(status.error)
    });
  }
  return refused.length > 0 ? { landed, refused } : null;
}
function hyperliquidSplitSignature(signature) {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature))
    throw new Error("Not a 65-byte signature");
  let v = Number.parseInt(signature.slice(130, 132), 16);
  if (v < 27)
    v += 27;
  return { r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}`, v };
}
function hyperliquidExchangeBody(action, nonce, signature) {
  return { action, nonce, signature: hyperliquidSplitSignature(signature), vaultAddress: null, expiresAfter: null };
}
function hyperliquidRelayBody(typedData) {
  return { method: "eth_signTypedData_v4", params: { typed_data: typedData } };
}
function hyperliquidSignatureHex(value) {
  if (typeof value === "string") {
    hyperliquidSplitSignature(value);
    return value;
  }
  const sig = value;
  if (!sig || typeof sig.r !== "string" || typeof sig.s !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(sig.r) || !/^0x[0-9a-fA-F]{64}$/.test(sig.s) || ![0, 1, 27, 28].includes(Number(sig.v)))
    throw new Error("Invalid embedded Hyperliquid signature");
  return `${sig.r}${sig.s.slice(2)}${Number(sig.v).toString(16).padStart(2, "0")}`;
}

class PerpsBuildRefused extends Error {
  reason;
  embedded;
  clientId;
  cloid;
  perpOrderId;
  code = "PERPS_BUILD_REFUSED";
  constructor(reason, embedded, clientId, cloid, perpOrderId) {
    super(embedded ? `perps: refused to send this build: ${reason}. Nothing was sent.` : `perps: refused to sign this build: ${reason}. Nothing was signed.`);
    this.reason = reason;
    this.embedded = embedded;
    this.clientId = clientId;
    this.cloid = cloid;
    this.perpOrderId = perpOrderId;
    this.name = "PerpsBuildRefused";
  }
}

class PerpsMaybeLanded extends Error {
  clientId;
  cloid;
  exchangeBody;
  code = "PERPS_MAYBE_LANDED";
  constructor(clientId, cloid, exchangeBody) {
    super("Hyperliquid submission may have landed. Check perps orders and reconcile; reuse the same client id or signed body.");
    this.clientId = clientId;
    this.cloid = cloid;
    this.exchangeBody = exchangeBody;
    this.name = "PerpsMaybeLanded";
  }
}

// src/hyperliquid-manage.ts
var PERPS_FLATTEN_MAX_STEPS = 100;

class PerpsWorkflowError extends Error {
  code;
  details;
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
function errorCode(err) {
  const code = err?.code;
  return typeof code === "string" ? code : "REQUEST_FAILED";
}
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
async function runStep(io, step, warnings, path, body, intent, venues) {
  const embedded = io.walletId === "embedded";
  const unsent = embedded ? "Nothing was sent." : "Nothing was signed.";
  let build;
  try {
    build = await io.build(path, { walletId: io.walletId, ...body });
  } catch (err) {
    step.status = "rejected";
    step.detail = `${errorCode(err)}: ${errorText(err)}`;
    return "failed";
  }
  if (body.hide === true && build.hide !== true) {
    step.status = "rejected";
    step.detail = `HIDE_NOT_CONFIRMED: the API did not echo hide: true. ${unsent}`;
    return "failed";
  }
  if (build.preview && typeof build.preview === "object" && !Array.isArray(build.preview)) {
    step.preview = build.preview;
    const warning = step.preview.terms?.feeWarning;
    if (typeof warning === "string" && warning && !warnings.includes(warning))
      warnings.push(warning);
  }
  if (build.replayed === true) {
    step.status = "skipped";
    step.detail = "This client id already names an operation; nothing was signed";
    return "failed";
  }
  step.perpOrderId = typeof build.perpOrderId === "string" ? build.perpOrderId : null;
  step.nonce = typeof build.nonce === "number" ? build.nonce : null;
  if (typeof build.cloid === "string")
    step.cloid = build.cloid;
  const check = await verifyPerpsBuildAgainstVenue(build, {
    builder: io.builder,
    network: io.network,
    address: io.address,
    intent,
    fetcher: io.fetcher,
    now: io.now,
    keyReduceOnly: io.keyReduceOnly,
    ...venues ? { venues } : {}
  });
  if (!check.ok) {
    if (check.limit === "orderGone") {
      step.status = "skipped";
      step.detail = `${check.reason}; nothing to cancel. ${unsent}`;
      return "gone";
    }
    step.status = "rejected";
    step.detail = `${embedded ? "Refused to send this build" : "Refused to sign this build"}: ${check.reason}. ${unsent}`;
    return check.limit === "price" ? "price" : "failed";
  }
  if (check.note)
    step.note = check.note;
  step.status = "built";
  if (io.mode === "no-submit")
    return "failed";
  if (io.reviewBuild) {
    if (!await io.reviewBuild(step, step.preview ?? {})) {
      step.status = "skipped";
      step.detail = `Declined at the market terms review. ${unsent}`;
      return "failed";
    }
  }
  let signature;
  try {
    signature = await io.sign(build.typedData);
  } catch (err) {
    step.status = "rejected";
    step.detail = `The relay did not sign (${errorCode(err)}: ${errorText(err)}). Nothing was submitted.`;
    return "failed";
  }
  step.signature = signature;
  const exchangeBody = hyperliquidExchangeBody(build.action, build.nonce, signature);
  if (io.mode === "sign-only") {
    step.exchangeBody = exchangeBody;
    return "failed";
  }
  let exchange;
  try {
    const res = await io.fetcher(HYPERLIQUID_EXCHANGE_URLS[io.network], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(exchangeBody)
    });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`HTTP ${res.status ?? "error"}${res.status === 429 ? " (rate limited)" : ""}`);
    exchange = JSON.parse(text);
  } catch (err) {
    step.status = "unknown";
    step.detail = `Signed, but the submit to Hyperliquid did not answer (${errorText(err)}). Reconcile before acting again.`;
    step.exchangeBody = exchangeBody;
    return "failed";
  }
  step.exchange = exchange;
  const outcome = hyperliquidExchangeOutcome(exchange);
  if (outcome.status === "confirmed") {
    step.status = "confirmed";
    return "confirmed";
  }
  if (venues && intent.method === "cancel" && hyperliquidCancelTargetGone(outcome)) {
    step.status = "skipped";
    step.detail = `Hyperliquid answered that the order was already filled or canceled: ${outcome.error}`;
    return "gone";
  }
  step.status = outcome.status;
  step.detail = outcome.error;
  if (outcome.status === "unknown")
    step.exchangeBody = exchangeBody;
  return "failed";
}
function blankStep(n, kind, coin, extra = {}) {
  return {
    step: n,
    kind,
    coin,
    target: null,
    perpOrderId: null,
    nonce: null,
    cloid: null,
    status: "planned",
    ...extra
  };
}
var DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
var CLOID_RE = /^0x[0-9a-f]{32}$/;
function perpsTpslParamsProblem(p) {
  if (hyperliquidCoinDex(p.coin) === null)
    return "coin must be a market name such as BTC, or xyz:TSLA on a builder dex";
  for (const [field, value] of [
    ["takeProfit", p.takeProfit],
    ["stopLoss", p.stopLoss]
  ])
    if (value !== undefined && (typeof value !== "string" || !DECIMAL_RE.test(value) || /^0+(\.0+)?$/.test(value)))
      return `${field} must be a positive decimal`;
  if (p.hide !== undefined && typeof p.hide !== "boolean")
    return "hide must be true or false";
  if (p.takeProfit !== undefined && p.removeTp)
    return "cannot set and remove the take-profit together";
  if (p.stopLoss !== undefined && p.removeSl)
    return "cannot set and remove the stop-loss together";
  if (p.takeProfit === undefined && p.stopLoss === undefined && !p.removeTp && !p.removeSl)
    return "name at least one change: a take-profit, a stop-loss, or a removal";
  for (const [field, value] of [
    ["targetTp", p.targetTp],
    ["targetSl", p.targetSl]
  ])
    if (value !== undefined && (typeof value !== "string" || !CLOID_RE.test(value.toLowerCase())))
      return `${field} must be 0x followed by 32 hex digits`;
  if (p.targetTp !== undefined && p.takeProfit === undefined && !p.removeTp)
    return "targetTp needs a take-profit change";
  if (p.targetSl !== undefined && p.stopLoss === undefined && !p.removeSl)
    return "targetSl needs a stop-loss change";
  return null;
}
function sameDecimal(a, b) {
  if (typeof a !== "string" || typeof b !== "string")
    return false;
  const norm = (v) => (v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v).replace(/^0+(?=\d)/, "");
  return norm(a) === norm(b);
}
async function runPerpsTpsl(io, params) {
  const problem = perpsTpslParamsProblem(params);
  if (problem)
    throw new PerpsWorkflowError("VALIDATION_FAILED", problem);
  const coinQuery = encodeURIComponent(params.coin);
  const server = await io.read(`/api/v1/agent/perps/tpsl?walletId=${encodeURIComponent(io.walletId)}&coin=${coinQuery}`);
  const dex = hyperliquidCoinDex(params.coin) ?? "";
  let snapshot;
  try {
    snapshot = await hyperliquidWalletSnapshot(io.fetcher, io.network, io.address, io.now, dex);
  } catch (err) {
    throw new PerpsWorkflowError("PERPS_UNAVAILABLE", `Cannot read the account from Hyperliquid: ${errorText(err)}`);
  }
  const coin = typeof server.coin === "string" ? server.coin : dex ? `${dex}:${params.coin.slice(params.coin.indexOf(":") + 1).toUpperCase()}` : params.coin.toUpperCase();
  const venueLegs = snapshot.orders.filter((o) => o.coin === coin && o.tpsl !== null);
  const tracked = [];
  for (const raw of Array.isArray(server.tracked) ? server.tracked : []) {
    const seen = venueLegs.find((o) => o.oid === raw.oid && o.tpsl === raw.leg && (o.cloid ?? null) === (raw.cloid ?? null));
    if (seen)
      tracked.push({ leg: raw.leg, oid: seen.oid, cloid: seen.cloid, triggerPx: seen.triggerPx });
  }
  const trackedOids = new Set(tracked.map((l) => l.oid));
  const unowned = venueLegs.filter((o) => !trackedOids.has(o.oid)).map((o) => ({ leg: o.tpsl, oid: o.oid, cloid: o.cloid, triggerPx: o.triggerPx }));
  const position = snapshotPosition(snapshot, coin);
  const warnings = [];
  if (unowned.length > 0)
    warnings.push(`${unowned.length} take-profit / stop-loss leg(s) on ${coin} were not built by Candle; they are left untouched.`);
  const steps = [];
  const plans = [];
  for (const leg of ["tp", "sl"]) {
    const set = leg === "tp" ? params.takeProfit : params.stopLoss;
    const remove = leg === "tp" ? params.removeTp === true : params.removeSl === true;
    if (set === undefined && !remove)
      continue;
    const target = (leg === "tp" ? params.targetTp : params.targetSl)?.toLowerCase();
    let legs = tracked.filter((l) => l.leg === leg);
    if (target !== undefined) {
      legs = legs.filter((l) => l.cloid === target);
      if (legs.length === 0)
        throw new PerpsWorkflowError("PERPS_ORDER_NOT_FOUND", `No open ${coin} ${leg} leg Candle built carries ${target}`);
    }
    if (legs.length > 1)
      throw new PerpsWorkflowError("PERPS_TPSL_CONFLICT", `${legs.length} ${coin} ${leg === "tp" ? "take-profit" : "stop-loss"} legs match; name one with --target-${leg} <cloid>`, { candidates: legs });
    const existing = legs[0] ?? null;
    if (set !== undefined && existing && sameDecimal(existing.triggerPx, set)) {
      steps.push(blankStep(steps.length, "attach", coin, {
        leg,
        target: { oid: existing.oid, cloid: existing.cloid },
        status: "skipped",
        detail: "Already in place at this trigger"
      }));
      continue;
    }
    if (set !== undefined && !position)
      throw new PerpsWorkflowError("PERPS_NO_POSITION", `No ${coin} position on Hyperliquid to protect`);
    if (remove && !existing) {
      steps.push(blankStep(steps.length, "cancel", coin, { leg, status: "skipped", detail: "No tracked leg to remove" }));
      continue;
    }
    const cancel = existing ? blankStep(steps.length, "cancel", coin, { leg, target: { oid: existing.oid, cloid: existing.cloid } }) : null;
    if (cancel)
      steps.push(cancel);
    const attach = set !== undefined ? blankStep(steps.length, "attach", coin, { leg }) : null;
    if (attach)
      steps.push(attach);
    if (cancel && attach)
      warnings.push(`Changing the ${leg === "tp" ? "take-profit" : "stop-loss"} cancels the current leg first: ${coin} is unprotected on that side until the new one is placed.`);
    if (cancel && !attach)
      warnings.push(`Removing the ${leg === "tp" ? "take-profit" : "stop-loss"} leaves ${coin} without it.`);
    plans.push({ leg, cancel, attach, ...set !== undefined ? { triggerPx: set } : {} });
  }
  if (plans.some((p) => p.attach))
    warnings.push("New legs are sized to the position now and do not grow with later additions; triggering does not guarantee a fill.");
  const result = {
    operation: "tpsl",
    walletId: io.walletId,
    address: io.address,
    network: io.network,
    readAt: snapshot.readAt,
    complete: false,
    steps,
    remaining: [],
    warnings,
    unowned
  };
  const active = steps.filter((s) => s.status === "planned");
  if (active.length === 0) {
    result.complete = true;
    return result;
  }
  if (io.mode !== "no-submit" && io.confirm && !await io.confirm({ steps, warnings }))
    throw new PerpsWorkflowError("CANCELLED", "Nothing was signed.");
  const workflowId = `tpsl-${io.cloid().slice(2, 18)}`;
  let stopped = false;
  for (const plan of plans) {
    if (stopped)
      break;
    if (plan.cancel) {
      const step = plan.cancel;
      const ok = await runStep(io, step, warnings, "/api/v1/agent/perps/tpsl", {
        coin,
        operation: "cancel",
        leg: plan.leg,
        ...step.target?.cloid ? { targetCloid: step.target.cloid } : {},
        workflowId,
        workflowStep: step.step
      }, { method: "cancel", params: { coin, oid: step.target?.oid } }) === "confirmed";
      if (!ok) {
        stopped = true;
        break;
      }
      try {
        const after = await hyperliquidWalletSnapshot(io.fetcher, io.network, io.address, io.now, dex);
        result.readAt = after.readAt;
        if (after.orders.some((o) => o.oid === step.target?.oid)) {
          step.status = "unknown";
          step.detail = "Hyperliquid accepted the cancel but still shows the leg open; no replacement was placed";
          stopped = true;
          break;
        }
        if (plan.attach && !snapshotPosition(after, coin)) {
          plan.attach.status = "skipped";
          plan.attach.detail = "The position closed meanwhile; no replacement was placed";
          continue;
        }
      } catch (err) {
        step.detail = `Canceled, but the follow-up read failed (${errorText(err)}); no replacement was placed`;
        stopped = true;
        break;
      }
    }
    if (plan.attach) {
      const ok = await runStep(io, plan.attach, warnings, "/api/v1/agent/perps/tpsl", {
        coin,
        operation: "attach",
        leg: plan.leg,
        ...params.hide === true ? { hide: true } : {},
        triggerPx: plan.triggerPx,
        workflowId,
        workflowStep: plan.attach.step
      }, { method: "tpsl", params: { coin, leg: plan.leg, triggerPx: plan.triggerPx } }) === "confirmed";
      if (!ok)
        stopped = true;
    }
  }
  for (const s of steps) {
    if (s.status === "planned")
      result.remaining.push({ step: s.step, kind: s.kind, leg: s.leg, coin });
    if (s.kind === "cancel" && s.status === "confirmed" && plans.find((p) => p.cancel === s)?.attach?.status !== "confirmed")
      result.remaining.push({ leg: s.leg, coin, state: "old leg canceled, no new leg in place" });
  }
  result.complete = steps.every((s) => s.status === "confirmed" || s.status === "skipped") && !stopped;
  return result;
}
function outcomeLeftWarning(outcome) {
  const named = outcome.slice(0, 5).map((o) => `${o.coin} order ${o.oid}`);
  const more = outcome.length > 5 ? `, and ${outcome.length - 5} more` : "";
  return `${outcome.length} outcome-market order(s) left resting; they are not perps, and flatten does not reach outcome markets: ${named.join(", ")}${more}. Cancel them where they were placed.`;
}
function spotLeftWarning(io, spot) {
  const named = spot.slice(0, 5).map((o) => `${o.coin} order ${o.oid}${o.cloid ? ` (cloid ${o.cloid})` : ""}`);
  const more = spot.length > 5 ? `, and ${spot.length - 5} more` : "";
  const how = io.walletId === "embedded" ? "Candle trades no spot from the embedded wallet; cancel them where they were placed." : "Cancel a spot order Candle built with candle mcp's candle_perps_spot_cancel and its cloid (or the SDK's perpsSpotCancel); cancel any other where it was placed.";
  return `${spot.length} spot order(s) left resting; flatten does not reach spot: ${named.join(", ")}${more}. ${how}`;
}
var PERPS_FLATTEN_SCOPES = ["all", "main-perps"];
var PERPS_FLATTEN_MAX_WEIGHT = 1100;
var INFO_WEIGHT_2 = new Set([
  "l2Book",
  "allMids",
  "clearinghouseState",
  "orderStatus",
  "spotClearinghouseState",
  "exchangeStatus"
]);
function hyperliquidRequestWeight(url, body) {
  const b = body ?? {};
  if (url.endsWith("/exchange")) {
    const batch = b.action?.orders ?? b.action?.cancels;
    return 1 + Math.floor((Array.isArray(batch) ? batch.length : 1) / 40);
  }
  const type = typeof b.type === "string" ? b.type : "";
  if (INFO_WEIGHT_2.has(type))
    return 2;
  if (type === "userRole")
    return 60;
  return 20;
}
var PERPS_WEIGHT_HEADER = "x-candle-hyperliquid-weight";
var SCAN_ORDERS_MAX_WEIGHT = 600;
function meteredFetcher(fetcher, meter, budget) {
  return async (url, init) => {
    let body = null;
    try {
      body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    } catch {}
    const weight = hyperliquidRequestWeight(url, body);
    meter.used += weight;
    budget?.spend?.(weight);
    const res = await fetcher(url, init);
    const sent = res.headers?.get(PERPS_WEIGHT_HEADER);
    if (typeof sent === "string" && /^[0-9]{1,4}$/.test(sent))
      meter.used += Number(sent) - weight;
    return res;
  };
}
function info2(ctx, dex, body) {
  return hyperliquidInfoRead(ctx.fetcher, ctx.network, dex === "" ? body : { ...body, dex });
}
var ZERO_RE = /^-?0+(\.0+)?$/;
var OUTCOME_COIN_RE = /^#(0|[1-9][0-9]{0,15})$/;
function looseRows(x) {
  const rows = { positions: [], orders: [], spot: [], outcome: [], unreadable: [] };
  const assetPositions = x.state?.assetPositions;
  for (const entry of Array.isArray(assetPositions) ? assetPositions : []) {
    const p = entry?.position;
    if (typeof p?.coin !== "string" || typeof p.szi !== "string" || !DECIMAL_SIGNED_RE.test(p.szi)) {
      rows.unreadable.push("an unreadable position");
      continue;
    }
    if (!ZERO_RE.test(p.szi))
      rows.positions.push({ coin: p.coin, szi: p.szi });
  }
  for (const raw of Array.isArray(x.open) ? x.open : []) {
    const o = raw;
    const coin = o?.coin;
    if (typeof coin !== "string") {
      rows.unreadable.push("an unreadable order");
      continue;
    }
    const cloid = typeof o.cloid === "string" ? o.cloid.toLowerCase() : null;
    if (!Number.isSafeInteger(o.oid)) {
      rows.unreadable.push(`order ${coin}`);
      continue;
    }
    if (x.dex === "" && isSpotVenueCoin(coin)) {
      rows.spot.push({ coin, oid: o.oid, cloid });
      continue;
    }
    if (x.dex === "" && OUTCOME_COIN_RE.test(coin)) {
      rows.outcome.push({ coin, oid: o.oid, cloid });
      continue;
    }
    const orderType = typeof o.orderType === "string" ? o.orderType : "";
    rows.orders.push({
      coin,
      oid: o.oid,
      cloid,
      side: o.side === "B" ? "buy" : "sell",
      size: typeof o.sz === "string" ? o.sz : "?",
      limitPx: typeof o.limitPx === "string" ? o.limitPx : "?",
      triggerPx: typeof o.triggerPx === "string" && o.isTrigger === true ? o.triggerPx : null,
      tpsl: o.isTrigger === true ? orderType.startsWith("Take Profit") ? "tp" : orderType.startsWith("Stop") ? "sl" : null : null,
      orderType: typeof o.orderType === "string" ? o.orderType : null,
      reduceOnly: o.reduceOnly === true
    });
  }
  rows.spot.sort((a, b) => a.oid - b.oid);
  rows.outcome.sort((a, b) => a.oid - b.oid);
  return rows;
}
var DECIMAL_SIGNED_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
function readable(x) {
  return x.error === undefined && Array.isArray(x.open) && x.state !== undefined;
}
function inScope(scope, dex) {
  return scope === "all" || dex === "";
}
async function readPositions(ctx, x) {
  try {
    const state = await info2(ctx, x.dex, { type: "clearinghouseState", user: ctx.address.toLowerCase() });
    if (!Array.isArray(state?.assetPositions))
      throw new Error("Hyperliquid returned an unreadable account state");
    x.state = state;
  } catch (err) {
    x.error = `positions: ${errorText(err)}`;
  }
}
var RUN_BUDGET_SPENT = "not read; this run's Hyperliquid read budget is spent";
async function readOrders(ctx, x, opts = {}) {
  if (x.error !== undefined)
    return;
  const holds = opts.acted === true || looseRows(x).positions.length > 0;
  if (ctx.meter.used + 20 + (opts.reserve ?? 0) > PERPS_FLATTEN_MAX_WEIGHT) {
    x.error = `orders: ${RUN_BUDGET_SPENT}`;
    return;
  }
  if (!holds && ctx.meter.used + 20 > (opts.line ?? PERPS_FLATTEN_MAX_WEIGHT)) {
    x.error = "orders: not read; this run keeps its Hyperliquid read budget for its steps";
    return;
  }
  if (!holds && ctx.budget) {
    const admitted = ctx.budget.admit(20);
    if (!admitted.ok) {
      x.error = "orders: held back by Candle's shared Hyperliquid read budget for flatten";
      x.heldMs = admitted.retryAfterMs;
      return;
    }
  }
  try {
    const open = await info2(ctx, x.dex, { type: "frontendOpenOrders", user: ctx.address.toLowerCase() });
    if (!Array.isArray(open))
      throw new Error("Hyperliquid returned an unreadable order list");
    x.open = open;
  } catch (err) {
    x.error = `orders: ${errorText(err)}`;
  }
}
async function readMarket(ctx, x) {
  try {
    x.market = await info2(ctx, x.dex, { type: "metaAndAssetCtxs" });
    x.marketAt = ctx.now();
    classify(x);
  } catch (err) {
    x.market = undefined;
    x.snapshot = undefined;
    x.error = `market list: ${errorText(err)}`;
  }
}
function classify(x) {
  x.snapshot = hyperliquidSnapshotFrom({ metaAndCtxs: x.market, state: x.state, open: x.open }, { dex: x.dex, assetBase: x.base, readAt: x.marketAt ?? 0 });
}
function holdsAnything(x) {
  const rows = looseRows(x);
  return rows.positions.length > 0 || rows.orders.length > 0 || rows.unreadable.length > 0;
}
async function perpsFlattenScan(ctx, scope, dexes) {
  const scan = { address: ctx.address, scope, readAt: 0, dexes: dexes ?? null, exchanges: [] };
  if (!scan.dexes) {
    try {
      scan.dexes = parsePerpDexs(await hyperliquidInfoRead(ctx.fetcher, ctx.network, { type: "perpDexs" })).map((d) => ({ name: d.name, index: d.index }));
    } catch (err) {
      scan.dexesError = errorText(err);
    }
  }
  scan.exchanges = [
    { dex: "", base: 0 },
    ...(scan.dexes ?? []).map((d) => ({ dex: d.name, base: perpsAssetId(d.index, 0) }))
  ];
  const reserve = 2 * scan.exchanges.length + (scan.dexesError !== undefined ? 20 : 0);
  await Promise.all(scan.exchanges.map((x) => readPositions(ctx, x)));
  await Promise.all(scan.exchanges.map((x) => readOrders(ctx, x, { reserve, line: SCAN_ORDERS_MAX_WEIGHT })));
  await Promise.all(scan.exchanges.filter((x) => readable(x) && inScope(scope, x.dex) && holdsAnything(x)).map(async (x) => {
    if (ctx.meter.used + 20 + reserve <= PERPS_FLATTEN_MAX_WEIGHT)
      return readMarket(ctx, x);
    x.error = `market list: ${RUN_BUDGET_SPENT}`;
  }));
  scan.readAt = ctx.now();
  return scan;
}
function untouchedWhy(scope, x) {
  if (!inScope(scope, x.dex))
    return "scope";
  if (!readable(x))
    return "unread";
  if (!holdsAnything(x))
    return null;
  if (!x.snapshot)
    return "unread";
  if (x.dex !== "" && (x.snapshot.collateralToken ?? 0) !== 0)
    return "collateral";
  return null;
}
function knownAsset(x, coin) {
  const index = x.snapshot?.universe.findIndex((m) => m.name === coin) ?? -1;
  return index < 0 || index >= 1e4 ? null : (x.snapshot?.assetBase ?? 0) + index;
}
function rowWhy(x, why, row) {
  if (why !== null || !x.snapshot)
    return why;
  if (row.oid !== undefined)
    return knownAsset(x, row.coin) === null ? "unclassified" : null;
  return x.snapshot.positions.some((p) => p.coin === row.coin) ? null : "unclassified";
}
function unreadOf(scan) {
  const unread = [];
  if (scan.dexesError !== undefined)
    unread.push({ dex: null, error: scan.dexesError });
  for (const x of scan.exchanges)
    if (x.error !== undefined)
      unread.push({ dex: x.dex, error: x.error, ...x.heldMs !== undefined ? { retryAfterMs: x.heldMs } : {} });
  return unread;
}
function exchangeName(dex) {
  return dex === null ? "the builder-exchange list" : dex === "" ? "the main exchange" : `builder dex ${dex}`;
}
function rowsOf(scan) {
  const positions = [];
  const orders = [];
  let spotOrders = [];
  let outcomeOrders = [];
  const unclassified = [];
  const unreadableOutside = [];
  for (const x of scan.exchanges) {
    const why = untouchedWhy(scan.scope, x);
    const rows = looseRows(x);
    if (x.dex === "") {
      spotOrders = rows.spot;
      outcomeOrders = rows.outcome;
    }
    for (const p of rows.positions) {
      const reason = rowWhy(x, why, p);
      positions.push({
        dex: x.dex,
        coin: p.coin,
        side: p.szi.startsWith("-") ? "short" : "long",
        size: p.szi.replace(/^-/, ""),
        szi: p.szi,
        touched: reason === null,
        ...reason ? { reason } : {}
      });
    }
    for (const o of rows.orders) {
      const reason = rowWhy(x, why, o);
      orders.push({ dex: x.dex, ...o, touched: reason === null, ...reason ? { reason } : {} });
    }
    if (rows.unreadable.length > 0)
      (inScope(scan.scope, x.dex) ? unclassified : unreadableOutside).push(`${exchangeName(x.dex)}: ${rows.unreadable.slice(0, 5).join(", ")}`);
  }
  return { positions, orders, spotOrders, outcomeOrders, unclassified, unreadableOutside };
}
function accountFlatOf(rows, unread) {
  if (rows.positions.length + rows.orders.length + rows.unclassified.length + rows.unreadableOutside.length > 0)
    return false;
  return unread.length > 0 ? null : true;
}
function unreadInScope(scope, u) {
  return scope === "all" || u.dex === "";
}
function rowWords(r) {
  return "oid" in r ? `${r.coin} ${r.side} ${r.size} order ${r.oid}${r.triggerPx ? ` (trigger ${r.triggerPx})` : ""}` : `${r.coin} ${r.side} ${r.size}`;
}
function scanWarnings(scan, rows, widerScope) {
  const warnings = [
    scan.scope === "all" ? "Scope: every Hyperliquid perp exchange, the main one and each builder-deployed (HIP-3) one. Spot and vaults are not touched." : "Scope: Hyperliquid's main perp exchange only. Builder-deployed (HIP-3) exchanges are read and named, not touched. Spot and vaults are not touched.",
    "Every open order on an exchange is canceled before its positions close, take-profit and stop-loss protection included.",
    "The final state is an observed snapshot; another client can open exposure afterwards."
  ];
  const outside = [...rows.positions, ...rows.orders].filter((r) => r.reason === "scope");
  if (outside.length > 0)
    warnings.push(`Open outside this run's scope, left as they are: ${outside.map(rowWords).join(", ")}. ${widerScope ?? "Flatten with scope all reaches them."}`);
  for (const x of scan.exchanges)
    if (untouchedWhy(scan.scope, x) === "collateral")
      warnings.push(`${exchangeName(x.dex)} is collateralised in ${perpsCollateralName(x.snapshot?.collateralToken ?? 0)}; Candle trades builder dexes collateralised in USDC only, so its positions and orders are left open.`);
  const odd = [...rows.positions, ...rows.orders].filter((r) => r.reason === "unclassified");
  if (odd.length > 0)
    warnings.push(`Left as they are, rows Candle cannot classify: ${odd.map((r) => `${rowWords(r)} on ${exchangeName(r.dex)}`).join(", ")}. Everything else on those exchanges is cancelled and closed.`);
  for (const line of rows.unclassified)
    warnings.push(`Left as they are, rows Candle cannot read: ${line}.`);
  for (const line of rows.unreadableOutside)
    warnings.push(`Rows Candle cannot read, outside this run's scope: ${line}.`);
  for (const u of unreadOf(scan))
    warnings.push(`Could not read ${exchangeName(u.dex)} (${u.error}); what it holds is not known${u.retryAfterMs !== undefined ? `; try again in ${Math.ceil(u.retryAfterMs / 1000)} s` : ""}.`);
  return warnings;
}
function stepsOf(scan, cloid) {
  const steps = [];
  const closeIds = new Map;
  for (const x of scan.exchanges) {
    if (untouchedWhy(scan.scope, x) !== null || !x.snapshot)
      continue;
    const cancels = looseRows(x).orders.map((o) => ({ o, asset: knownAsset(x, o.coin) })).filter((c) => c.asset !== null).sort((a, b) => a.asset - b.asset || a.o.oid - b.o.oid);
    for (const { o } of cancels)
      steps.push(blankStep(steps.length, "cancel", o.coin, { target: { oid: o.oid, cloid: o.cloid } }));
    for (const p of x.snapshot.positions) {
      const id = cloid();
      closeIds.set(p.coin, id);
      steps.push(blankStep(steps.length, "close", p.coin, { cloid: id }));
    }
  }
  return { steps, closeIds };
}
async function planPerpsFlatten(io, params = {}) {
  const scope = params.scope ?? "all";
  const meter = params.meter ?? { used: 0 };
  const ctx = {
    fetcher: meteredFetcher(io.fetcher, meter, io.budget),
    network: io.network,
    address: io.address,
    now: io.now,
    meter,
    ...io.budget ? { budget: io.budget } : {}
  };
  const scan = freshScan(params, io, scope) ?? await perpsFlattenScan(ctx, scope);
  const rows = rowsOf(scan);
  const { steps } = stepsOf(scan, () => "");
  const warnings = scanWarnings(scan, rows, params.widerScope);
  if (rows.spotOrders.length > 0)
    warnings.push(spotLeftWarning(io, rows.spotOrders));
  if (rows.outcomeOrders.length > 0)
    warnings.push(outcomeLeftWarning(rows.outcomeOrders));
  if (steps.length > PERPS_FLATTEN_MAX_STEPS)
    warnings.push(`${steps.length} steps; a run signs at most ${PERPS_FLATTEN_MAX_STEPS} and names the rest.`);
  return {
    operation: "flatten-plan",
    scope,
    walletId: io.walletId,
    address: io.address,
    network: io.network,
    readAt: scan.readAt,
    dexes: scan.exchanges.map((x) => x.dex),
    positions: rows.positions,
    orders: rows.orders,
    spotOrders: rows.spotOrders,
    outcomeOrders: rows.outcomeOrders,
    unread: unreadOf(scan),
    accountFlat: accountFlatOf(rows, unreadOf(scan)),
    steps: steps.length,
    maxSteps: PERPS_FLATTEN_MAX_STEPS,
    warnings,
    weight: meter.used
  };
}
function freshScan(params, io, scope) {
  const s = params.scan;
  if (!s || s.scope !== scope || s.address.toLowerCase() !== io.address.toLowerCase())
    return null;
  return io.now() - s.readAt <= HYPERLIQUID_SNAPSHOT_FRESH_MS ? s : null;
}
var HYPERLIQUID_SNAPSHOT_FRESH_MS = 1e4;
var MARKET_REFRESH_MS = 20000;
var RATE_LIMIT_RE = /\b429\b|rate.?limit/i;
function rateLimited(step) {
  return step.status === "unknown" || RATE_LIMIT_RE.test(step.detail ?? "");
}
async function runPerpsFlatten(io, params = {}) {
  const scope = params.scope ?? "all";
  const meter = params.meter ?? { used: 0 };
  let limited = false;
  const watched = async (url, init) => {
    const res = await io.fetcher(url, init);
    if (res.status === 429)
      limited = true;
    return res;
  };
  const fetcher = meteredFetcher(watched, meter, io.budget);
  const run = { ...io, fetcher };
  const ctx = {
    fetcher,
    network: io.network,
    address: io.address,
    now: io.now,
    meter,
    ...io.budget ? { budget: io.budget } : {}
  };
  const scan = freshScan(params, io, scope) ?? await perpsFlattenScan(ctx, scope);
  limited = false;
  if (scan.exchanges.filter((x) => inScope(scope, x.dex)).every((x) => !readable(x)))
    throw new PerpsWorkflowError("PERPS_UNAVAILABLE", `Cannot read the account from Hyperliquid: ${unreadOf(scan).map((u) => `${exchangeName(u.dex)} (${u.error})`).join("; ")}`, { unread: unreadOf(scan) });
  const rows = rowsOf(scan);
  const warnings = scanWarnings(scan, rows, params.widerScope);
  const { steps, closeIds } = stepsOf(scan, io.cloid);
  const result = {
    operation: "flatten",
    walletId: io.walletId,
    address: io.address,
    network: io.network,
    readAt: scan.readAt,
    complete: false,
    steps,
    remaining: [],
    warnings,
    scope,
    unread: [],
    weight: 0
  };
  let spotNote = null;
  let outcomeNote = null;
  const leaveSpot = (r) => {
    result.spotOrders = r.spotOrders;
    result.outcomeOrders = r.outcomeOrders;
    for (const note of [spotNote, outcomeNote]) {
      const at2 = note === null ? -1 : warnings.indexOf(note);
      if (at2 >= 0)
        warnings.splice(at2, 1);
    }
    spotNote = r.spotOrders.length > 0 ? spotLeftWarning(io, r.spotOrders) : null;
    outcomeNote = r.outcomeOrders.length > 0 ? outcomeLeftWarning(r.outcomeOrders) : null;
    for (const note of [spotNote, outcomeNote])
      if (note !== null)
        warnings.push(note);
  };
  leaveSpot(rows);
  if (steps.length > PERPS_FLATTEN_MAX_STEPS)
    warnings.push(`${steps.length} steps planned; this run signs at most ${PERPS_FLATTEN_MAX_STEPS} and reports the rest as remaining. Run flatten again.`);
  const byDex = new Map(scan.exchanges.map((x) => [x.dex, x]));
  const dexOf = (coin) => hyperliquidCoinDex(coin) ?? "";
  const venues = new Map;
  const keepVenue = (x) => {
    if (x.snapshot && x.marketAt !== undefined)
      venues.set(x.dex, {
        dex: x.dex,
        base: x.base,
        universe: x.snapshot.universe.map((m) => ({ name: m.name, szDecimals: m.szDecimals })),
        readAt: x.marketAt
      });
  };
  for (const x of scan.exchanges)
    keepVenue(x);
  if (steps.length > 0 && io.mode !== "no-submit" && io.confirm && !await io.confirm({ steps, warnings }))
    throw new PerpsWorkflowError("CANCELLED", "Nothing was signed.");
  const workflowId = `flat-${io.cloid().slice(2, 18)}`;
  const cancelStep = (step) => runStep(run, step, warnings, "/api/v1/agent/perps/flatten/cancel", { coin: step.coin, oid: step.target?.oid, workflowId, workflowStep: step.step }, { method: "cancel", params: { coin: step.coin, oid: step.target?.oid } }, venues);
  const closeStep = (step) => {
    const clientId = closeIds.get(step.coin);
    return runStep(run, step, warnings, "/api/v1/agent/perps/close", { coin: step.coin, clientId, workflowId, workflowStep: step.step }, { method: "close", params: { coin: step.coin, clientId } }, venues);
  };
  const acted = new Set;
  const fullFinal = (scan.dexesError !== undefined ? 20 : 0) + 22 * scan.exchanges.length;
  const finalCost = (next) => {
    if (fullFinal <= PERPS_FLATTEN_MAX_WEIGHT / 2)
      return fullFinal;
    let cost = scan.dexesError !== undefined ? 20 : 0;
    for (const x of scan.exchanges)
      cost += acted.has(x.dex) || x.dex === next ? 22 : 2;
    return cost;
  };
  let stopped = false;
  let spent = false;
  const afford = (dex, cost) => {
    if (meter.used + cost + finalCost(dex) <= PERPS_FLATTEN_MAX_WEIGHT)
      return true;
    if (!spent)
      warnings.push(`This run's Hyperliquid read budget (${PERPS_FLATTEN_MAX_WEIGHT} weight, the final read kept in reserve) is spent; what it did not reach is named in remaining. Run flatten again in a minute.`);
    spent = true;
    return false;
  };
  const ensureMarket = async (x) => {
    if (x.marketAt !== undefined && io.now() - x.marketAt <= MARKET_REFRESH_MS)
      return true;
    await readMarket(ctx, x);
    keepVenue(x);
    return x.snapshot !== undefined;
  };
  if (io.mode !== "submit") {
    const first = steps[0];
    if (first)
      await (first.kind === "cancel" ? cancelStep(first) : closeStep(first));
    for (const s of steps)
      if (s.status === "planned")
        result.remaining.push({ step: s.step, kind: s.kind, dex: dexOf(s.coin), coin: s.coin, target: s.target });
    result.unread = unreadOf(scan);
    for (const u of result.unread)
      result.remaining.push({ kind: "exchange", ...u, reason: "unread" });
    result.accountFlat = accountFlatOf(rows, result.unread);
    result.weight = meter.used;
    return result;
  }
  let signed = 0;
  for (const x of scan.exchanges) {
    if (stopped || spent || limited)
      break;
    if (untouchedWhy(scope, x) !== null || !x.snapshot)
      continue;
    const mine = (kind) => steps.filter((s) => s.kind === kind && dexOf(s.coin) === x.dex && s.status === "planned");
    let halted = false;
    for (const step of mine("cancel")) {
      if (limited || signed >= PERPS_FLATTEN_MAX_STEPS || !afford(x.dex, 3 + 20 + 20)) {
        halted = true;
        break;
      }
      if (!await ensureMarket(x)) {
        step.detail = `The market list could not be read again (${x.error ?? "read failed"}); nothing was built`;
        halted = true;
        break;
      }
      acted.add(x.dex);
      signed++;
      const cancelled = await cancelStep(step);
      if (cancelled === "confirmed" || cancelled === "gone")
        continue;
      if (step.status === "rejected" && step.detail?.startsWith("PERPS_ORDER_NOT_OPEN")) {
        step.status = "skipped";
        continue;
      }
      if (rateLimited(step))
        stopped = true;
      halted = true;
      break;
    }
    if (halted || stopped || spent || limited)
      continue;
    const closes = mine("close");
    if (closes.length === 0 && !acted.has(x.dex))
      continue;
    if (!afford(x.dex, 2))
      break;
    acted.add(x.dex);
    let held;
    let fresh2;
    try {
      fresh2 = snapshotFromState(x, await info2(ctx, x.dex, { type: "clearinghouseState", user: io.address.toLowerCase() }));
      held = fresh2.positions;
    } catch (err) {
      warnings.push(`The read of ${exchangeName(x.dex)} after its cancels failed (${errorText(err)}); none of its positions was closed.`);
      if (RATE_LIMIT_RE.test(errorText(err)))
        stopped = true;
      continue;
    }
    for (const p of held)
      if (!closeIds.has(p.coin)) {
        const id = io.cloid();
        closeIds.set(p.coin, id);
        steps.push(blankStep(steps.length, "close", p.coin, { cloid: id }));
      }
    for (const step of mine("close")) {
      if (stopped || limited)
        break;
      if (signed >= PERPS_FLATTEN_MAX_STEPS || !afford(x.dex, 2 + 2 * (7 + 20) + 20))
        break;
      if (!await ensureMarket(x)) {
        step.detail = `The market list could not be read again (${x.error ?? "read failed"}); nothing was built`;
        break;
      }
      let now;
      try {
        now = fresh2 ?? snapshotFromState(x, await info2(ctx, x.dex, { type: "clearinghouseState", user: io.address.toLowerCase() }));
        fresh2 = null;
        result.readAt = io.now();
      } catch (err) {
        step.detail = `The read before this close failed (${errorText(err)})`;
        if (RATE_LIMIT_RE.test(errorText(err)))
          stopped = true;
        break;
      }
      const position = snapshotPosition(now, step.coin);
      if (!position) {
        step.status = "skipped";
        step.detail = "No position left to close";
        continue;
      }
      signed++;
      let outcome = await closeStep(step);
      if (outcome === "price") {
        const id = io.cloid();
        closeIds.set(step.coin, id);
        step.cloid = id;
        step.status = "planned";
        delete step.detail;
        outcome = await closeStep(step);
      }
      if (outcome === "confirmed") {
        const leg = step.exchange?.response?.data?.statuses?.[0];
        const filled = typeof leg?.filled?.totalSz === "string" ? leg.filled.totalSz : null;
        const planned = position.szi.replace(/^-/, "");
        if (filled !== null) {
          step.filledSz = filled;
          if (!sameDecimal(filled, planned)) {
            step.remainingSz = `${planned} planned, ${filled} filled`;
            step.detail = "Partly filled; the rest of the position is still open";
          }
        }
        continue;
      }
      if (step.status !== "rejected" || rateLimited(step))
        stopped = true;
    }
  }
  const stepsLimited = limited;
  const final = steps.length === 0 ? scan : await finalRead(ctx, scan, acted);
  result.readAt = final.readAt;
  for (const s of steps)
    if (s.status === "planned")
      result.remaining.push({ step: s.step, kind: s.kind, dex: dexOf(s.coin), coin: s.coin, target: s.target });
  const finalRows = rowsOf(final);
  leaveSpot(finalRows);
  for (const p of finalRows.positions)
    result.remaining.push({
      kind: "position",
      dex: p.dex,
      coin: p.coin,
      szi: p.szi,
      ...p.reason && p.reason !== "unread" ? { reason: p.reason } : {}
    });
  for (const o of finalRows.orders)
    result.remaining.push({
      kind: "order",
      dex: o.dex,
      coin: o.coin,
      oid: o.oid,
      ...o.reason && o.reason !== "unread" ? { reason: o.reason } : {}
    });
  result.unread = unreadOf(final);
  for (const u of result.unread) {
    result.remaining.push({ kind: "exchange", ...u, reason: "unread" });
    const known = unreadOf(scan).some((v) => v.dex === u.dex && v.error === u.error);
    if (!known)
      warnings.push(`The final read of ${exchangeName(u.dex)} failed (${u.error}); what it holds is not known.`);
  }
  const fresh = finalRows.orders.filter((o) => byDex.has(o.dex) && !steps.some((s) => s.kind === "cancel" && s.target?.oid === o.oid));
  if (fresh.length > 0 && fresh.some((o) => o.reason === undefined))
    warnings.push(`${fresh.filter((o) => o.reason === undefined).length} order(s) appeared during the run and were not part of its plan.`);
  if (stepsLimited)
    warnings.push("Hyperliquid answered 429 (rate limited) during this run, so it started no step after that; what it did not reach is named in remaining. Run flatten again in a minute.");
  result.weight = meter.used;
  result.accountFlat = accountFlatOf(finalRows, result.unread);
  const inScopeLeft = finalRows.positions.some((p) => p.reason !== "scope") || finalRows.orders.some((o) => o.reason !== "scope") || finalRows.unclassified.length > 0 || result.unread.some((u) => unreadInScope(scope, u));
  result.complete = !inScopeLeft && !stopped && !spent && steps.every((s) => s.status === "confirmed" || s.status === "skipped");
  if (scope === "main-perps" && result.accountFlat !== true) {
    const outside = [...finalRows.positions, ...finalRows.orders].filter((r) => r.reason === "scope");
    const unreadOutside = result.unread.filter((u) => !unreadInScope(scope, u));
    const parts = [
      ...outside.length > 0 ? [`still open on other exchanges: ${outside.map(rowWords).join(", ")}`] : [],
      ...unreadOutside.length > 0 ? [`not read: ${unreadOutside.map((u) => exchangeName(u.dex)).join(", ")}`] : [],
      ...finalRows.unreadableOutside.map((line) => `rows Candle cannot read on ${line}`)
    ];
    warnings.push(`${result.complete ? "The main perp exchange is flat" : "This run covered the main perp exchange only"}, but the account is ${result.accountFlat === false ? "not" : "not known to be"} flat: ${parts.join("; ")}. ${params.widerScope ?? "Flatten with scope all reaches them."}`);
  }
  return result;
}
function snapshotFromState(x, state) {
  if (!Array.isArray(state?.assetPositions))
    throw new Error("Hyperliquid returned an unreadable account state");
  return hyperliquidSnapshotFrom({ metaAndCtxs: x.market, state, open: [] }, { dex: x.dex, assetBase: x.base, readAt: x.marketAt ?? 0 });
}
async function finalRead(ctx, scan, acted) {
  const final = { ...scan, exchanges: [], readAt: 0 };
  let dexes = scan.dexes;
  if (!dexes) {
    try {
      dexes = parsePerpDexs(await hyperliquidInfoRead(ctx.fetcher, ctx.network, { type: "perpDexs" })).map((d) => ({
        name: d.name,
        index: d.index
      }));
      final.dexes = dexes;
      delete final.dexesError;
    } catch (err) {
      final.dexesError = errorText(err);
    }
  }
  const before = new Map(scan.exchanges.map((x) => [x.dex, x]));
  final.exchanges = [
    { dex: "", base: 0 },
    ...(dexes ?? []).map((d) => ({ dex: d.name, base: perpsAssetId(d.index, 0) }))
  ].map((x) => {
    const was = before.get(x.dex);
    return { ...x, ...was?.market !== undefined ? { market: was.market, marketAt: was.marketAt } : {} };
  });
  await Promise.all(final.exchanges.map((x) => readPositions(ctx, x)));
  await Promise.all(final.exchanges.filter((x) => acted.has(x.dex)).map((x) => readOrders(ctx, x, { acted: true })));
  await Promise.all(final.exchanges.filter((x) => !acted.has(x.dex)).map((x) => readOrders(ctx, x)));
  for (const x of final.exchanges)
    if (readable(x) && x.market !== undefined) {
      try {
        classify(x);
      } catch {
        x.snapshot = undefined;
      }
    }
  final.readAt = ctx.now();
  return final;
}

// src/hyperliquid-risk.ts
var HYPERLIQUID_RISK_INFO_URLS = {
  mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info"
};
var PERPS_RISK_FIELDS = [
  "warnDistanceBps",
  "criticalDistanceBps",
  "warnMarginRatioBps",
  "criticalMarginRatioBps",
  "clearBandBps"
];
var HYPERLIQUID_RISK_DEFAULTS = {
  warnDistanceBps: 1500,
  criticalDistanceBps: 700,
  warnMarginRatioBps: 6000,
  criticalMarginRatioBps: 8000,
  clearBandBps: 200
};
function effectivePerpsRisk(stored) {
  const out = { ...HYPERLIQUID_RISK_DEFAULTS };
  for (const field of PERPS_RISK_FIELDS) {
    const value = stored?.[field];
    if (typeof value === "number")
      out[field] = value;
  }
  return out;
}
function perpsRiskProblem(t) {
  const ranges = {
    warnDistanceBps: [1, 9900],
    criticalDistanceBps: [1, 9900],
    warnMarginRatioBps: [1, 9999],
    criticalMarginRatioBps: [1, 9999],
    clearBandBps: [0, 1000]
  };
  for (const field of PERPS_RISK_FIELDS) {
    const value = t[field];
    const [min, max] = ranges[field];
    if (!Number.isInteger(value) || value < min || value > max)
      return `${field} must be a whole number of bps from ${min} to ${max}`;
  }
  if (t.criticalDistanceBps >= t.warnDistanceBps)
    return "criticalDistanceBps must be below warnDistanceBps";
  if (t.warnMarginRatioBps >= t.criticalMarginRatioBps)
    return "warnMarginRatioBps must be below criticalMarginRatioBps";
  return null;
}
function perpsRiskFromLimits(body) {
  const record2 = isRecord3(body) ? body : {};
  const reported = "perpsRisk" in record2 || "perpsRiskEffective" in record2;
  const stored = isRecord3(record2.perpsRisk) ? pickSettings(record2.perpsRisk) : null;
  if (!reported)
    return {
      thresholds: { ...HYPERLIQUID_RISK_DEFAULTS, source: "defaults (server did not report)" },
      stored
    };
  const effective = isRecord3(record2.perpsRiskEffective) ? effectivePerpsRisk(pickSettings(record2.perpsRiskEffective)) : effectivePerpsRisk(stored);
  if (perpsRiskProblem(effective) !== null)
    return {
      thresholds: { ...HYPERLIQUID_RISK_DEFAULTS, source: "defaults (server did not report)" },
      stored
    };
  const source = stored && Object.keys(stored).length > 0 ? "key" : "defaults";
  return { thresholds: { ...effective, source }, stored };
}
function pickSettings(raw) {
  const out = {};
  for (const field of PERPS_RISK_FIELDS)
    if (typeof raw[field] === "number")
      out[field] = raw[field];
  return out;
}

class HyperliquidReadError extends Error {
  rateLimited;
  code = "PERPS_READ_FAILED";
  constructor(message, rateLimited2 = false) {
    super(message);
    this.rateLimited = rateLimited2;
    this.name = "HyperliquidReadError";
  }
}
var INFO_TIMEOUT_MS = 5000;
var RATE_LIMIT_RETRY_MS = 1000;
async function hyperliquidInfo(fetcher, network, body, opts = {}) {
  const sleep2 = opts.sleep ?? ((ms) => new Promise((resolve3) => setTimeout(resolve3, ms)));
  for (let attempt = 0;; attempt++) {
    const controller = new AbortController;
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? INFO_TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await fetcher(HYPERLIQUID_RISK_INFO_URLS[network], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      text = res.ok ? await res.text() : "";
    } catch {
      throw new HyperliquidReadError(`Hyperliquid ${String(body.type)} read failed or timed out`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429) {
      if (attempt === 0) {
        await sleep2(RATE_LIMIT_RETRY_MS);
        continue;
      }
      throw new HyperliquidReadError(`Hyperliquid rate-limited the ${String(body.type)} read (HTTP 429)`, true);
    }
    if (!res.ok)
      throw new HyperliquidReadError(`Hyperliquid ${String(body.type)} answered HTTP ${res.status ?? "?"}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new HyperliquidReadError(`Hyperliquid ${String(body.type)} answered with something other than JSON`);
    }
  }
}
async function readHyperliquidMarketSnapshot(fetcher, network, opts = {}) {
  const sleep2 = opts.sleep ?? ((ms) => new Promise((resolve3) => setTimeout(resolve3, ms)));
  let limited = false;
  const watched = async (url, init) => {
    const res = await fetcher(url, init);
    limited = res.status === 429;
    return res;
  };
  try {
    return await readHyperliquidMarkets(watched, network);
  } catch {
    await sleep2(RATE_LIMIT_RETRY_MS);
  }
  try {
    return await readHyperliquidMarkets(watched, network);
  } catch (error) {
    throw new HyperliquidReadError(`Hyperliquid metaAndAssetCtxs read failed${error instanceof PerpsMarketError ? ` (${error.code})` : ""}`, limited);
  }
}
function hyperliquidMark(markets, coin) {
  const index = markets.universe.findIndex((m) => m.name === coin);
  const mark = index < 0 ? undefined : markets.ctxs[index]?.markPx;
  if (typeof mark !== "string")
    return null;
  const parsed = dec(mark);
  return parsed !== null && parsed > 0n ? mark : null;
}
async function readHyperliquidClearinghouse(fetcher, network, address2, opts = {}) {
  return parseClearinghouse(await hyperliquidInfo(fetcher, network, { type: "clearinghouseState", user: address2.toLowerCase() }, opts));
}
async function readHyperliquidAccountMode(fetcher, network, address2, opts = {}) {
  const body = await hyperliquidInfo(fetcher, network, { type: "userAbstraction", user: address2.toLowerCase() }, opts);
  if (typeof body !== "string" || body === "")
    throw new HyperliquidReadError("Unexpected userAbstraction shape");
  return body;
}
var HYPERLIQUID_STANDARD_MODES = ["default", "disabled"];
var HYPERLIQUID_UNIFIED_MODE = "unifiedAccount";
var HYPERLIQUID_USDC_TOKEN = 0;
function unifiedDec(value, what) {
  const scaled2 = dec(value);
  if (scaled2 === null)
    throw new HyperliquidReadError(`Unexpected ${what}`);
  return scaled2;
}
function unifiedCollateralBalance(balances, token = HYPERLIQUID_USDC_TOKEN) {
  const found = balances.filter((b) => b.token === token);
  if (found.length > 1)
    throw new HyperliquidReadError("Unexpected spotClearinghouseState (token listed twice)");
  const entry = found[0];
  if (!entry)
    return { token, coin: null, total: "0", hold: "0", free: "0" };
  const total = unifiedDec(entry.total, "spotClearinghouseState total");
  const hold = unifiedDec(entry.hold, "spotClearinghouseState hold");
  if (total < 0n || hold < 0n)
    throw new HyperliquidReadError("Unexpected spotClearinghouseState (negative balance)");
  const free = total - hold;
  return { token, coin: entry.coin, total: entry.total, hold: entry.hold, free: formatDec(free > 0n ? free : 0n) };
}
function unifiedAccountRatio(dexes, balances) {
  const byToken = new Map;
  for (const dex of dexes) {
    if (!Number.isSafeInteger(dex.collateralToken) || dex.collateralToken < 0)
      throw new HyperliquidReadError("Unexpected dex collateral token");
    const row = byToken.get(dex.collateralToken) ?? { dexes: [], cross: 0n, isolated: 0n };
    row.dexes.push(dex.dex);
    const cross = unifiedDec(dex.crossMaintenanceMarginUsed, "crossMaintenanceMarginUsed");
    if (cross < 0n)
      throw new HyperliquidReadError("Unexpected crossMaintenanceMarginUsed");
    row.cross += cross;
    for (const position of dex.positions) {
      if (position.leverage.type !== "isolated")
        continue;
      const margin = unifiedDec(position.marginUsed, "position marginUsed");
      if (margin < 0n)
        throw new HyperliquidReadError("Unexpected position marginUsed");
      row.isolated += margin;
    }
    byToken.set(dex.collateralToken, row);
  }
  const collateral = [];
  let worst = null;
  let noEquity = false;
  for (const [token, row] of [...byToken].sort((a, b) => a[0] - b[0])) {
    const balance = unifiedCollateralBalance(balances, token);
    const available = unifiedDec(balance.total, "spotClearinghouseState total") - row.isolated;
    let ratio = 0;
    if (row.cross > 0n) {
      if (available <= 0n) {
        ratio = null;
        noEquity = true;
      } else {
        ratio = ratioNumber(row.cross, available);
        if (!worst || row.cross * worst.den > worst.num * available)
          worst = { token, num: row.cross, den: available };
      }
    }
    collateral.push({
      ...balance,
      dexes: row.dexes,
      isolatedMarginUsed: formatDec(row.isolated),
      crossMaintenanceMarginUsed: formatDec(row.cross),
      available: formatDec(available),
      ratio
    });
  }
  if (noEquity)
    return { collateral, ratio: null, token: null, exact: null, noEquity };
  if (!worst)
    return { collateral, ratio: 0, token: null, exact: null, noEquity };
  return {
    collateral,
    ratio: ratioNumber(worst.num, worst.den),
    token: worst.token,
    exact: { num: worst.num, den: worst.den },
    noEquity
  };
}
function unifiedRatioAbove(exact, bps) {
  return exact.num * 10000n > BigInt(bps) * exact.den;
}
function sumDecimals(values, what) {
  return formatDec(values.reduce((sum, value) => sum + unifiedDec(value, what), 0n));
}
var UNIFIED_RANK = { ok: 0, warn: 1, critical: 2 };
function unifiedRiskReport(dexes, balances, thresholds, now, identity = { walletId: "", address: "", network: "mainnet" }) {
  const marked = dexes.filter((d) => d.market !== null);
  const merged = {
    marginSummary: { accountValue: "0", totalMarginUsed: "0" },
    crossMarginSummary: { accountValue: "0", totalMarginUsed: "0" },
    crossMaintenanceMarginUsed: "0",
    withdrawable: "0",
    positions: dexes.flatMap((d) => d.state.positions)
  };
  const marks = {
    universe: marked.flatMap((d) => d.market?.universe ?? []),
    ctxs: marked.flatMap((d) => d.market?.ctxs ?? []),
    marginTables: new Map
  };
  const positions = hyperliquidRiskReport(merged, marks, "default", thresholds, now, identity);
  const figure = unifiedAccountRatio(dexes.map((d) => ({
    dex: d.dex,
    collateralToken: d.collateralToken,
    crossMaintenanceMarginUsed: d.state.crossMaintenanceMarginUsed,
    positions: d.state.positions
  })), balances);
  const drivers = [...positions.drivers];
  let level = positions.level;
  let nearestMargin = null;
  const t = thresholds;
  if (figure.noEquity) {
    drivers.push({
      kind: "margin",
      level: "critical",
      marginRatio: null,
      threshold: t.criticalMarginRatioBps / 1e4,
      reason: "no equity"
    });
    level = "critical";
  } else if (figure.exact && figure.ratio !== null) {
    const marginLevel = unifiedRatioAbove(figure.exact, t.criticalMarginRatioBps) ? "critical" : unifiedRatioAbove(figure.exact, t.warnMarginRatioBps) ? "warn" : "ok";
    if (marginLevel === "ok") {
      nearestMargin = {
        kind: "margin",
        level: "ok",
        marginRatio: figure.ratio,
        threshold: t.warnMarginRatioBps / 1e4
      };
    } else {
      drivers.push({
        kind: "margin",
        level: marginLevel,
        marginRatio: figure.ratio,
        threshold: (marginLevel === "critical" ? t.criticalMarginRatioBps : t.warnMarginRatioBps) / 1e4
      });
      if (UNIFIED_RANK[marginLevel] > UNIFIED_RANK[level])
        level = marginLevel;
    }
  }
  drivers.sort((a, b) => UNIFIED_RANK[b.level] - UNIFIED_RANK[a.level]);
  let closest = null;
  if (level === "ok") {
    const position = positions.closest;
    closest = position ?? nearestMargin;
    if (position && nearestMargin && unifiedHeadroom(nearestMargin) < unifiedHeadroom(position))
      closest = nearestMargin;
  }
  const usdc = figure.collateral.find((row) => row.token === HYPERLIQUID_USDC_TOKEN);
  const balance = usdc ?? unifiedCollateralBalance(balances, HYPERLIQUID_USDC_TOKEN);
  const usdcDexes = dexes.filter((d) => d.collateralToken === HYPERLIQUID_USDC_TOKEN);
  const account = {
    accountValueUsd: balance.total,
    marginUsedUsd: sumDecimals(usdcDexes.flatMap((d) => d.state.positions.map((p) => p.marginUsed)), "position marginUsed"),
    crossAccountValueUsd: usdc?.available ?? balance.total,
    freeMarginUsd: balance.free,
    withdrawableUsd: balance.free,
    crossMaintenanceMarginUsedUsd: usdc?.crossMaintenanceMarginUsed ?? "0",
    marginRatio: figure.ratio,
    unrealizedPnlUsd: positions.account?.unrealizedPnlUsd ?? "0",
    positionCount: positions.positions.length,
    mode: HYPERLIQUID_UNIFIED_MODE,
    level
  };
  return {
    ...positions,
    mode: HYPERLIQUID_UNIFIED_MODE,
    level,
    reason: null,
    drivers,
    closest,
    account,
    unified: {
      ratio: figure.ratio,
      ratioToken: figure.token,
      collateral: figure.collateral,
      dexes: dexes.map((d) => d.dex)
    }
  };
}
function unifiedHeadroom(driver) {
  const threshold = driver.threshold ?? 0;
  if (driver.kind === "margin")
    return 1 - (driver.marginRatio ?? 0) / threshold;
  return (driver.liquidationDistance ?? 0) / threshold - 1;
}
function parseUnifiedSpotBalances(body) {
  const bad = (what) => new HyperliquidReadError(`Unexpected spotClearinghouseState shape (${what})`);
  if (!isRecord3(body) || !Array.isArray(body.balances))
    throw bad("balances");
  return body.balances.map((entry) => {
    if (!isRecord3(entry) || typeof entry.coin !== "string" || entry.coin === "")
      throw bad("entry");
    if (!isDecString(entry.total) || !isDecString(entry.hold))
      throw bad("entry amount");
    if (entry.token !== undefined && (!Number.isSafeInteger(entry.token) || entry.token < 0))
      throw bad("entry token");
    if (entry.coin === "USDC" && entry.token !== HYPERLIQUID_USDC_TOKEN)
      throw bad("USDC token index");
    return {
      coin: entry.coin,
      ...entry.token !== undefined ? { token: entry.token } : {},
      total: entry.total,
      hold: entry.hold
    };
  });
}
async function readHyperliquidSpotBalances(fetcher, network, address2, opts = {}) {
  return parseUnifiedSpotBalances(await hyperliquidInfo(fetcher, network, { type: "spotClearinghouseState", user: address2.toLowerCase() }, opts));
}
async function readHyperliquidDexCollaterals(fetcher, network, opts = {}) {
  const [dexs, metas] = await Promise.all([
    hyperliquidInfo(fetcher, network, { type: "perpDexs" }, opts),
    hyperliquidInfo(fetcher, network, { type: "allPerpMetas" }, opts)
  ]);
  const bad = (what) => new HyperliquidReadError(`Unexpected dex metadata (${what})`);
  if (!Array.isArray(dexs) || dexs[0] !== null)
    throw bad("perpDexs shape");
  const names = dexs.flatMap((dex, index) => {
    if (dex === null && index === 0)
      return [];
    if (!isRecord3(dex) || typeof dex.name !== "string" || !/^[A-Za-z0-9]{1,16}$/.test(dex.name))
      throw bad("perpDexs entry");
    return [dex.name];
  });
  if (!Array.isArray(metas) || metas.length !== names.length + 1)
    throw bad("list snapshot mismatch");
  return ["", ...names].map((name, index) => {
    const entry = metas[index];
    const meta = Array.isArray(entry) ? entry[0] : entry;
    if (!isRecord3(meta) || !Number.isSafeInteger(meta.collateralToken) || meta.collateralToken < 0 || !Array.isArray(meta.universe))
      throw bad("missing collateral metadata");
    if (name !== "" && !meta.universe.every((asset) => isRecord3(asset) && typeof asset.name === "string" && asset.name.startsWith(`${name}:`)))
      throw bad("ordering mismatch");
    return { name, index, collateralToken: meta.collateralToken };
  });
}
async function readHyperliquidDexClearinghouse(fetcher, network, address2, dex, opts = {}) {
  return parseClearinghouse(await hyperliquidInfo(fetcher, network, { type: "clearinghouseState", user: address2.toLowerCase(), dex }, opts));
}
async function readHyperliquidDexMarkets(fetcher, network, dex, opts = {}) {
  const body = await hyperliquidInfo(fetcher, network, { type: "metaAndAssetCtxs", dex }, opts);
  if (!Array.isArray(body) || body.length !== 2)
    throw new HyperliquidReadError("Unexpected metaAndAssetCtxs shape");
  const [meta, ctxs] = body;
  if (!isRecord3(meta) || !Array.isArray(meta.universe) || !Array.isArray(ctxs) || meta.universe.length !== ctxs.length)
    throw new HyperliquidReadError("Unexpected metaAndAssetCtxs shape");
  return { universe: meta.universe, ctxs };
}
function parseClearinghouse(body) {
  const bad = (what) => new HyperliquidReadError(`Unexpected clearinghouseState shape (${what})`);
  if (!isRecord3(body))
    throw bad("not an object");
  const summary = (value, name) => {
    if (!isRecord3(value) || !isDecString(value.accountValue) || !isDecString(value.totalMarginUsed))
      throw bad(name);
    return { accountValue: value.accountValue, totalMarginUsed: value.totalMarginUsed };
  };
  const marginSummary = summary(body.marginSummary, "marginSummary");
  const crossMarginSummary = summary(body.crossMarginSummary, "crossMarginSummary");
  if (!isDecString(body.crossMaintenanceMarginUsed))
    throw bad("crossMaintenanceMarginUsed");
  if (!isDecString(body.withdrawable))
    throw bad("withdrawable");
  if (!Array.isArray(body.assetPositions))
    throw bad("assetPositions");
  const positions = body.assetPositions.map((entry) => {
    const p = isRecord3(entry) ? entry.position : undefined;
    if (!isRecord3(p) || typeof p.coin !== "string" || p.coin === "")
      throw bad("position");
    for (const field of ["szi", "entryPx", "positionValue", "unrealizedPnl", "returnOnEquity", "marginUsed"])
      if (!isDecString(p[field]))
        throw bad(`position ${field}`);
    const leverage = p.leverage;
    if (!isRecord3(leverage) || typeof leverage.type !== "string" || typeof leverage.value !== "number")
      throw bad("position leverage");
    if (p.liquidationPx !== null && p.liquidationPx !== undefined && !isDecString(p.liquidationPx))
      throw bad("position liquidationPx");
    const funding = p.cumFunding;
    if (!isRecord3(funding) || !isDecString(funding.sinceOpen))
      throw bad("position cumFunding");
    return {
      coin: p.coin,
      szi: p.szi,
      entryPx: p.entryPx,
      positionValue: p.positionValue,
      unrealizedPnl: p.unrealizedPnl,
      returnOnEquity: p.returnOnEquity,
      leverage: { type: leverage.type, value: leverage.value },
      liquidationPx: p.liquidationPx ?? null,
      marginUsed: p.marginUsed,
      cumFunding: { sinceOpen: funding.sinceOpen }
    };
  });
  return {
    marginSummary,
    crossMarginSummary,
    crossMaintenanceMarginUsed: body.crossMaintenanceMarginUsed,
    withdrawable: body.withdrawable,
    positions
  };
}
var PERPS_RISK_NOTE = "Phase 1 has no server-side monitor: nothing warns you unless you poll this or run candle perps watch.";
var RANK = { ok: 0, warn: 1, critical: 2 };
function worse(a, b) {
  return RANK[a] >= RANK[b] ? a : b;
}
function hyperliquidRiskReport(state, market, mode, thresholds, now, identity = { walletId: "", address: "", network: "mainnet" }) {
  const base = {
    schema: "candle.perps.risk/1",
    walletId: identity.walletId,
    address: identity.address,
    network: identity.network,
    mode,
    readAt: new Date(now).toISOString(),
    thresholds,
    note: PERPS_RISK_NOTE
  };
  if (!HYPERLIQUID_STANDARD_MODES.includes(mode)) {
    return {
      ...base,
      level: "unknown",
      reason: "PERPS_ACCOUNT_MODE",
      drivers: [],
      closest: null,
      account: null,
      positions: []
    };
  }
  const ch = isParsedClearinghouse(state) ? state : parseClearinghouse(state);
  if (!market || !Array.isArray(market.universe) || !Array.isArray(market.ctxs))
    throw new HyperliquidReadError("Unexpected metaAndAssetCtxs shape");
  const markets = market;
  const t = thresholds;
  const drivers = [];
  const nearest = [];
  let level = "ok";
  let unrealized = 0n;
  const positions = ch.positions.map((p) => {
    const szi = dec(p.szi);
    unrealized += dec(p.unrealizedPnl);
    const markPx = hyperliquidMark(markets, p.coin);
    const distance = markPx !== null && p.liquidationPx !== null ? distanceParts(markPx, p.liquidationPx) : null;
    let rowLevel = "none";
    if (distance) {
      rowLevel = fracLess(distance.num, distance.den, t.criticalDistanceBps) ? "critical" : fracLess(distance.num, distance.den, t.warnDistanceBps) ? "warn" : "ok";
    }
    const liquidationDistance = distance ? ratioNumber(distance.num, distance.den) : null;
    if (markPx === null) {
      drivers.push({
        kind: "position",
        coin: p.coin,
        level: "warn",
        liquidationDistance: null,
        threshold: null,
        reason: "unmarked"
      });
      level = worse(level, "warn");
    } else if (rowLevel === "warn" || rowLevel === "critical") {
      drivers.push({
        kind: "position",
        coin: p.coin,
        level: rowLevel,
        liquidationDistance,
        threshold: (rowLevel === "critical" ? t.criticalDistanceBps : t.warnDistanceBps) / 1e4
      });
      level = worse(level, rowLevel);
    } else if (rowLevel === "ok" && liquidationDistance !== null) {
      nearest.push({
        driver: {
          kind: "position",
          coin: p.coin,
          level: "ok",
          liquidationDistance,
          threshold: t.warnDistanceBps / 1e4
        },
        headroom: liquidationDistance / (t.warnDistanceBps / 1e4) - 1
      });
    }
    return {
      coin: p.coin,
      side: szi < 0n ? "short" : "long",
      size: p.szi.replace(/^-/, ""),
      entryPx: p.entryPx,
      markPx,
      unrealizedPnlUsd: p.unrealizedPnl,
      returnOnEquity: p.returnOnEquity,
      leverage: { value: p.leverage.value, type: p.leverage.type },
      liquidationPx: p.liquidationPx,
      liquidationDistance,
      fundingSinceOpenUsd: p.cumFunding.sinceOpen,
      marginUsedUsd: p.marginUsed,
      positionValueUsd: p.positionValue,
      level: rowLevel
    };
  });
  const maint = dec(ch.crossMaintenanceMarginUsed);
  const crossValue = dec(ch.crossMarginSummary.accountValue);
  let marginRatio = 0;
  if (positions.length > 0 && maint > 0n) {
    if (crossValue <= 0n) {
      marginRatio = null;
      drivers.push({
        kind: "margin",
        level: "critical",
        marginRatio: null,
        threshold: t.criticalMarginRatioBps / 1e4,
        reason: "no equity"
      });
      level = "critical";
    } else {
      marginRatio = ratioNumber(maint, crossValue);
      const marginLevel = fracGreater(maint, crossValue, t.criticalMarginRatioBps) ? "critical" : fracGreater(maint, crossValue, t.warnMarginRatioBps) ? "warn" : "ok";
      if (marginLevel === "ok") {
        nearest.push({
          driver: { kind: "margin", level: "ok", marginRatio, threshold: t.warnMarginRatioBps / 1e4 },
          headroom: 1 - marginRatio / (t.warnMarginRatioBps / 1e4)
        });
      } else {
        drivers.push({
          kind: "margin",
          level: marginLevel,
          marginRatio,
          threshold: (marginLevel === "critical" ? t.criticalMarginRatioBps : t.warnMarginRatioBps) / 1e4
        });
        level = worse(level, marginLevel);
      }
    }
  }
  drivers.sort((a, b) => RANK[b.level] - RANK[a.level]);
  nearest.sort((a, b) => a.headroom - b.headroom);
  const accountValue = dec(ch.marginSummary.accountValue);
  const marginUsed = dec(ch.marginSummary.totalMarginUsed);
  const free = accountValue - marginUsed;
  const account = {
    accountValueUsd: ch.marginSummary.accountValue,
    marginUsedUsd: ch.marginSummary.totalMarginUsed,
    crossAccountValueUsd: ch.crossMarginSummary.accountValue,
    freeMarginUsd: formatDec(free > 0n ? free : 0n),
    withdrawableUsd: ch.withdrawable,
    crossMaintenanceMarginUsedUsd: ch.crossMaintenanceMarginUsed,
    marginRatio,
    unrealizedPnlUsd: formatDec(unrealized),
    positionCount: positions.length,
    mode,
    level
  };
  return {
    ...base,
    level,
    reason: null,
    drivers,
    closest: level === "ok" ? nearest[0]?.driver ?? null : null,
    account,
    positions
  };
}
function unknownRiskReport(identity, thresholds, reason, now, mode = null) {
  return {
    schema: "candle.perps.risk/1",
    ...identity,
    mode,
    readAt: new Date(now).toISOString(),
    level: "unknown",
    reason,
    drivers: [],
    closest: null,
    thresholds,
    account: null,
    positions: [],
    note: PERPS_RISK_NOTE
  };
}
var PERPS_RISK_STALE_MS = 30000;
async function readPerpsRisk(opts) {
  const identity = { walletId: opts.walletId, address: opts.address, network: opts.network };
  const timed = async (read) => {
    const value = await read;
    return { value, at: opts.now() };
  };
  const [state, market, mode] = await Promise.all([
    timed(readHyperliquidClearinghouse(opts.fetcher, opts.network, opts.address, opts)),
    timed(readHyperliquidMarketSnapshot(opts.fetcher, opts.network, opts)),
    opts.mode !== undefined ? Promise.resolve({ value: opts.mode, at: Number.NaN }) : timed(readHyperliquidAccountMode(opts.fetcher, opts.network, opts.address, opts))
  ]);
  const times = [state.at, market.at, mode.at].filter((at2) => !Number.isNaN(at2));
  const earliest = Math.min(...times);
  if (Math.max(...times) - earliest > PERPS_RISK_STALE_MS)
    return unknownRiskReport(identity, opts.thresholds, "PERPS_READ_STALE", earliest, mode.value);
  if (mode.value === HYPERLIQUID_UNIFIED_MODE)
    return readUnifiedPerpsRisk(opts, { state: state.value, market: market.value, mode: mode.value }, times);
  return hyperliquidRiskReport(state.value, market.value, mode.value, opts.thresholds, earliest, identity);
}
async function readUnifiedPerpsRisk(opts, main, mainTimes) {
  const identity = { walletId: opts.walletId, address: opts.address, network: opts.network };
  const timed = async (read, times2) => {
    const value = await read;
    times2.push(opts.now());
    return value;
  };
  const times = [...mainTimes];
  const [balances, collaterals] = await Promise.all([
    timed(readHyperliquidSpotBalances(opts.fetcher, opts.network, opts.address, opts), times),
    opts.dexCollaterals !== undefined ? opts.dexCollaterals : timed(readHyperliquidDexCollaterals(opts.fetcher, opts.network, opts), times)
  ]);
  const dexes = await Promise.all(collaterals.map(async (dex) => {
    if (dex.name === "")
      return { dex: "", collateralToken: dex.collateralToken, state: main.state, market: main.market };
    const state = await timed(readHyperliquidDexClearinghouse(opts.fetcher, opts.network, opts.address, dex.name, opts), times);
    const market = state.positions.length > 0 ? await timed(readHyperliquidDexMarkets(opts.fetcher, opts.network, dex.name, opts), times) : null;
    return { dex: dex.name, collateralToken: dex.collateralToken, state, market };
  }));
  const earliest = Math.min(...times);
  if (Math.max(...times) - earliest > PERPS_RISK_STALE_MS)
    return unknownRiskReport(identity, opts.thresholds, "PERPS_READ_STALE", earliest, main.mode);
  return unifiedRiskReport(dexes, balances, opts.thresholds, earliest, identity);
}
function perpsRiskExitCode(level) {
  return level === "ok" ? 0 : level === "warn" ? 10 : level === "critical" ? 11 : 1;
}
var PERPS_FILLS_RESPONSE_CAP = 2000;
var PERPS_FUNDING_RESPONSE_CAP = 500;
var PERPS_RECENT_MAX_MS = 30 * 24 * 60 * 60 * 1000;
function isMainPerpCoin(coin) {
  return typeof coin === "string" && coin !== "" && !coin.includes(":") && !coin.includes("/") && !coin.startsWith("@");
}
async function readPerpsRecent(fetcher, network, address2, window, opts = {}) {
  const user = address2.toLowerCase();
  const [fills, funding] = await Promise.all([
    hyperliquidInfo(fetcher, network, { type: "userFillsByTime", user, startTime: window.startTime, endTime: window.endTime }, opts),
    hyperliquidInfo(fetcher, network, { type: "userFunding", user, startTime: window.startTime, endTime: window.endTime }, opts)
  ]);
  return summarizePerpsRecent(fills, funding, window);
}
function summarizePerpsRecent(fills, funding, window) {
  if (!Array.isArray(fills))
    throw new HyperliquidReadError("Unexpected userFillsByTime shape");
  if (!Array.isArray(funding))
    throw new HyperliquidReadError("Unexpected userFunding shape");
  let realized = 0n;
  let fees = 0n;
  let paid = 0n;
  let fillCount = 0;
  let fundingCount = 0;
  for (const row of fills) {
    if (!isRecord3(row))
      throw new HyperliquidReadError("Unexpected fill row");
    if (!isMainPerpCoin(row.coin))
      continue;
    const closed = dec(row.closedPnl);
    const fee = dec(row.fee);
    if (closed === null || fee === null)
      throw new HyperliquidReadError("Unexpected fill amount");
    realized += closed;
    fees += fee;
    fillCount++;
  }
  for (const row of funding) {
    const delta = isRecord3(row) ? row.delta : undefined;
    if (!isRecord3(delta))
      throw new HyperliquidReadError("Unexpected funding row");
    if (delta.type !== "funding" || !isMainPerpCoin(delta.coin))
      continue;
    const usdc = dec(delta.usdc);
    if (usdc === null)
      throw new HyperliquidReadError("Unexpected funding amount");
    paid += usdc;
    fundingCount++;
  }
  return {
    startTime: window.startTime,
    endTime: window.endTime,
    realizedPnlUsd: formatDec(realized),
    feesUsd: formatDec(fees),
    fundingUsd: formatDec(paid),
    fills: fillCount,
    fundingPayments: fundingCount,
    truncated: fills.length >= PERPS_FILLS_RESPONSE_CAP || funding.length >= PERPS_FUNDING_RESPONSE_CAP
  };
}
function perpsAccountReport(report, recent) {
  const { mode: _mode, level: _level, ...line } = report.account ?? {};
  return {
    schema: "candle.perps.account/1",
    walletId: report.walletId,
    address: report.address,
    network: report.network,
    mode: report.mode,
    readAt: report.readAt,
    ...line,
    recent,
    risk: { level: report.level, reason: report.reason, drivers: report.drivers },
    ...report.unified ? { unified: report.unified } : {}
  };
}
function perpsRiskClears(report, leaving) {
  const t = report.thresholds;
  const account = report.account;
  if (!account)
    return false;
  const distanceBps = (leaving === "warn" ? t.warnDistanceBps : t.criticalDistanceBps) + t.clearBandBps;
  const ratioBps = (leaving === "warn" ? t.warnMarginRatioBps : t.criticalMarginRatioBps) - t.clearBandBps;
  for (const p of report.positions) {
    if (p.markPx === null) {
      if (leaving === "warn")
        return false;
      continue;
    }
    if (p.liquidationPx === null)
      continue;
    const d = distanceParts(p.markPx, p.liquidationPx);
    if (d && fracLess(d.num, d.den, distanceBps))
      return false;
  }
  const maint = dec(account.crossMaintenanceMarginUsedUsd);
  if (report.positions.length > 0 && maint > 0n) {
    const crossValue = dec(account.crossAccountValueUsd);
    if (crossValue <= 0n)
      return false;
    if (fracGreater(maint, crossValue, ratioBps))
      return false;
  }
  return true;
}
function perpsRiskStep(previous, report) {
  const rule = report.level;
  if (rule === "unknown" || previous === "unknown")
    return rule;
  if (RANK[rule] >= RANK[previous])
    return rule;
  if (rule === "ok" && perpsRiskClears(report, "warn"))
    return "ok";
  if (previous === "critical" && perpsRiskClears(report, "critical"))
    return "warn";
  return previous;
}
var PERPS_WATCH_DEFAULT_INTERVAL_MS = 1e4;
var PERPS_WATCH_MAX_INTERVAL_MS = 300000;
var PERPS_WATCH_DEFAULT_HEARTBEAT_MS = 60000;
var PERPS_WATCH_REFRESH_MS = 300000;
var HYPERLIQUID_INFO_WEIGHTS = {
  clearinghouseState: 2,
  metaAndAssetCtxs: 20,
  userAbstraction: 20,
  spotClearinghouseState: 2,
  perpDexs: 20,
  allPerpMetas: 20
};
function perpsWatchWeightPerMinute(intervalMs) {
  const polls = 60000 / intervalMs;
  const modeReads = 60000 / PERPS_WATCH_REFRESH_MS;
  return Math.round(polls * (HYPERLIQUID_INFO_WEIGHTS.clearinghouseState + HYPERLIQUID_INFO_WEIGHTS.metaAndAssetCtxs) + modeReads * HYPERLIQUID_INFO_WEIGHTS.userAbstraction);
}
async function watchPerpsRisk(opts) {
  const baseInterval = opts.intervalMs ?? PERPS_WATCH_DEFAULT_INTERVAL_MS;
  const heartbeatMs = opts.heartbeatMs ?? PERPS_WATCH_DEFAULT_HEARTBEAT_MS;
  const identity = { walletId: opts.walletId, address: opts.address, network: opts.network };
  const sleep2 = (ms) => abortableSleep(opts.sleep, ms, opts.signal);
  const info3 = { sleep: opts.sleep };
  let thresholds;
  try {
    thresholds = await opts.thresholds();
  } catch {
    thresholds = { ...HYPERLIQUID_RISK_DEFAULTS, source: "defaults (server did not report)" };
  }
  let thresholdsAt = opts.now();
  let mode;
  let modeAt = Number.NEGATIVE_INFINITY;
  let dexCollaterals;
  let level = "unknown";
  let lastGoodAt = null;
  let staleReported = false;
  let interval = baseInterval;
  let lastHeartbeat = opts.now();
  let established = false;
  await opts.onEvent({
    event: "start",
    ...identity,
    at: new Date(opts.now()).toISOString(),
    intervalSeconds: baseInterval / 1000,
    heartbeatSeconds: heartbeatMs / 1000,
    thresholds,
    weightPerMinute: perpsWatchWeightPerMinute(baseInterval)
  });
  while (!opts.signal?.aborted) {
    if (opts.now() - thresholdsAt >= PERPS_WATCH_REFRESH_MS) {
      thresholdsAt = opts.now();
      try {
        thresholds = await opts.thresholds();
      } catch {}
    }
    let report = null;
    try {
      if (mode === undefined || opts.now() - modeAt >= PERPS_WATCH_REFRESH_MS) {
        mode = await readHyperliquidAccountMode(opts.fetcher, opts.network, opts.address, info3);
        modeAt = opts.now();
        if (mode === HYPERLIQUID_UNIFIED_MODE)
          dexCollaterals = await readHyperliquidDexCollaterals(opts.fetcher, opts.network, info3);
      }
      report = await readPerpsRisk({
        ...identity,
        fetcher: opts.fetcher,
        thresholds,
        now: opts.now,
        mode,
        ...dexCollaterals ? { dexCollaterals } : {},
        ...info3
      });
      interval = baseInterval;
    } catch (error) {
      const rateLimited2 = error instanceof HyperliquidReadError && error.rateLimited;
      if (rateLimited2)
        interval = Math.min(interval * 2, PERPS_WATCH_MAX_INTERVAL_MS);
      await opts.onEvent({
        event: "error",
        at: new Date(opts.now()).toISOString(),
        code: error instanceof HyperliquidReadError ? error.code : "PERPS_READ_FAILED",
        message: error instanceof Error ? error.message : "Hyperliquid read failed",
        nextPollSeconds: interval / 1000
      });
      if (level !== "unknown" && !staleReported && lastGoodAt !== null && opts.now() - lastGoodAt > PERPS_RISK_STALE_MS) {
        const previous = level;
        level = "unknown";
        staleReported = true;
        const stale = unknownRiskReport(identity, thresholds, "PERPS_READ_STALE", opts.now(), mode ?? null);
        await opts.onEvent({ ...stale, event: "level", level, ruleLevel: "unknown", previous });
        if (opts.onceLevelChange && established)
          return { level };
      }
    }
    if (report) {
      const previous = level;
      const next = perpsRiskStep(previous, report);
      if (report.level !== "unknown") {
        lastGoodAt = opts.now();
        staleReported = false;
      }
      if (next !== previous) {
        level = next;
        const cleared = next === "ok" && (previous === "warn" || previous === "critical");
        await opts.onEvent({
          ...report,
          event: "level",
          level: next,
          ruleLevel: report.level,
          previous,
          ...cleared ? { cleared: true } : {}
        });
        if (opts.onceLevelChange && established)
          return { level };
        if (next !== "unknown")
          established = true;
      } else if (next !== "unknown") {
        established = true;
      }
      if (heartbeatMs > 0 && opts.now() - lastHeartbeat >= heartbeatMs) {
        lastHeartbeat = opts.now();
        await opts.onEvent({ ...report, event: "heartbeat", level, ruleLevel: report.level });
      }
    }
    if (opts.signal?.aborted)
      break;
    await sleep2(interval);
  }
  return { level };
}
function abortableSleep(sleep2, ms, signal) {
  if (!signal)
    return sleep2(ms);
  if (signal.aborted)
    return Promise.resolve();
  return new Promise((resolve3) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve3();
    };
    signal.addEventListener("abort", done);
    sleep2(ms).then(done, done);
  });
}
var PERPS_PORTFOLIO_MAX_ACCOUNTS = 100;
var PORTFOLIO_READS_IN_FLIGHT = 8;
async function perpsPortfolioSection(fetcher, network, wallets, opts = {}) {
  const now = opts.now ?? Date.now;
  const considered = wallets.slice(0, PERPS_PORTFOLIO_MAX_ACCOUNTS);
  const unread = wallets.slice(PERPS_PORTFOLIO_MAX_ACCOUNTS).map((w) => ({ ...w, reason: `past the ${PERPS_PORTFOLIO_MAX_ACCOUNTS}-address cap` }));
  let markets = { universe: [], ctxs: [], marginTables: new Map };
  if (considered.length > 0) {
    try {
      markets = await readHyperliquidMarketSnapshot(fetcher, network, opts);
    } catch (error) {
      return { read: false, reason: error instanceof Error ? error.message : "Hyperliquid market read failed" };
    }
  }
  const thresholds = { ...HYPERLIQUID_RISK_DEFAULTS, source: "defaults" };
  const results = new Array(considered.length).fill(null);
  const failures = new Array(considered.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < considered.length) {
      const at2 = next++;
      const wallet = considered[at2];
      try {
        const state = await readHyperliquidClearinghouse(fetcher, network, wallet.address, opts);
        const report = hyperliquidRiskReport(state, markets, "default", thresholds, now());
        results[at2] = {
          address: wallet.address,
          ...wallet.label !== undefined ? { label: wallet.label } : {},
          ...wallet.walletId !== undefined ? { walletId: wallet.walletId } : {},
          accountValueUsd: report.account?.accountValueUsd ?? "0",
          unrealizedPnlUsd: report.account?.unrealizedPnlUsd ?? "0",
          positionCount: report.positions.length,
          level: report.level
        };
      } catch (error) {
        failures[at2] = error instanceof Error ? error.message : "read failed";
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PORTFOLIO_READS_IN_FLIGHT, considered.length) }, worker));
  const accounts = [];
  let empty = 0;
  let value = 0n;
  let pnl = 0n;
  considered.forEach((wallet, at2) => {
    const result = results[at2];
    if (!result) {
      unread.push({ ...wallet, reason: failures[at2] ?? "read failed" });
      return;
    }
    if (result.positionCount === 0 && dec(result.accountValueUsd) === 0n) {
      empty++;
      return;
    }
    accounts.push(result);
    value += dec(result.accountValueUsd);
    pnl += dec(result.unrealizedPnlUsd);
  });
  return {
    read: true,
    network,
    accounts,
    subtotal: { accountValueUsd: formatDec(value), unrealizedPnlUsd: formatDec(pnl) },
    empty,
    unread,
    thresholds: "defaults"
  };
}
var SCALE = 18;
var ONE2 = 10n ** BigInt(SCALE);
var DEC_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/;
var LOOSE_DEC_RE = /^-?[0-9]+(\.[0-9]{1,18})?$/;
function isDecString(value) {
  return typeof value === "string" && (DEC_RE.test(value) || LOOSE_DEC_RE.test(value));
}
function dec(value) {
  if (!isDecString(value))
    return null;
  const negative = value.startsWith("-");
  const [whole = "0", fraction = ""] = value.replace(/^-/, "").split(".");
  const scaled2 = BigInt(whole) * ONE2 + BigInt(fraction.padEnd(SCALE, "0"));
  return negative ? -scaled2 : scaled2;
}
function formatDec(value) {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / ONE2;
  const fraction = (abs % ONE2).toString().padStart(SCALE, "0").replace(/0+$/, "");
  const text = fraction ? `${whole}.${fraction}` : `${whole}`;
  return negative && text !== "0" ? `-${text}` : text;
}
function distanceParts(markPx, liquidationPx) {
  const mark = dec(markPx);
  const liq = dec(liquidationPx);
  if (mark === null || liq === null || mark <= 0n)
    return null;
  const diff = mark - liq;
  return { num: diff < 0n ? -diff : diff, den: mark };
}
function fracLess(num, den, bps) {
  return num * 10000n < BigInt(bps) * den;
}
function fracGreater(num, den, bps) {
  return num * 10000n > BigInt(bps) * den;
}
function ratioNumber(num, den) {
  const micro = num * 1000000000000n / den;
  return Number(micro) / 1000000000000;
}
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isParsedClearinghouse(value) {
  return isRecord3(value) && Array.isArray(value.positions) && !("assetPositions" in value);
}

// src/hyperliquid-withdraw.ts
var CANDLE_PERPS_WITHDRAW_PINS = {
  token: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054",
  destinationDex: "",
  depositories: ["0x66cf0aace1b4e562593bec10ec7868fba9932224"],
  amountForm: "fixed6"
};
var ZERO = "0x0000000000000000000000000000000000000000";
var EVM_ADDRESS_RE2 = /^0x[0-9a-fA-F]{40}$/;
var BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
var RELAY_NONCE_MAPPING_TYPES = {
  NonceMapping: [
    { name: "chainId", type: "string" },
    { name: "wallet", type: "address" },
    { name: "depositor", type: "address" },
    { name: "id", type: "bytes32" },
    { name: "nonce", type: "uint256" }
  ]
};
var HYPERLIQUID_SEND_ASSET_TYPES = {
  "HyperliquidTransaction:SendAsset": [
    { name: "hyperliquidChain", type: "string" },
    { name: "destination", type: "string" },
    { name: "sourceDex", type: "string" },
    { name: "destinationDex", type: "string" },
    { name: "token", type: "string" },
    { name: "amount", type: "string" },
    { name: "fromSubAccount", type: "string" },
    { name: "nonce", type: "uint64" }
  ]
};
var SEND_ASSET_KEYS = HYPERLIQUID_SEND_ASSET_TYPES["HyperliquidTransaction:SendAsset"].map((field) => field.name);
var REQUEST_AMOUNT_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/;
var CANONICAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]{0,5}[1-9])?$/;
var FIXED6_RE = /^(0|[1-9][0-9]*)\.[0-9]{6}$/;
function parseWithdrawAmount(value) {
  if (!REQUEST_AMOUNT_RE.test(value))
    return null;
  const [whole = "0", frac = ""] = value.split(".");
  const micros = BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, "0"));
  return micros > 0n ? micros : null;
}
function parseSendAssetAmount(value, form) {
  if (typeof value !== "string" || !(form === "canonical" ? CANONICAL_RE : FIXED6_RE).test(value))
    return null;
  const [whole = "0", frac = ""] = value.split(".");
  if (frac.length > 6)
    return null;
  return BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, "0"));
}
function isObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exactKeys2(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function sameEvm(a, b) {
  return typeof a === "string" && EVM_ADDRESS_RE2.test(a) && a.toLowerCase() === b.toLowerCase();
}
function typesMatch(types, expected) {
  if (!isObject3(types) || !exactKeys2(types, Object.keys(expected)))
    return false;
  return Object.entries(expected).every(([key, want]) => {
    const fields = types[key];
    return Array.isArray(fields) && fields.length === want.length && fields.every((field, i) => isObject3(field) && exactKeys2(field, ["name", "type"]) && field.name === want[i]?.name && field.type === want[i]?.type);
  });
}
function domainMatches(domain, expected) {
  return isObject3(domain) && exactKeys2(domain, ["name", "version", "chainId", "verifyingContract"]) && domain.name === expected.name && domain.version === expected.version && domain.chainId === expected.chainId && typeof domain.verifyingContract === "string" && domain.verifyingContract.toLowerCase() === ZERO;
}
function verifyWithdrawMapping(build, expect) {
  const refuse = (reason) => ({ ok: false, reason });
  if (expect.pins === null)
    return refuse("no withdrawal pins are set");
  if (build.id !== expect.id)
    return refuse("the build names another withdrawal id");
  if (!sameEvm(build.from?.address, expect.account))
    return refuse("the build withdraws from another account");
  if (build.to?.chain !== expect.to)
    return refuse(`the build lands on ${String(build.to?.chain)}, not ${expect.to}`);
  const destination = build.to.address;
  const own = expect.ownDestinations.some((address2) => address2.startsWith("0x") ? sameEvm(destination, address2) : destination === address2);
  if (!own)
    return refuse("the build lands on a wallet that is not this key's own");
  if (parseWithdrawAmount(build.amountUsdc) !== expect.amountMicros)
    return refuse("the build is for another amount");
  const typed = build.typedData;
  if (!isObject3(typed) || typed.primary_type !== "NonceMapping")
    return refuse("the typed data is not a NonceMapping");
  if (!domainMatches(typed.domain, { name: "RelayNonceMapping", version: "2", chainId: 1 }))
    return refuse("the NonceMapping domain is not Relay's");
  if (!typesMatch(typed.types, RELAY_NONCE_MAPPING_TYPES))
    return refuse("the NonceMapping type list differs");
  const message = typed.message;
  if (!isObject3(message) || !exactKeys2(message, ["chainId", "wallet", "depositor", "id", "nonce"]))
    return refuse("the NonceMapping message has other fields");
  if (message.chainId !== "hyperliquid")
    return refuse("the NonceMapping names another chain");
  if (!sameEvm(message.wallet, expect.account))
    return refuse("the NonceMapping wallet is not this key's account");
  if (!sameEvm(message.depositor, expect.account))
    return refuse("the NonceMapping depositor is not this key's account");
  if (typeof build.relayOrderId !== "string" || !BYTES32_RE.test(build.relayOrderId))
    return refuse("the build has no Relay order id");
  if (typeof message.id !== "string" || !BYTES32_RE.test(message.id) || message.id !== build.relayOrderId)
    return refuse("the NonceMapping names another Relay order");
  if (message.nonce !== build.nonce || !Number.isSafeInteger(build.nonce) || build.nonce <= 0)
    return refuse("the NonceMapping nonce is not the build's");
  return { ok: true };
}
function verifyWithdrawSendAsset(authorization, expect) {
  const refuse = (reason) => ({ ok: false, reason });
  const pins = expect.pins;
  if (pins === null)
    return refuse("no withdrawal pins are set");
  const typed = authorization.typedData;
  if (!isObject3(typed) || typed.primary_type !== "HyperliquidTransaction:SendAsset")
    return refuse("the typed data is not a SendAsset");
  if (!domainMatches(typed.domain, { name: "HyperliquidSignTransaction", version: "1", chainId: 42161 }))
    return refuse("the SendAsset domain is not Hyperliquid's user-signed domain");
  if (!typesMatch(typed.types, HYPERLIQUID_SEND_ASSET_TYPES))
    return refuse("the SendAsset type list differs");
  const m = typed.message;
  if (!isObject3(m) || !exactKeys2(m, SEND_ASSET_KEYS))
    return refuse("the SendAsset message has other fields");
  if (m.hyperliquidChain !== "Mainnet")
    return refuse("the SendAsset is not on Mainnet");
  if (m.nonce !== expect.mappingNonce || authorization.nonce !== expect.mappingNonce)
    return refuse("the SendAsset nonce is not the NonceMapping's");
  if (parseSendAssetAmount(m.amount, pins.amountForm) !== expect.amountMicros)
    return refuse("the SendAsset amount is not the amount asked for");
  if (m.fromSubAccount !== "")
    return refuse("the SendAsset moves from a sub-account");
  if (m.sourceDex !== "")
    return refuse("the SendAsset moves from another dex");
  if (m.token !== pins.token)
    return refuse("the SendAsset moves another token");
  if (m.destinationDex !== pins.destinationDex)
    return refuse("the SendAsset names another destination dex");
  if (typeof m.destination !== "string" || !pins.depositories.includes(m.destination.toLowerCase()))
    return refuse("the SendAsset destination is not a Relay depository on the allow-list");
  const action = authorization.action;
  if (!isObject3(action) || !exactKeys2(action, ["type", "signatureChainId", ...SEND_ASSET_KEYS]))
    return refuse("the action has other fields");
  if (action.type !== "sendAsset" || action.signatureChainId !== "0xa4b1")
    return refuse("the action is not a sendAsset");
  for (const key of SEND_ASSET_KEYS) {
    if (action[key] !== m[key])
      return refuse(`the action's ${key} differs from what is signed`);
  }
  return { ok: true };
}

// src/internal/rpc-endpoint.ts
function describeRpcEndpoint(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "<unparseable rpc endpoint>";
  }
}

// src/launch-definition.ts
var LAUNCH_DEFINITION = {
  version: 1,
  wallet: {
    embeddedNames: [
      "embedded",
      "main"
    ],
    help: "The paying wallet: a TEE wallet name, or embedded (main) for the account's embedded wallet."
  },
  quoteDecimals: {
    sol: 9,
    usdc: 6,
    cndl: 6,
    eth: 18,
    usdg: 6
  },
  quoteSelection: {
    flag: "--quote",
    key: "quote",
    checkKey: "check",
    checkHelp: "Read launch paths and quote admission without uploading, building, signing or sending. No name, image or launch id is needed. Pass check or dryRun, never both. Admission is separate from executionEnabled; a successful check does not enable a new quote.",
    value: "<symbol|address>",
    help: "Select a quote by featured symbol or token address. With --check, show admission checks, curve figures, graduation raise and issuer disclosure. New quotes require server launch support; --quote-asset remains supported for fixed pairs.",
    fixedPairs: [
      {
        id: "sol",
        address: "So11111111111111111111111111111111111111112",
        chain: "solana"
      },
      {
        id: "usdc",
        address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        chain: "solana"
      },
      {
        id: "cndl",
        address: "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL",
        chain: "solana"
      },
      {
        id: "eth",
        address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
        chain: "hood"
      },
      {
        id: "usdg",
        address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
        chain: "hood"
      }
    ]
  },
  quoteChains: {
    sol: "solana",
    usdc: "solana",
    cndl: "solana",
    eth: "hood",
    usdg: "hood"
  },
  defaultQuote: {
    solana: "sol",
    hood: "eth"
  },
  buyLimits: {
    defaults: {
      sol: {
        env: "DEV_BUY_MAX_LAMPORTS",
        raw: "500000000",
        unit: "lamports"
      },
      usdc: {
        env: "DEV_BUY_MAX_USDC_RAW",
        raw: "500000000",
        unit: "USDC raw units"
      },
      cndl: {
        env: "DEV_BUY_MAX_CNDL_RAW",
        raw: "2000000000000",
        unit: "CNDL raw units"
      },
      eth: {
        env: "DEV_BUY_MAX_WEI",
        raw: "20000000000000000",
        unit: "wei"
      }
    },
    thresholdBps: 1000,
    presetThresholds: {
      "exp-a": {
        sol: "5000000000",
        cndl: "330000000000"
      },
      "exp-b": {
        sol: "5000000000",
        cndl: "330000000000"
      },
      "exp-c": {
        sol: "5000000000",
        cndl: "330000000000"
      }
    }
  },
  hoodGen2: {
    curveFeeBps: 100,
    maxCreatorFeeBps: 9999,
    maxTeamBps: 500
  },
  surfacesIntro: [
    "CLI: scripts and terminals. Agents always pass --json.",
    "MCP: chat agents (Claude, the connector). The same launch fields and results as the CLI's --json.",
    "SDK: code that embeds Candle."
  ],
  fields: [
    {
      key: "wallet",
      type: "string",
      help: "The paying wallet: a TEE wallet name, or embedded (main) for the account's embedded wallet.",
      required: true,
      surfaces: {
        cli: {
          flag: "--wallet",
          value: "<tee>|embedded"
        },
        mcp: {
          key: "wallet"
        },
        sdk: {
          key: "wallet"
        }
      }
    },
    {
      key: "clientLaunchId",
      type: "string",
      help: "An idempotency key of at most 128 characters; reuse it to recover the same launch.",
      range: {
        min: "1",
        max: "128",
        unit: "characters"
      },
      surfaces: {
        cli: {
          flag: "--client-trade-id",
          value: "<id>"
        },
        mcp: {
          key: "clientLaunchId"
        },
        sdk: {
          key: "clientLaunchId"
        }
      }
    },
    {
      key: "name",
      type: "string",
      help: "The token's name, at most 32 UTF-8 bytes.",
      required: true,
      range: {
        min: "1",
        max: "32",
        unit: "UTF-8 bytes"
      },
      surfaces: {
        cli: {
          flag: "--name",
          value: "<name>"
        },
        mcp: {
          key: "name"
        },
        sdk: {
          key: "name"
        }
      }
    },
    {
      key: "symbol",
      type: "string",
      help: "The token's ticker, at most 10 UTF-8 bytes.",
      required: true,
      range: {
        min: "1",
        max: "10",
        unit: "UTF-8 bytes"
      },
      surfaces: {
        cli: {
          flag: "--symbol",
          value: "<symbol>"
        },
        mcp: {
          key: "symbol"
        },
        sdk: {
          key: "symbol"
        }
      }
    },
    {
      key: "imageUrl",
      type: "url",
      help: "The roughly square token image at an https URL; --image <path> uploads a local file instead.",
      required: true,
      surfaces: {
        cli: {
          flag: "--image-url",
          value: "<https-url>"
        },
        mcp: {
          key: "imageUrl"
        },
        sdk: {
          key: "imageUrl"
        }
      }
    },
    {
      key: "bannerUrl",
      type: "url",
      help: "A wide banner at an https URL or a local file; uploads are public and permanent.",
      surfaces: {
        cli: {
          flag: "--banner",
          value: "<file|URL>"
        },
        mcp: {
          key: "bannerUrl"
        },
        sdk: {
          key: "bannerUrl"
        }
      }
    },
    {
      key: "description",
      type: "string",
      help: "The token's description, safe for on-chain JSON.",
      surfaces: {
        cli: {
          flag: "--description",
          value: "<text>"
        },
        mcp: {
          key: "description"
        },
        sdk: {
          key: "description"
        }
      }
    },
    {
      key: "socials.website",
      type: "url",
      help: "The token's website link as an absolute http(s) URL.",
      surfaces: {
        cli: {
          flag: "--website",
          value: "<url>"
        },
        mcp: {
          key: "socials.website"
        },
        sdk: {
          key: "socials.website"
        }
      }
    },
    {
      key: "socials.twitter",
      type: "url",
      help: "The token's X link as an absolute http(s) URL.",
      surfaces: {
        cli: {
          flag: "--x",
          value: "<url>"
        },
        mcp: {
          key: "socials.twitter"
        },
        sdk: {
          key: "socials.twitter"
        }
      }
    },
    {
      key: "socials.telegram",
      type: "url",
      help: "The token's telegram link as an absolute http(s) URL.",
      surfaces: {
        cli: {
          flag: "--telegram",
          value: "<url>"
        },
        mcp: {
          key: "socials.telegram"
        },
        sdk: {
          key: "socials.telegram"
        }
      }
    },
    {
      key: "socials.discord",
      type: "url",
      help: "The token's discord link as an absolute http(s) URL.",
      surfaces: {
        cli: {
          flag: "--discord",
          value: "<url>"
        },
        mcp: {
          key: "socials.discord"
        },
        sdk: {
          key: "socials.discord"
        }
      }
    },
    {
      key: "chain",
      type: "enum",
      values: [
        "solana",
        "hood"
      ],
      default: "solana",
      help: "The launch chain, inferred from the wallet, quote asset and dex version on the CLI.",
      surfaces: {
        cli: {
          derived: "wallet, --quote-asset and --dex-version"
        },
        mcp: {
          key: "chain"
        },
        sdk: {
          key: "chain"
        }
      }
    },
    {
      key: "quoteAsset",
      type: "enum",
      help: "The quote asset: sol, usdc or cndl on Solana; eth or usdg on Hood (defaults sol and eth).",
      values: [
        "sol",
        "usdc",
        "cndl",
        "eth",
        "usdg"
      ],
      surfaces: {
        cli: {
          flag: "--quote-asset",
          value: "sol|usdc|cndl|eth|usdg"
        },
        mcp: {
          key: "quoteAsset"
        },
        sdk: {
          key: "quoteAsset"
        }
      }
    },
    {
      key: "mode",
      type: "enum",
      help: "The curve mode: open or exclusive; exp-a, exp-b, exp-c and exp-custom are Solana sol/cndl only.",
      values: [
        "open",
        "exclusive",
        "exp-a",
        "exp-b",
        "exp-c",
        "exp-custom"
      ],
      default: "open",
      surfaces: {
        cli: {
          flag: "--mode",
          value: "<mode>"
        },
        mcp: {
          key: "mode"
        },
        sdk: {
          key: "mode"
        }
      }
    },
    {
      key: "curve.virtualQuote",
      type: "decimal",
      help: "exp-custom's virtual quote, in whole quote units: 1 to 100 SOL or 66000 to 6600000 CNDL; requires --curve-g.",
      modes: [
        "exp-custom"
      ],
      chains: [
        "solana"
      ],
      requires: [
        "curve.threshold"
      ],
      range: {
        unit: "whole quote units",
        byQuote: {
          sol: {
            min: "1",
            max: "100"
          },
          cndl: {
            min: "66000",
            max: "6600000"
          }
        }
      },
      surfaces: {
        cli: {
          flag: "--curve-v",
          value: "<V>"
        },
        mcp: {
          key: "curve.virtualQuote"
        },
        sdk: {
          key: "curve.virtualQuote"
        }
      }
    },
    {
      key: "curve.threshold",
      type: "decimal",
      help: "exp-custom's graduation threshold, in whole quote units: 1 to 250 SOL or 66000 to 16500000 CNDL; requires --curve-v.",
      modes: [
        "exp-custom"
      ],
      chains: [
        "solana"
      ],
      requires: [
        "curve.virtualQuote"
      ],
      range: {
        unit: "whole quote units",
        byQuote: {
          sol: {
            min: "1",
            max: "250"
          },
          cndl: {
            min: "66000",
            max: "16500000"
          }
        }
      },
      surfaces: {
        cli: {
          flag: "--curve-g",
          value: "<G>"
        },
        mcp: {
          key: "curve.threshold"
        },
        sdk: {
          key: "curve.threshold"
        }
      }
    },
    {
      key: "creatorFeeBps",
      type: "integer",
      help: "Extra creator fee in bps: on Solana exp- modes, 0, 100 or 200 on the curve and pool; on Hood generation 2, a whole number from 0 to the factory's maxCreatorFeeBps, with curve fee + creatorFeeBps + snipeFeeStartBps under 10000.",
      wireType: "number | null",
      valuesByChain: {
        solana: [
          0,
          100,
          200
        ]
      },
      range: {
        min: "0",
        max: "9999",
        unit: "bps"
      },
      default: 0,
      surfaces: {
        cli: {
          flag: "--creator-fee-bps",
          value: "<bps>"
        },
        mcp: {
          key: "creatorFeeBps"
        },
        sdk: {
          key: "creatorFeeBps"
        }
      }
    },
    {
      key: "stakerAllocationBps",
      type: "integer",
      help: "The staker allocation, 50 to 1000 bps; defaults to 50, or 500 on exp- curves.",
      range: {
        min: "50",
        max: "1000",
        unit: "bps"
      },
      default: 50,
      surfaces: {
        cli: {
          flag: "--staker-allocation-bps",
          value: "<bps>"
        },
        mcp: {
          key: "stakerAllocationBps"
        },
        sdk: {
          key: "stakerAllocationBps"
        }
      }
    },
    {
      key: "poolFee.tier",
      type: "enum",
      help: "Solana's graduated pool fee: 25, 50 or 100 bps (default 50), or the ending rate with --pool-fee-from.",
      values: [
        25,
        50,
        100
      ],
      default: 50,
      chains: [
        "solana"
      ],
      surfaces: {
        cli: {
          flag: "--pool-fee",
          value: "25|50|100"
        },
        mcp: {
          key: "poolFee.tier"
        },
        sdk: {
          key: "poolFee.tier"
        }
      }
    },
    {
      key: "poolFee.startBps",
      type: "integer",
      help: "The falling pool fee's starting rate, at most 2500 bps; requires --pool-fee and --pool-fee-minutes.",
      range: {
        min: "25",
        max: "2500",
        unit: "bps"
      },
      chains: [
        "solana"
      ],
      requires: [
        "poolFee.tier",
        "poolFee.minutes"
      ],
      surfaces: {
        cli: {
          flag: "--pool-fee-from",
          value: "<bps>"
        },
        mcp: {
          key: "poolFee.startBps"
        },
        sdk: {
          key: "poolFee.startBps"
        }
      }
    },
    {
      key: "poolFee.minutes",
      type: "decimal",
      help: "The pool fee's fall time, at most 30 minutes; requires --pool-fee and --pool-fee-from.",
      wireType: "number",
      range: {
        min: "0.006666666666666667",
        max: "30",
        unit: "minutes"
      },
      chains: [
        "solana"
      ],
      requires: [
        "poolFee.tier",
        "poolFee.startBps"
      ],
      surfaces: {
        cli: {
          flag: "--pool-fee-minutes",
          value: "<min>"
        },
        mcp: {
          key: "poolFee.minutes"
        },
        sdk: {
          key: "poolFee.minutes"
        }
      }
    },
    {
      key: "poolFee.endBps",
      type: "enum",
      values: [
        25,
        50,
        100
      ],
      chains: [
        "solana"
      ],
      help: "The falling fee's ending rate, taken from --pool-fee.",
      surfaces: {
        cli: {
          derived: "--pool-fee with --pool-fee-from"
        },
        mcp: {
          key: "poolFee.endBps"
        },
        sdk: {
          key: "poolFee.endBps"
        }
      }
    },
    {
      key: "poolOpen",
      type: "enum",
      help: "Solana preset pools: curve_price opens at the curve's last price and burns the rest; omitted uses curve_price when allocations fit graduation.maxStakerCarveBps, otherwise legacy; explicit curve_price above that limit is refused.",
      values: [
        "legacy",
        "curve_price"
      ],
      chains: [
        "solana"
      ],
      surfaces: {
        cli: {
          flag: "--pool-open",
          value: "legacy|curve_price"
        },
        mcp: {
          key: "poolOpen"
        },
        sdk: {
          key: "poolOpen"
        }
      }
    },
    {
      key: "expPoolShape",
      type: "enum",
      help: "Solana exp- pools: floor by default, or full_range to open across the whole price range.",
      values: [
        "floor",
        "full_range"
      ],
      default: "floor",
      chains: [
        "solana"
      ],
      surfaces: {
        cli: {
          flag: "--exp-pool-shape",
          value: "floor|full_range"
        },
        mcp: {
          key: "expPoolShape"
        },
        sdk: {
          key: "expPoolShape"
        }
      }
    },
    {
      key: "dexVersion",
      type: "enum",
      help: "Hood only, required there: the Uniswap version the curve graduates to.",
      values: [
        "v3",
        "v4"
      ],
      chains: [
        "hood"
      ],
      surfaces: {
        cli: {
          flag: "--dex-version",
          value: "v3|v4"
        },
        mcp: {
          key: "dexVersion"
        },
        sdk: {
          key: "dexVersion"
        }
      }
    },
    {
      key: "visibility",
      type: "enum",
      help: "The token's visibility: production, test, local or hidden; test keys require test or hidden.",
      values: [
        "production",
        "test",
        "local",
        "hidden"
      ],
      default: "production",
      surfaces: {
        cli: {
          flag: "--visibility",
          value: "production|test|local|hidden"
        },
        mcp: {
          key: "visibility"
        },
        sdk: {
          key: "visibility"
        }
      }
    },
    {
      key: "feeWallet",
      type: "string",
      help: "The launch fee wallet: on Solana, an on-curve wallet or a Squads v4 vault earning curve and pool fees (defaults to the launching wallet; an embedded launch earns to its embedded wallet); on Hood generation 2, a non-zero 0x EOA or Safe earning the extra creator fee (send creatorFeeBps above 0 unless it is the creator).",
      surfaces: {
        cli: {
          flag: "--fee-wallet",
          value: "<address>"
        },
        mcp: {
          key: "feeWallet"
        },
        sdk: {
          key: "feeWallet"
        }
      }
    },
    {
      key: "feeWalletMultisig.address",
      type: "string",
      help: "The Squads v4 multisig behind an off-curve --fee-wallet vault; takes --fee-wallet-multisig-vault-index.",
      chains: [
        "solana"
      ],
      requires: [
        "feeWallet"
      ],
      surfaces: {
        cli: {
          flag: "--fee-wallet-multisig",
          value: "<address>"
        },
        mcp: {
          key: "feeWalletMultisig.address"
        },
        sdk: {
          key: "feeWalletMultisig.address"
        }
      }
    },
    {
      key: "feeWalletMultisig.vaultIndex",
      type: "integer",
      help: "The Squads vault index, 0 to 255, that with the multisig derives an off-curve --fee-wallet.",
      chains: [
        "solana"
      ],
      range: {
        min: "0",
        max: "255",
        unit: "vault index"
      },
      requires: [
        "feeWalletMultisig.address"
      ],
      surfaces: {
        cli: {
          flag: "--fee-wallet-multisig-vault-index",
          value: "<n>"
        },
        mcp: {
          key: "feeWalletMultisig.vaultIndex"
        },
        sdk: {
          key: "feeWalletMultisig.vaultIndex"
        }
      }
    },
    {
      key: "buy",
      type: "decimal",
      help: "An optional first buy in whole quote units; zero or empty means no buy, and the server applies dev-buy ceilings.",
      default: "0",
      range: {
        min: "0",
        unit: "whole quote units"
      },
      more: "Default raw caps (apps/api/src/lib/headless-validation.ts): DEV_BUY_MAX_LAMPORTS=500000000, DEV_BUY_MAX_USDC_RAW=500000000, DEV_BUY_MAX_CNDL_RAW=2000000000000, DEV_BUY_MAX_WEI=20000000000000000. On exp- curves the lower of the quote cap and 10% of G applies.",
      surfaces: {
        cli: {
          flag: "--buy",
          value: "<amount>"
        },
        mcp: {
          key: "buy"
        },
        sdk: {
          key: "buy"
        }
      }
    },
    {
      key: "launchRules.openDelaySecs",
      type: "duration",
      help: "Launch rules (Solana; Hood generation 2): how long after the launch buys open, at most 7 days (604800 seconds); before then only the launching wallet may buy. The CLI takes a duration (90m, 6h, 2d, or seconds); the request field is whole seconds.",
      wireType: "number",
      range: {
        min: "0",
        max: "604800",
        unit: "seconds"
      },
      surfaces: {
        cli: {
          flag: "--open-in",
          value: "<duration>"
        },
        mcp: {
          key: "launchRules.openDelaySecs"
        },
        sdk: {
          key: "launchRules.openDelaySecs"
        }
      }
    },
    {
      key: "launchRules.maxBuyPerWalletRaw",
      type: "decimal",
      help: "The most quote one wallet may spend on the curve during --cap-window, curve fee included and Candle's fee not; needs --cap-window. The CLI takes whole quote units; the request field is raw units as a decimal string (fits u64 on Solana, uint256 on Hood).",
      wireType: "string | number",
      range: {
        unit: "whole quote units"
      },
      requires: [
        "launchRules.capWindowSecs"
      ],
      surfaces: {
        cli: {
          flag: "--max-buy-per-wallet",
          value: "<amount>"
        },
        mcp: {
          key: "launchRules.maxBuyPerWalletRaw"
        },
        sdk: {
          key: "launchRules.maxBuyPerWalletRaw"
        }
      }
    },
    {
      key: "launchRules.capWindowSecs",
      type: "duration",
      help: "How long the per-wallet cap holds, counted from the open: 1 second to 24 hours (86400 seconds); needs --max-buy-per-wallet.",
      wireType: "number",
      range: {
        min: "1",
        max: "86400",
        unit: "seconds"
      },
      requires: [
        "launchRules.maxBuyPerWalletRaw"
      ],
      surfaces: {
        cli: {
          flag: "--cap-window",
          value: "<duration>"
        },
        mcp: {
          key: "launchRules.capWindowSecs"
        },
        sdk: {
          key: "launchRules.capWindowSecs"
        }
      }
    },
    {
      key: "launchRules.allowlist",
      type: "file",
      help: "Only these wallets may buy during --allowlist-window: 1 to 4,096 distinct Solana addresses, or on Hood generation 2 1 to 10,000 distinct non-zero 0x EVM addresses; needs --allowlist-window. The CLI reads a file, one address per line or comma separated; the request field is the list.",
      wireType: "string[]",
      range: {
        min: "1",
        max: "4096",
        unit: "wallets",
        byChain: {
          solana: {
            min: "1",
            max: "4096"
          },
          hood: {
            min: "1",
            max: "10000"
          }
        }
      },
      requires: [
        "launchRules.allowlistWindowSecs"
      ],
      surfaces: {
        cli: {
          flag: "--allowlist",
          value: "<path>"
        },
        mcp: {
          key: "launchRules.allowlist"
        },
        sdk: {
          key: "launchRules.allowlist"
        }
      }
    },
    {
      key: "launchRules.allowlistWindowSecs",
      type: "duration",
      help: "How long the allowlist phase holds, counted from the open: 1 second to 24 hours (86400 seconds); needs --allowlist.",
      wireType: "number",
      range: {
        min: "1",
        max: "86400",
        unit: "seconds"
      },
      requires: [
        "launchRules.allowlist"
      ],
      surfaces: {
        cli: {
          flag: "--allowlist-window",
          value: "<duration>"
        },
        mcp: {
          key: "launchRules.allowlistWindowSecs"
        },
        sdk: {
          key: "launchRules.allowlistWindowSecs"
        }
      }
    },
    {
      key: "launchRules.devBuyMaxRaw",
      type: "decimal",
      help: "The most the launching wallet may buy before the open, only with --open-in above 0: at least the launch's own buy (and at most the dev-buy ceiling on Solana, where it defaults to the buy and counts toward the per-wallet cap after the open). The CLI takes whole quote units; the request field is raw units as a decimal string.",
      wireType: "string | number",
      range: {
        unit: "whole quote units"
      },
      requires: [
        "launchRules.openDelaySecs"
      ],
      surfaces: {
        cli: {
          flag: "--dev-buy-max",
          value: "<amount>"
        },
        mcp: {
          key: "launchRules.devBuyMaxRaw"
        },
        sdk: {
          key: "launchRules.devBuyMaxRaw"
        }
      }
    },
    {
      key: "launchRules.snipeFeeStartBps",
      type: "integer",
      help: "Hood generation 2 only: starting sniper fee on buys, 0 to 2500 bps; needs --snipe-fee-decay above 0 when non-zero, and curve fee + creatorFeeBps + snipeFeeStartBps must stay under 10000.",
      wireType: "number | null",
      range: {
        min: "0",
        max: "2500",
        unit: "bps"
      },
      chains: [
        "hood"
      ],
      surfaces: {
        cli: {
          flag: "--snipe-fee-start-bps",
          value: "<bps>"
        },
        mcp: {
          key: "launchRules.snipeFeeStartBps"
        },
        sdk: {
          key: "launchRules.snipeFeeStartBps"
        }
      }
    },
    {
      key: "launchRules.snipeFeeDecaySecs",
      type: "duration",
      help: "Hood generation 2 only: how long the sniper fee decays from snipeFeeStartBps to 0 after the open, 0 to 600 seconds (or a duration such as 2m or 10m); must be above 0 when snipeFeeStartBps is above 0.",
      wireType: "number | null",
      range: {
        min: "0",
        max: "600",
        unit: "seconds"
      },
      chains: [
        "hood"
      ],
      surfaces: {
        cli: {
          flag: "--snipe-fee-decay",
          value: "<duration>"
        },
        mcp: {
          key: "launchRules.snipeFeeDecaySecs"
        },
        sdk: {
          key: "launchRules.snipeFeeDecaySecs"
        }
      }
    },
    {
      key: "snipeExempt",
      type: "string",
      help: "Hood generation 2 only: up to 32 distinct non-zero 0x EVM bundle wallets exempt from the sniper fee. Comma-separated on the CLI; an array on MCP and the SDK.",
      wireType: "string[]",
      range: {
        min: "0",
        max: "32",
        unit: "wallets"
      },
      chains: [
        "hood"
      ],
      surfaces: {
        cli: {
          flag: "--snipe-exempt",
          value: "<0x,...>"
        },
        mcp: {
          key: "snipeExempt"
        },
        sdk: {
          key: "snipeExempt"
        }
      }
    },
    {
      key: "teamAllocation.recipient",
      type: "string",
      help: "Hood generation 2 only: the non-zero 0x EVM recipient of the team vesting escrow; takes --team-percent, --team-cliff-days and optional --team-vesting-days.",
      chains: [
        "hood"
      ],
      requires: [
        "teamAllocation.percent",
        "teamAllocation.cliffDays"
      ],
      surfaces: {
        cli: {
          flag: "--team-recipient",
          value: "<0x-address>"
        },
        mcp: {
          key: "teamAllocation.recipient"
        },
        sdk: {
          key: "teamAllocation.recipient"
        }
      }
    },
    {
      key: "teamAllocation.percent",
      type: "decimal",
      help: "Hood generation 2 only: team supply share above 0 and at most 5%, with at most two decimals; takes --team-recipient and --team-cliff-days.",
      wireType: "number",
      range: {
        min: "0.01",
        max: "5",
        unit: "percent"
      },
      chains: [
        "hood"
      ],
      requires: [
        "teamAllocation.recipient",
        "teamAllocation.cliffDays"
      ],
      surfaces: {
        cli: {
          flag: "--team-percent",
          value: "<percent>"
        },
        mcp: {
          key: "teamAllocation.percent"
        },
        sdk: {
          key: "teamAllocation.percent"
        }
      }
    },
    {
      key: "teamAllocation.cliffDays",
      type: "integer",
      help: "Hood generation 2 only: whole days before team vesting begins, 30 to 3650; required with --team-recipient and --team-percent.",
      wireType: "number",
      range: {
        min: "30",
        max: "3650",
        unit: "days"
      },
      chains: [
        "hood"
      ],
      requires: [
        "teamAllocation.recipient",
        "teamAllocation.percent"
      ],
      surfaces: {
        cli: {
          flag: "--team-cliff-days",
          value: "<days>"
        },
        mcp: {
          key: "teamAllocation.cliffDays"
        },
        sdk: {
          key: "teamAllocation.cliffDays"
        }
      }
    },
    {
      key: "teamAllocation.vestingDays",
      type: "integer",
      help: "Hood generation 2 only: whole days of linear team vesting after the cliff, 0 to 3650 (defaults to 0, unlocking at the cliff).",
      wireType: "number | null",
      range: {
        min: "0",
        max: "3650",
        unit: "days"
      },
      default: 0,
      chains: [
        "hood"
      ],
      requires: [
        "teamAllocation.recipient",
        "teamAllocation.percent",
        "teamAllocation.cliffDays"
      ],
      surfaces: {
        cli: {
          flag: "--team-vesting-days",
          value: "<days>"
        },
        mcp: {
          key: "teamAllocation.vestingDays"
        },
        sdk: {
          key: "teamAllocation.vestingDays"
        }
      }
    },
    {
      key: "dryRun",
      type: "boolean",
      help: "Print the launch preview without building, signing or recording a launch; local image uploads still become public and permanent.",
      default: false,
      surfaces: {
        cli: {
          flag: "--dry-run"
        },
        mcp: {
          key: "dryRun"
        },
        sdk: {
          key: "dryRun"
        }
      }
    },
    {
      key: "hide",
      type: "boolean",
      help: "Keep this launch and its dev buy out of the public activity stream. Candle drops its name, agent mark and stream entries for the launch, but the creator wallet is public on chain and can be traced to its owner. Not the same as visibility hidden, which hides the token. Sent only when set; the API confirms it, and a response without that confirmation is refused.",
      default: false,
      surfaces: {
        cli: {
          flag: "--hide"
        },
        mcp: {
          key: "hide"
        },
        sdk: {
          key: "hide"
        }
      }
    }
  ]
};

// src/launch-preflight.ts
class LaunchCheckError extends Error {
  code;
  field;
  constructor(code, message, field) {
    super(message);
    this.code = code;
    this.field = field;
  }
}
function fixedLaunchQuote(input) {
  if (input.quote === undefined)
    return input.quoteAsset;
  if (typeof input.quote !== "string" || !input.quote.trim() || input.quote.trim().length > 120)
    throw new LaunchCheckError("VALIDATION_FAILED", "quote needs a symbol or token address.", "quote");
  if (input.quoteAsset !== undefined)
    throw new LaunchCheckError("VALIDATION_FAILED", "Pass quote or quoteAsset, never both.", "quote");
  const value = input.quote.trim();
  const pair = LAUNCH_DEFINITION.quoteSelection.fixedPairs.find((p) => p.id === value.toLowerCase() || p.address === value || p.chain === "hood" && p.address.toLowerCase() === value.toLowerCase());
  if (!pair)
    throw new LaunchCheckError("QUOTE_LAUNCH_UNAVAILABLE", "New-quote execution is unavailable. Use check: true for admission and economics only.", "quote");
  if (input.chain !== undefined && input.chain !== pair.chain)
    throw new LaunchCheckError("CHAIN_MISMATCH", "The quote disagrees with the launch chain.", "quote");
  return pair.id;
}
function launchCheckPath(input) {
  if (input.dryRun)
    throw new LaunchCheckError("VALIDATION_FAILED", "Pass check or dryRun, never both.", "check");
  if (input.quote !== undefined && input.quoteAsset !== undefined)
    throw new LaunchCheckError("VALIDATION_FAILED", "Pass quote or quoteAsset, never both.", "quote");
  const query3 = new URLSearchParams;
  if (input.quote !== undefined) {
    if (typeof input.quote !== "string" || !input.quote.trim() || input.quote.trim().length > 120)
      throw new LaunchCheckError("VALIDATION_FAILED", "quote needs a symbol or token address.", "quote");
    query3.set("quote", input.quote.trim());
    for (const key of ["chain", "mode", "stakerAllocationBps", "dexVersion"])
      if (input[key] !== undefined)
        query3.set(key, String(input[key]));
  }
  return `/api/v1/launch/preflight${query3.size ? `?${query3}` : ""}`;
}
function object2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
var positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
var raw = (value) => typeof value === "string" && /^\d+$/.test(value);
function readLaunchCheck(value, input) {
  const fail = (message) => {
    throw new LaunchCheckError("QUOTE_CHECK_UNAVAILABLE", message);
  };
  if (!object2(value) || value.success !== true || !object2(value.key) || !object2(value.switches) || !Array.isArray(value.wallets))
    return fail("The server returned an invalid launch preflight.");
  const { key, switches } = value;
  if (typeof key.keyPrefix !== "string" || typeof key.tier !== "string" || !Array.isArray(key.scopes) || !key.scopes.every((s) => typeof s === "string") || typeof key.selfLaunch !== "boolean" || !["allowed", "denied"].includes(String(key.embeddedWalletPermission)) || typeof switches.agentTrading !== "boolean")
    return fail("The server returned incomplete launch permissions.");
  for (const wallet of value.wallets)
    if (!object2(wallet) || ["id", "address", "chain"].some((k) => typeof wallet[k] !== "string") || !(wallet.label === null || typeof wallet.label === "string") || typeof wallet.allowLaunch !== "boolean" || typeof wallet.active !== "boolean")
      return fail("The server returned an invalid launch wallet.");
  if (value.embedded !== undefined) {
    if (!object2(value.embedded))
      return fail("The server returned invalid embedded wallets.");
    for (const chain2 of ["solana", "evm"]) {
      const wallet = value.embedded[chain2];
      if (wallet != null && (!object2(wallet) || typeof wallet.address !== "string" || wallet.delegated !== undefined && typeof wallet.delegated !== "boolean"))
        return fail("The server returned an invalid embedded wallet.");
    }
  }
  const q = value.quote;
  if (input.quote !== undefined) {
    if (!object2(q) || q.requested !== input.quote.trim() || typeof q.ok !== "boolean" || typeof q.executionEnabled !== "boolean" || !(q.disclosure === null || typeof q.disclosure === "string") || !Array.isArray(q.checks) || q.checks.length === 0 || q.checks.some((c) => !object2(c) || typeof c.check !== "string" || typeof c.message !== "string" || !["pass", "skip", "refuse"].includes(String(c.status)) || c.code !== undefined && typeof c.code !== "string") || q.chain !== undefined && q.chain !== "solana" && q.chain !== "hood" || ["address", "symbol"].some((k) => q[k] !== undefined && typeof q[k] !== "string") || q.decimals !== undefined && (!Number.isInteger(q.decimals) || Number(q.decimals) < 0 || Number(q.decimals) > 255) || q.classification !== undefined && !["ordinary", "featured", "trusted", "stock"].includes(String(q.classification)))
      return fail("The server did not return a valid check for the requested quote.");
    const e = q.economics;
    if (e !== undefined && (!object2(e) || !["fixed", "derived"].includes(String(e.kind)) || typeof e.economicsDigest !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(e.economicsDigest) || !raw(e.thresholdRaw) || !positive(e.startFdv) || !positive(e.bondingFdv) || !object2(e.curve) || !Object.values(e.curve).every(raw) || e.priceUsd !== undefined && !positive(e.priceUsd) || e.raiseUsd !== undefined && !positive(e.raiseUsd)))
      return fail("The server returned invalid quote economics.");
    const refused = q.checks.some((c) => c.status === "refuse");
    if (q.ok && (!e || !q.chain || !q.address || q.decimals === undefined || refused) || !q.ok && !refused)
      return fail("The server returned contradictory quote admission.");
    if (input.chain && q.chain && input.chain !== q.chain)
      throw new LaunchCheckError("CHAIN_MISMATCH", "The checked quote disagrees with the launch chain.");
  }
  const answer = value;
  const chain = input.chain ?? answer.quote?.chain;
  const embeddedOnly = input.wallet !== undefined && LAUNCH_DEFINITION.wallet.embeddedNames.includes(input.wallet);
  const named = input.wallet === undefined || embeddedOnly ? answer.wallets : answer.wallets.filter((w) => w.id === input.wallet || w.address === input.wallet || w.label === input.wallet);
  if (input.wallet !== undefined && !embeddedOnly && named.length !== 1)
    throw new LaunchCheckError("TEE_WALLET_REQUIRED", "Name exactly one bound TEE wallet by id, address or label.", "wallet");
  const embedded = (chain ? [chain] : ["solana", "hood"]).some((c) => {
    const wallet = c === "solana" ? answer.embedded?.solana : answer.embedded?.evm;
    return wallet != null && wallet.delegated !== false;
  });
  const walletWorks = key.scopes.includes("launch:write") && ((input.wallet === undefined || embeddedOnly) && key.embeddedWalletPermission === "allowed" && embedded || !embeddedOnly && key.selfLaunch === true && named.some((w) => w.active && w.allowLaunch && (!chain || (w.chain === "evm" ? "hood" : w.chain) === chain)));
  return {
    ...answer,
    check: true,
    walletWorks,
    works: walletWorks && (input.quote === undefined || answer.quote?.ok === true)
  };
}

// src/launch-input.ts
function embeddedLaunchWallet(wallet) {
  return wallet === undefined || typeof wallet === "string" && LAUNCH_DEFINITION.wallet.embeddedNames.includes(wallet);
}
function launchInputError(field, message, code = "VALIDATION_FAILED") {
  return new CandleApiError({ status: 400, code, field, message, retryable: false });
}
var solanaCreatorFeeValues = () => {
  const found = LAUNCH_DEFINITION.fields.find((field) => field.key === "creatorFeeBps");
  return found && "valuesByChain" in found && found.valuesByChain?.solana ? found.valuesByChain.solana : [0, 100, 200];
};
var KNOWN_LAUNCH_RULE_KEYS = new Set(LAUNCH_DEFINITION.fields.filter((field) => field.key.startsWith("launchRules.")).map((field) => field.key.slice("launchRules.".length)));
var KNOWN_TEAM_KEYS = new Set(LAUNCH_DEFINITION.fields.filter((field) => field.key.startsWith("teamAllocation.")).map((field) => field.key.slice("teamAllocation.".length)));
function validateStructuredGen2Objects(req) {
  if (req.launchRules !== undefined && req.launchRules !== null) {
    if (typeof req.launchRules !== "object" || Array.isArray(req.launchRules))
      throw launchInputError("launchRules", "launchRules must be an object.");
    for (const [key, value] of Object.entries(req.launchRules)) {
      if (value !== undefined && !KNOWN_LAUNCH_RULE_KEYS.has(key))
        throw launchInputError(`launchRules.${key}`, `launchRules.${key} is not a launch rule.`);
    }
  }
  if (req.teamAllocation !== undefined && req.teamAllocation !== null) {
    if (typeof req.teamAllocation !== "object" || Array.isArray(req.teamAllocation))
      throw launchInputError("teamAllocation", "teamAllocation must be an object.");
    for (const [key, value] of Object.entries(req.teamAllocation)) {
      if (value !== undefined && !KNOWN_TEAM_KEYS.has(key))
        throw launchInputError(`teamAllocation.${key}`, `teamAllocation.${key} is not a teamAllocation field.`);
    }
  }
}
function validateLaunchInput(req) {
  if ("hoodGen2Options" in req && req.hoodGen2Options !== undefined)
    throw launchInputError("hoodGen2Options", "Send Hood generation 2 options as top-level fields (launchRules, snipeExempt, feeWallet, creatorFeeBps, teamAllocation), not hoodGen2Options.");
  validateStructuredGen2Objects(req);
  try {
    fixedLaunchQuote(req);
  } catch (error) {
    if (error instanceof LaunchCheckError)
      throw launchInputError(error.field ?? "quote", error.message, error.code);
    throw error;
  }
  if (req.buy !== undefined && req.buyAmount !== undefined)
    throw launchInputError("buy", "Pass buy or the deprecated buyAmount, never both.");
  if (req.wallet !== undefined && "linkedWalletId" in req)
    throw launchInputError("wallet", "Pass wallet without the legacy linkedWalletId field.");
  if (req.wallet !== undefined && typeof req.wallet !== "string" && (!req.wallet || typeof req.wallet.linkedWalletId !== "string" || !req.wallet.linkedWalletId || typeof req.wallet.privyWalletId !== "string" || !req.wallet.privyWalletId))
    throw launchInputError("wallet", "wallet needs linkedWalletId and privyWalletId.");
  if (req.buy !== undefined && (typeof req.buy !== "string" || req.buy.trim() !== "" && !/^\d+(\.\d+)?$/.test(req.buy)))
    throw launchInputError("buy", "buy must be a non-negative decimal string in whole quote units.");
  const keys = LAUNCH_DEFINITION.fields.filter((field) => field.key.startsWith("socials.")).map((field) => field.key.slice(8));
  if (req.socials !== undefined) {
    if (!req.socials || typeof req.socials !== "object" || Array.isArray(req.socials))
      throw launchInputError("socials", `socials accepts only ${keys.join(", ")}.`);
    for (const [key, value] of Object.entries(req.socials)) {
      if (!keys.includes(key))
        throw launchInputError("socials", `socials accepts only ${keys.join(", ")}.`);
      if (value === undefined)
        continue;
      try {
        if (typeof value !== "string")
          throw new Error;
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol))
          throw new Error;
      } catch {
        throw launchInputError(`socials.${key}`, `${key} must be an http(s) URL.`);
      }
    }
  }
  if (req.quoteAsset !== undefined || req.chain !== undefined || embeddedLaunchWallet(req.wallet))
    launchBody(req);
}
function launchBody(req, chain) {
  const { wallet: _wallet, buy, quote: _quote, hide, ...rest } = req;
  const body = rest;
  if (hideRequested(hide))
    body.hide = true;
  try {
    const quote2 = fixedLaunchQuote({ ...req, chain: chain ?? req.chain });
    if (quote2 !== undefined)
      body.quoteAsset = quote2;
  } catch (error) {
    if (error instanceof LaunchCheckError)
      throw launchInputError(error.field ?? "quote", error.message, error.code);
    throw error;
  }
  if (chain !== undefined)
    body.chain = chain;
  const quote = body.quoteAsset ?? LAUNCH_DEFINITION.defaultQuote[body.chain ?? "solana"];
  const quoteChain = LAUNCH_DEFINITION.quoteChains[quote];
  if (!quoteChain)
    throw launchInputError("quoteAsset", "Unsupported launch quote asset.");
  if (_quote !== undefined && body.chain === undefined)
    body.chain = quoteChain;
  if (body.chain !== undefined && body.chain !== quoteChain)
    throw launchInputError("quoteAsset", "The quote asset disagrees with the launch chain.", "CHAIN_MISMATCH");
  const rules = body.launchRules;
  if (quoteChain === "solana") {
    if ("teamAllocation" in body && body.teamAllocation !== undefined)
      throw launchInputError("teamAllocation", "teamAllocation is only available on Hood launches.");
    if ("snipeExempt" in body && body.snipeExempt !== undefined)
      throw launchInputError("snipeExempt", "snipeExempt is only available on Hood launches.");
    if (rules?.snipeFeeStartBps !== undefined)
      throw launchInputError("launchRules.snipeFeeStartBps", "launchRules.snipeFeeStartBps is only available on Hood launches.");
    if (rules?.snipeFeeDecaySecs !== undefined)
      throw launchInputError("launchRules.snipeFeeDecaySecs", "launchRules.snipeFeeDecaySecs is only available on Hood launches.");
    if (body.creatorFeeBps !== undefined && body.creatorFeeBps !== null && !solanaCreatorFeeValues().includes(body.creatorFeeBps))
      throw launchInputError("creatorFeeBps", "creatorFeeBps must be 0, 100 or 200.");
  } else if (body.creatorFeeBps !== undefined && body.creatorFeeBps !== null) {
    const { curveFeeBps, maxCreatorFeeBps } = LAUNCH_DEFINITION.hoodGen2;
    if (typeof body.creatorFeeBps !== "number" || !Number.isInteger(body.creatorFeeBps) || body.creatorFeeBps < 0 || body.creatorFeeBps > maxCreatorFeeBps) {
      throw launchInputError("creatorFeeBps", `creatorFeeBps must be a whole number from 0 to ${maxCreatorFeeBps}.`);
    }
    const snipeStart = typeof rules?.snipeFeeStartBps === "number" ? rules.snipeFeeStartBps : 0;
    if (curveFeeBps + body.creatorFeeBps + snipeStart >= 1e4)
      throw launchInputError("creatorFeeBps", "the curve fee, creator fee and sniper fee at its peak must total under 100%");
  }
  if (buy === undefined || buy.trim() === "" || /^0+(\.0+)?$/.test(buy))
    return body;
  const decimals = LAUNCH_DEFINITION.quoteDecimals[quote];
  const [whole = "0", fraction = ""] = buy.split(".");
  if (fraction.length > decimals)
    throw launchInputError("buy", `buy allows at most ${decimals} decimals for ${quote}.`);
  const raw2 = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0"));
  if (raw2 === 0n)
    return body;
  if (quoteChain === "solana" && raw2 > BigInt(Number.MAX_SAFE_INTEGER))
    throw launchInputError("buy", "buy exceeds the safe integer range for this quote asset.");
  body.buyAmount = quoteChain === "solana" ? Number(raw2) : String(raw2);
  return body;
}

// src/perps-history.ts
var PERPS_HISTORY_INFO_URLS = {
  mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info"
};
var PERPS_HISTORY_DEFAULT_LIMIT = 100;
var PERPS_HISTORY_MAX_LIMIT = { fills: 2000, funding: 500 };
var PERPS_HISTORY_DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
var PERPS_HISTORY_REQUEST_BUDGET = 10;
var PERPS_HISTORY_FILL_RETENTION = 1e4;
var PERPS_HISTORY_MAX_CURSOR_LENGTH = 200000;
var PERPS_HISTORY_TIMEOUT_MS = 15000;

class PerpsHistoryError extends Error {
  code;
  extra;
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
    this.name = "PerpsHistoryError";
  }
}
var RETENTION_TEXT = "Hyperliquid serves only the 10,000 most recent fills for an account; older fills cannot be read here, and this history is not an all-time total.";
var EVM_ADDRESS_RE3 = /^0x[0-9a-f]{40}$/;
function isTime(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function invalid2(field, message) {
  return new PerpsHistoryError("VALIDATION_FAILED", message, { field });
}
function unavailable2(message, retryAfterMs) {
  return new PerpsHistoryError("PERPS_UNAVAILABLE", message, {
    retryable: true,
    ...retryAfterMs !== undefined ? { retryAfterMs } : {}
  });
}
function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes)
    binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function base64UrlDecode(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text))
    throw new Error("not base64url");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0;i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function encodeCursor(state) {
  return `ph1.${base64UrlEncode(JSON.stringify(state))}`;
}
function decodeCursor(cursor) {
  if (cursor.length > PERPS_HISTORY_MAX_CURSOR_LENGTH || !cursor.startsWith("ph1."))
    throw invalid2("cursor", "cursor is not one this client issued");
  let state;
  try {
    state = JSON.parse(base64UrlDecode(cursor.slice(4)));
  } catch {
    throw invalid2("cursor", "cursor is not one this client issued");
  }
  const ok = state !== null && typeof state === "object" && state.v === 1 && (state.k === "fills" || state.k === "funding") && (state.n === "mainnet" || state.n === "testnet") && typeof state.w === "string" && EVM_ADDRESS_RE3.test(state.w) && isTime(state.s) && isTime(state.e) && state.s <= state.e && Number.isSafeInteger(state.l) && state.l >= 1 && state.l <= PERPS_HISTORY_MAX_LIMIT[state.k] && isTime(state.t) && state.t >= state.s && state.t <= state.e && Array.isArray(state.b) && state.b.every((id) => typeof id === "string" && id.length <= 512) && Number.isSafeInteger(state.c) && state.c >= 0;
  if (!ok)
    throw invalid2("cursor", "cursor is not one this client issued");
  return state;
}
function canonical2(value) {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map(canonical2).join(",")}]`;
  const record2 = value;
  return `{${Object.keys(record2).sort().map((key) => `${JSON.stringify(key)}:${canonical2(record2[key])}`).join(",")}}`;
}
function isDecimalString(value) {
  return typeof value === "string" && /^-?[0-9]+(\.[0-9]+)?$/.test(value);
}
function asFill(raw2) {
  const row = raw2;
  if (!row || typeof row !== "object" || typeof row.coin !== "string" || !isTime(row.time) || !Number.isSafeInteger(row.tid) || !Number.isSafeInteger(row.oid) || !isDecimalString(row.px) || !isDecimalString(row.sz) || typeof row.side !== "string" || !isDecimalString(row.closedPnl) || !isDecimalString(row.fee) || row.builderFee !== undefined && !isDecimalString(row.builderFee))
    throw unavailable2("Hyperliquid returned a fill this client cannot read");
  return row;
}
function asFunding(raw2) {
  const row = raw2;
  const delta = row?.delta;
  if (!row || typeof row !== "object" || !isTime(row.time) || typeof row.hash !== "string" || !delta || typeof delta !== "object" || typeof delta.coin !== "string" || !isDecimalString(delta.usdc) || !isDecimalString(delta.fundingRate) || !isDecimalString(delta.szi))
    throw unavailable2("Hyperliquid returned a funding payment this client cannot read");
  return row;
}
function identity(kind, row) {
  if (kind === "fills") {
    const fill = row;
    return `${fill.coin}|${fill.tid}|${fill.oid}`;
  }
  const funding = row;
  return `${funding.hash}|${funding.time}|${funding.delta.coin}|${canonical2(funding.delta)}`;
}
function rowCoin(kind, row) {
  return kind === "fills" ? row.coin : row.delta.coin;
}
async function postInfo(req, body, what) {
  const controller = typeof AbortController === "function" ? new AbortController : null;
  const timer = controller ? setTimeout(() => controller.abort(), PERPS_HISTORY_TIMEOUT_MS) : null;
  let res;
  try {
    res = await req.fetch(PERPS_HISTORY_INFO_URLS[req.network], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...controller ? { signal: controller.signal } : {}
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    throw unavailable2(aborted ? `Hyperliquid did not answer the ${what} read in time; retry shortly` : `Hyperliquid could not be reached for the ${what} read; retry shortly`);
  } finally {
    if (timer)
      clearTimeout(timer);
  }
  if (!res.ok) {
    if (res.status === 429) {
      const header = res.headers?.get("retry-after") ?? null;
      const seconds = header !== null && /^[0-9]{1,6}$/.test(header.trim()) ? Number(header.trim()) : undefined;
      throw unavailable2(`Hyperliquid rate-limited the ${what} read${seconds !== undefined ? `; retry after ${seconds}s` : "; retry shortly"}`, seconds !== undefined ? seconds * 1000 : undefined);
    }
    throw unavailable2(`Hyperliquid answered the ${what} read with HTTP ${res.status}; retry shortly`);
  }
  try {
    return JSON.parse(await res.text());
  } catch {
    throw unavailable2(`Hyperliquid returned an unreadable ${what} response`);
  }
}
async function mainPerpCoins(req) {
  let universe;
  try {
    universe = (await readHyperliquidMarkets(req.fetch, req.network)).universe;
  } catch {
    throw unavailable2("Hyperliquid's market list could not be read; history is not reported without it");
  }
  if (universe.length === 0)
    throw unavailable2("Hyperliquid's market list could not be read; history is not reported without it");
  return new Set(universe.map((market) => market.name));
}
function resolveWindow(req) {
  const options = req.options ?? {};
  const kind = req.kind;
  const address2 = req.address.toLowerCase();
  if (!EVM_ADDRESS_RE3.test(address2))
    throw invalid2("wallet", "The wallet's Hyperliquid account is not an EVM address");
  for (const field of ["startTime", "endTime"]) {
    const value = options[field];
    if (value !== undefined && !isTime(value))
      throw invalid2(field, `${field} must be a whole, non-negative number of epoch milliseconds`);
  }
  const max = PERPS_HISTORY_MAX_LIMIT[kind];
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > max))
    throw invalid2("limit", `limit must be a whole number from 1 to ${max} for ${kind}`);
  if (options.cursor !== undefined) {
    if (typeof options.cursor !== "string" || options.cursor.length === 0)
      throw invalid2("cursor", "cursor is not one this client issued");
    const state = decodeCursor(options.cursor);
    if (state.k !== kind)
      throw invalid2("cursor", `This cursor pages ${state.k}, not ${kind}`);
    if (state.n !== req.network)
      throw invalid2("cursor", `This cursor pages ${state.n}, not ${req.network}`);
    if (state.w !== address2)
      throw invalid2("cursor", "This cursor pages another wallet");
    if (options.startTime !== undefined && options.startTime !== state.s || options.endTime !== undefined && options.endTime !== state.e || options.limit !== undefined && options.limit !== state.l)
      throw invalid2("cursor", "The window or page size changed; start again without a cursor");
    return { state };
  }
  const endTime = options.endTime ?? req.now();
  const startTime = options.startTime ?? Math.max(0, endTime - PERPS_HISTORY_DEFAULT_WINDOW_MS);
  if (!isTime(endTime))
    throw invalid2("endTime", "endTime must be epoch milliseconds");
  if (startTime > endTime)
    throw invalid2("startTime", "startTime must not be after endTime");
  return {
    state: {
      v: 1,
      k: kind,
      n: req.network,
      w: address2,
      s: startTime,
      e: endTime,
      l: options.limit ?? PERPS_HISTORY_DEFAULT_LIMIT,
      t: startTime,
      b: [],
      c: 0
    }
  };
}
async function readPerpsHistoryPage(req) {
  const { state } = resolveWindow(req);
  const kind = req.kind;
  const max = PERPS_HISTORY_MAX_LIMIT[kind];
  const readAt = req.now();
  const coins = await mainPerpCoins(req);
  const page = [];
  const warnings = [];
  let t = state.t;
  let boundary = new Set(state.b);
  let consumed = state.c;
  let done = false;
  let truncated = false;
  let requests = 0;
  const stop = (code, message, ends) => {
    warnings.push({ code, message });
    if (ends) {
      done = true;
      truncated = true;
    }
  };
  walk:
    while (page.length < state.l && !done) {
      if (requests >= PERPS_HISTORY_REQUEST_BUDGET) {
        stop("PERPS_HISTORY_PAGE_BUDGET", `Stopped after ${PERPS_HISTORY_REQUEST_BUDGET} Hyperliquid reads; pass nextCursor to continue`, false);
        break;
      }
      const body = kind === "fills" ? { type: "userFillsByTime", user: state.w, startTime: t, endTime: state.e, aggregateByTime: false } : { type: "userFunding", user: state.w, startTime: t, endTime: state.e };
      const raw2 = await postInfo(req, body, kind === "fills" ? "fills" : "funding");
      requests++;
      if (!Array.isArray(raw2))
        throw unavailable2(`Hyperliquid returned an unreadable ${kind} response`);
      const rows = raw2.map((r) => kind === "fills" ? asFill(r) : asFunding(r));
      const keyed = rows.map((row) => ({ row, id: identity(kind, row) })).sort((a, b) => a.row.time - b.row.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const full = rows.length >= max;
      const startedAt = t;
      let previousId = null;
      for (const { row, id } of keyed) {
        if (id === previousId)
          continue;
        previousId = id;
        if (row.time < t || row.time > state.e || row.time === t && boundary.has(id))
          continue;
        if (page.length >= state.l)
          break walk;
        if (row.time > t) {
          t = row.time;
          boundary = new Set;
        }
        boundary.add(id);
        consumed++;
        if (coins.has(rowCoin(kind, row)))
          page.push(row);
        if (kind === "fills" && consumed >= PERPS_HISTORY_FILL_RETENTION) {
          stop("PERPS_HISTORY_RETENTION_LIMIT", "Reached Hyperliquid's 10,000-fill retention across this cursor chain; older fills are not available", true);
          break walk;
        }
      }
      if (!full) {
        done = true;
      } else if (t === startedAt) {
        stop("PERPS_HISTORY_BOUNDARY_LIMIT", `More than ${max} ${kind === "fills" ? "fills" : "funding rows"} share one millisecond (${t}); coverage stops there`, true);
      }
    }
  if (kind === "fills" && !warnings.some((w) => w.code === "PERPS_HISTORY_RETENTION_LIMIT"))
    warnings.unshift({ code: "PERPS_HISTORY_RETENTION_LIMIT", message: RETENTION_TEXT });
  const nextCursor = done ? null : encodeCursor({ ...state, t, b: [...boundary], c: consumed });
  const envelope = {
    success: true,
    walletId: req.walletId,
    address: state.w,
    network: state.n,
    source: "hyperliquid",
    readAt,
    startTime: state.s,
    endTime: state.e,
    nextCursor,
    hasMore: nextCursor !== null,
    truncated,
    warnings
  };
  return kind === "fills" ? { ...envelope, fills: page } : { ...envelope, funding: page };
}

// src/token-clusters.ts
var CLUSTER_REASONS = [
  "disabled",
  "invalid_config",
  "unsupported_chain",
  "invalid_mint",
  "key_missing",
  "gate_uncalibrated",
  "market_data_missing",
  "market_data_stale",
  "token_too_new",
  "gate_not_met",
  "not_indexed",
  "empty_analysis",
  "invalid_response",
  "timeout",
  "upstream_unavailable",
  "upstream_4xx",
  "upstream_5xx",
  "rate_limited",
  "quota_exhausted",
  "budget_exhausted",
  "budget_unavailable",
  "request_in_progress",
  "transport_error",
  "internal_unavailable"
];
var CLUSTER_MESSAGE = "Cluster analysis not available for this token";
var CLUSTER_LABEL = "Third-party cluster analysis";
var CLUSTER_CAVEAT = "Third-party estimates of linked wallets. Exchange, pool and service wallets may be grouped together. These figures do not establish common ownership, insider conduct or wrongdoing.";
function clusterUnavailable(mint, reason, retryAt) {
  return {
    status: "unavailable",
    mint,
    reason,
    message: CLUSTER_MESSAGE,
    ...retryAt !== undefined && Number.isFinite(retryAt) ? { retryAt: new Date(retryAt).toISOString() } : {}
  };
}
function readClusterResult(value, mint) {
  if (!value || typeof value !== "object")
    return null;
  const v = value;
  if (v.mint !== mint)
    return null;
  if (v.status === "unavailable" && CLUSTER_REASONS.includes(v.reason)) {
    const retry = v.retryAt === undefined ? undefined : typeof v.retryAt === "string" ? Date.parse(v.retryAt) : NaN;
    if (retry !== undefined && !Number.isFinite(retry))
      return null;
    return clusterUnavailable(mint, v.reason, retry);
  }
  if (v.status !== "available" || v.chain !== "solana" || v.source !== "third_party" || !["hit", "miss"].includes(v.cache) || typeof v.fetchedAt !== "string" || typeof v.expiresAt !== "string" || !Number.isFinite(Date.parse(v.fetchedAt)) || !(Date.parse(v.expiresAt) > Date.parse(v.fetchedAt)))
    return null;
  const a = v.analysis;
  const percent = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  if (!a || !percent(a.clusterSupplyPct) || !Array.isArray(a.clusters) || !a.clusters.length || a.clusters.length > 100)
    return null;
  let addresses = 0;
  for (const c of a.clusters) {
    if (!c || !percent(c.supplyPct) || c.supplyPct > a.clusterSupplyPct + 0.01 || !Array.isArray(c.addresses) || !Array.isArray(c.tags) || c.tags.length > 32 || c.tags.some((t) => typeof t !== "string" || t.length > 100) || c.addresses.some((x) => typeof x !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x)))
      return null;
    addresses += c.addresses.length;
  }
  if (addresses > 1000 || a.clusterSupplyPct === 0 && a.clusters.every((c) => c.supplyPct === 0))
    return null;
  return {
    status: "available",
    chain: "solana",
    mint,
    source: "third_party",
    label: CLUSTER_LABEL,
    caveat: CLUSTER_CAVEAT,
    fetchedAt: v.fetchedAt,
    expiresAt: v.expiresAt,
    cache: v.cache,
    analysis: {
      clusterSupplyPct: a.clusterSupplyPct,
      clusters: a.clusters.map((c) => ({ supplyPct: c.supplyPct, addresses: [...c.addresses], tags: [...c.tags] }))
    }
  };
}

// src/token-pages.ts
class TokenPageError extends CandleApiError {
  idempotencyKey;
  latest;
  retryAfterHeader;
  constructor(error, options = {}) {
    super(error);
    this.name = "TokenPageError";
    this.idempotencyKey = options.idempotencyKey;
    this.latest = options.latest;
    this.retryAfterHeader = options.retryAfterHeader ?? null;
  }
}
function createTokenPagesClient(io) {
  function path(token, suffix = "") {
    return `/api/v1/token-pages/${encodeURIComponent(token.chain)}/${encodeURIComponent(token.address)}${suffix}`;
  }
  function query3(options = {}) {
    const params = new URLSearchParams;
    if (options.limit !== undefined)
      params.set("limit", String(options.limit));
    if (options.cursor !== undefined)
      params.set("cursor", options.cursor);
    return params.size ? `?${params}` : "";
  }
  async function request(method, url, authenticated, body, idempotencyKey) {
    const headers = io.headers(authenticated);
    if (body !== undefined)
      headers["content-type"] = "application/json";
    if (idempotencyKey !== undefined)
      headers["Idempotency-Key"] = idempotencyKey;
    const init = {
      method,
      headers,
      redirect: "error",
      cache: "no-store",
      ...body !== undefined ? { body: JSON.stringify(body) } : {}
    };
    const attempts = idempotencyKey === undefined ? 1 : 2;
    for (let attempt = 0;attempt < attempts; attempt++) {
      let response;
      let text;
      let arrivedId;
      try {
        response = await io.fetch(`${io.apiUrl()}${url}`, init);
        arrivedId = requestIdOf(response);
        text = await response.text();
      } catch {
        if (attempt + 1 < attempts)
          continue;
        throw new TokenPageError(new CandleApiError({
          code: idempotencyKey ? "OUTCOME_UNKNOWN" : "NETWORK_ERROR",
          status: 0,
          message: idempotencyKey ? "No complete answer; replay the same body with this idempotency key." : "No complete answer from Candle.",
          retryable: true,
          ...arrivedId !== undefined ? { requestId: arrivedId } : {}
        }), { idempotencyKey });
      }
      if (!response.ok) {
        const requestId = requestIdOf(response);
        let refusal = {};
        try {
          refusal = JSON.parse(text);
        } catch {}
        const error = refusal?.success === false && typeof refusal.error === "string" ? new CandleApiError({
          code: refusal.error,
          message: `Token page request refused (${refusal.error}).`,
          status: response.status,
          retryable: false,
          ...requestId !== undefined ? { requestId } : {}
        }) : candleApiErrorFromResponse(response.status, text, requestId);
        throw new TokenPageError(error, {
          idempotencyKey,
          latest: refusal?.latest,
          retryAfterHeader: response.headers.get("retry-after")
        });
      }
      try {
        const envelope = JSON.parse(text);
        if (envelope?.success !== true || !("data" in envelope))
          throw new Error;
        return envelope.data;
      } catch {
        throw new TokenPageError(new CandleApiError({
          code: idempotencyKey ? "OUTCOME_UNKNOWN" : "BAD_RESPONSE",
          message: "Candle returned an invalid response.",
          status: response.status,
          retryable: false,
          ...arrivedId !== undefined ? { requestId: arrivedId } : {}
        }), { idempotencyKey });
      }
    }
    throw new Error("Unreachable");
  }
  async function write(method, url, body, options = {}) {
    const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();
    if (!idempotencyKey.length || idempotencyKey.length > 128)
      throw new Error("idempotencyKey must be 1 to 128 characters");
    return { data: await request(method, url, true, body, idempotencyKey), idempotencyKey };
  }
  const sectionPath = (section) => `/sections/${encodeURIComponent(section)}`;
  return {
    updates: (token, options) => request("GET", path(token, `/updates${query3(options)}`), false),
    postUpdate: (token, body, options) => write("POST", path(token, "/updates"), body, options),
    deletePost: (token, id, options) => write("DELETE", path(token, `/posts/${encodeURIComponent(id)}`), {}, options),
    comments: (token, options) => request("GET", path(token, `/comments${query3(options)}`), false),
    postComment: (token, body, options) => write("POST", path(token, "/comments"), body, options),
    seen: (token) => request("GET", path(token, "/seen"), true),
    markSeen: (token, visibleUpdateSequence, options) => write("POST", path(token, "/seen"), { visibleUpdateSequence }, options),
    about: (token) => request("GET", path(token), false),
    capabilities: (token) => request("GET", path(token, "/capabilities"), true),
    burns: (token, options) => request("GET", path(token, `/burns${query3(options)}`), false),
    history: (token, section, options) => request("GET", path(token, `${sectionPath(section)}/history${query3(options)}`), false),
    creatorChallenge: (token) => request("POST", path(token, "/creator-challenges"), true, {}),
    claim: (token, body, options) => write("POST", path(token, "/claims"), body, options),
    setSection: (token, section, body, options) => write("PUT", path(token, sectionPath(section)), body, options),
    restoreSection: (token, section, body, options) => write("POST", path(token, `${sectionPath(section)}/restore`), body, options),
    flag: (token, body, options) => write("POST", path(token, "/flags"), body, options)
  };
}

// src/wallet-import.ts
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { base58 } from "@scure/base";
function buildCipherSuite() {
  return new CipherSuite({
    kem: new DhkemP256HkdfSha256,
    kdf: new HkdfSha256,
    aead: new Chacha20Poly1305
  });
}
function parseSolanaSecret(input) {
  const trimmed = input.trim();
  if (!trimmed.startsWith("[")) {
    let decoded;
    try {
      decoded = base58.decode(trimmed);
    } catch {
      throw new Error("Invalid Solana private key: expected a base58 string or an id.json byte array.");
    }
    if (decoded.length !== 64) {
      throw new Error(`Invalid Solana private key: expected 64 bytes, got ${decoded.length}. A 32-byte value is the ` + "SEED, not the keypair; export the full secret key, which is what solana-keygen writes to id.json.");
    }
    return decoded;
  }
  const parsed = (() => {
    try {
      return JSON.parse(trimmed);
    } catch {
      return;
    }
  })();
  const isByteArray = Array.isArray(parsed) && parsed.length === 64 && parsed.every((value) => Number.isInteger(value) && value >= 0 && value <= 255);
  if (!isByteArray) {
    throw new Error("This looks like a Solana keyfile (id.json) but is not a 64-byte array. Pass the file's contents, e.g. [12,34,...].");
  }
  return Uint8Array.from(parsed);
}
function decodeWalletPrivateKey(chain, privateKey) {
  if (chain === "evm") {
    const hex = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey;
    if (hex.length !== 64 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error("Invalid EVM private key: expected 32 bytes as 64 hex characters " + `(optionally "0x"-prefixed), got ${hex.length} characters`);
    }
    return Uint8Array.from(Buffer.from(hex, "hex"));
  }
  return parseSolanaSecret(privateKey);
}
async function encryptWalletKeyForImport(params) {
  const plaintext = decodeWalletPrivateKey(params.chain, params.privateKey);
  const suite = buildCipherSuite();
  const recipientPublicKey = await suite.kem.deserializePublicKey(base64ToArrayBuffer(params.encryptionPublicKey));
  const sender = await suite.createSenderContext({ recipientPublicKey });
  const ciphertext = await sender.seal(toArrayBuffer(plaintext));
  return {
    ciphertext: arrayBufferToBase64(ciphertext),
    encapsulatedKey: arrayBufferToBase64(sender.enc)
  };
}
async function generateSignerKeypair() {
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const [publicKeyDer, privateKeyDer] = await Promise.all([
    crypto.subtle.exportKey("spki", keyPair.publicKey),
    crypto.subtle.exportKey("pkcs8", keyPair.privateKey)
  ]);
  return {
    privateKeyPem: derToPem(privateKeyDer, "PRIVATE KEY"),
    publicKeyDerBase64: arrayBufferToBase64(publicKeyDer)
  };
}
function derToPem(der, label) {
  const base64 = arrayBufferToBase64(der);
  const lines = base64.match(/.{1,64}/g) ?? [base64];
  return `-----BEGIN ${label}-----
${lines.join(`
`)}
-----END ${label}-----
`;
}

// src/wallet-monitor.ts
var MONITORED_CHAINS = HACC_CHAINS;
var INVALID_CHAIN_MESSAGE = `chain must be one of: ${MONITORED_CHAINS.join(", ")}.`;
var WATCHLIST_DEFAULT_MAX = 200;
var FOLLOWS_PRO_DEFAULT_CAP = 25;
var FOLLOWS_MAX_DEFAULT_CAP = 1000;
var WATCHLIST_CALL_TIMEOUT_MS = 1e4;
var ACCOUNT_ID_HEADER = "x-candle-account-id";
var BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
var EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
function isMonitoredChain(value) {
  return typeof value === "string" && MONITORED_CHAINS.includes(value);
}
function normalizeMonitoredAddress(chain, raw2) {
  const trimmed = raw2.trim();
  if (trimmed === "")
    return { ok: false, reason: "empty" };
  if (chain !== "solana") {
    if (!EVM_ADDRESS.test(trimmed))
      return { ok: false, reason: "bad_evm_address" };
    return { ok: true, address: trimmed.toLowerCase() };
  }
  if (!BASE58_ADDRESS.test(trimmed))
    return { ok: false, reason: "bad_solana_address" };
  return { ok: true, address: trimmed };
}
function normalizeAccountAddress(raw2) {
  const trimmed = raw2.trim();
  return EVM_ADDRESS.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}
function monitoredWalletKey(chain, normalizedAddress) {
  return `${chain}:${normalizedAddress}`;
}

class WatchlistApiError extends Error {
  status;
  code;
  body;
  route;
  constructor(message, status, code, body, route) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
    this.route = route;
    this.name = "WatchlistApiError";
  }
}
function isRecord4(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseWatchlistRows(body) {
  if (!isRecord4(body) || !Array.isArray(body.wallets))
    return;
  const out = [];
  for (const raw2 of body.wallets) {
    if (!isRecord4(raw2))
      continue;
    if (!isMonitoredChain(raw2.chain))
      continue;
    if (typeof raw2.address !== "string")
      continue;
    const normalized = normalizeMonitoredAddress(raw2.chain, raw2.address);
    if (!normalized.ok)
      continue;
    const id = typeof raw2.id === "string" && raw2.id.length > 0 ? raw2.id : `${raw2.chain}:${normalized.address}`;
    const createdAt = typeof raw2.createdAt === "number" && Number.isFinite(raw2.createdAt) ? raw2.createdAt : 0;
    out.push({
      id,
      chain: raw2.chain,
      address: normalized.address,
      ...typeof raw2.label === "string" && raw2.label.trim().length > 0 ? { label: raw2.label.trim() } : {},
      createdAt,
      ...typeof raw2.userAddress === "string" && raw2.userAddress.trim().length > 0 ? { userAddress: raw2.userAddress.trim() } : {}
    });
  }
  return out;
}
function extractAgentError(body, status, route) {
  if (isRecord4(body)) {
    const err = isRecord4(body.error) ? body.error : undefined;
    const code = err && typeof err.code === "string" && err.code || typeof body.code === "string" && body.code || `HTTP_${status}`;
    const message = err && typeof err.message === "string" && err.message || typeof body.error === "string" && body.error || typeof body.message === "string" && body.message || `Candle Agent ${route} failed (${status}).`;
    return { code, message };
  }
  return { code: `HTTP_${status}`, message: `Candle Agent ${route} failed (${status}).` };
}
function createWatchlistClient(options) {
  const root = options.apiUrl.replace(/\/+$/, "");
  const guardedFetch = keyedRedirectGuard(options.fetch ?? globalThis.fetch);
  const timeoutMs = options.timeoutMs ?? WATCHLIST_CALL_TIMEOUT_MS;
  const authHeader = options.auth.kind === "apiKey" ? { "x-api-key": options.auth.apiKey } : { authorization: `Bearer ${options.auth.token}` };
  async function requestJson(method, path, body) {
    return (await request(method, path, body)).received;
  }
  async function request(method, path, body) {
    const route = `${method} ${path}`;
    const controller = new AbortController;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await guardedFetch(`${root}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          ...authHeader,
          accept: "application/json",
          ...body !== undefined ? { "content-type": "application/json" } : {}
        },
        ...body !== undefined ? { body: JSON.stringify(body) } : {}
      });
      const received = await response.json().catch(() => {
        return;
      });
      if (!response.ok) {
        const { code, message } = extractAgentError(received, response.status, route);
        throw new WatchlistApiError(message, response.status, code, received, route);
      }
      if (!isRecord4(received)) {
        throw new WatchlistApiError(`Candle Agent ${route} returned an unreadable JSON response.`, response.status, "BAD_RESPONSE", received, route);
      }
      const account = response.headers?.get?.(ACCOUNT_ID_HEADER)?.trim();
      return { received, account: account ? account : null };
    } catch (err) {
      if (err instanceof WatchlistApiError)
        throw err;
      if (err instanceof Error && err.name === "CrossOriginRedirectError")
        throw err;
      throw new WatchlistApiError(timedOut ? `Candle Agent ${route} timed out.` : `Could not reach Candle Agent for ${route}.`, 0, timedOut ? "TIMEOUT" : "NETWORK_ERROR", undefined, route);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    async whoami() {
      const body = await requestJson("GET", "/api/v1/agent/wallets/embedded");
      if (typeof body.account !== "string" || body.account.trim().length === 0) {
        throw new WatchlistApiError("Candle Agent GET /api/v1/agent/wallets/embedded returned no account.", 200, "BAD_RESPONSE", body, "GET /api/v1/agent/wallets/embedded");
      }
      return {
        account: body.account.trim(),
        username: typeof body.username === "string" && body.username.trim().length > 0 ? body.username.trim() : null
      };
    },
    async list() {
      const { received: body, account } = await request("GET", "/api/v1/agent/tracked-wallets");
      const wallets = parseWatchlistRows(body);
      if (wallets === undefined) {
        throw new WatchlistApiError("Candle Agent GET /api/v1/agent/tracked-wallets returned an invalid wallets payload.", 200, "BAD_RESPONSE", body, "GET /api/v1/agent/tracked-wallets");
      }
      const max = typeof body.max === "number" && Number.isFinite(body.max) && body.max >= 0 ? body.max : WATCHLIST_DEFAULT_MAX;
      return { success: true, wallets, max, ...account ? { account } : {} };
    },
    async add(input) {
      if (!isMonitoredChain(input.chain)) {
        throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED");
      }
      const normalized = normalizeMonitoredAddress(input.chain, input.address);
      if (!normalized.ok) {
        const message = normalized.reason === "empty" ? "address is required" : normalized.reason === "bad_evm_address" ? "Not an EVM wallet address (expected 0x followed by 40 hex characters)" : "Not a Solana wallet address (expected 32-44 base58 characters)";
        throw new WatchlistApiError(message, 400, "VALIDATION_FAILED");
      }
      const label = input.label?.trim();
      return requestJson("POST", "/api/v1/agent/tracked-wallets", {
        chain: input.chain,
        address: normalized.address,
        ...label ? { label } : {}
      });
    },
    async importBulk(input) {
      if (!isMonitoredChain(input.chain)) {
        throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED");
      }
      const label = input.label?.trim();
      return requestJson("POST", "/api/v1/agent/tracked-wallets/bulk", {
        chain: input.chain,
        text: input.text,
        ...label ? { label } : {}
      });
    },
    async addFromHoldings(input) {
      return requestJson("POST", "/api/v1/agent/tracked-wallets/from-holdings", {
        mints: [...input.mints]
      });
    },
    async remove(id) {
      const trimmed = id.trim();
      if (!trimmed) {
        throw new WatchlistApiError("Tracked wallet id is required.", 400, "VALIDATION_FAILED");
      }
      return requestJson("DELETE", `/api/v1/agent/tracked-wallets/${encodeURIComponent(trimmed)}`);
    }
  };
}
function accountOrNull(raw2) {
  return typeof raw2 === "string" && raw2.trim().length > 0 ? normalizeAccountAddress(raw2) : null;
}
function followsOwnerStatus(outcome) {
  const limits = outcome.limits ?? undefined;
  const limitsStatus = limits ? "available" : "unknown";
  if (outcome.ok) {
    const liveCount = outcome.follows.filter((row) => row.heat === "live").length;
    return {
      status: "available",
      plan: limits?.plan ?? null,
      used: outcome.follows.length,
      cap: limits?.follows.cap ?? null,
      liveCount,
      pausedCount: outcome.follows.length - liveCount,
      limitsStatus,
      ...limits ? { limits } : {}
    };
  }
  if (outcome.gated) {
    return {
      status: "plan_gated",
      plan: limits?.plan ?? null,
      reason: outcome.reason,
      error: outcome.error,
      used: limits?.follows.used ?? null,
      cap: limits?.follows.cap ?? null,
      liveCount: null,
      pausedCount: null,
      limitsStatus,
      ...limits ? { limits } : {}
    };
  }
  return {
    status: "unknown",
    plan: limits?.plan ?? null,
    reason: outcome.reason,
    error: outcome.error,
    ...outcome.statusCode !== undefined ? { statusCode: outcome.statusCode } : {},
    used: null,
    cap: limits?.follows.cap ?? null,
    liveCount: null,
    pausedCount: null,
    limitsStatus,
    ...limits ? { limits } : {}
  };
}
function unattributedFollows(reason, error, statusCode) {
  return {
    status: "unknown",
    plan: null,
    reason,
    error,
    ...statusCode !== undefined ? { statusCode } : {},
    used: null,
    cap: null,
    liveCount: null,
    pausedCount: null,
    limitsStatus: "unknown"
  };
}
function followsStateFor(owner) {
  if (owner.status === "available")
    return { state: "not_subscribed" };
  if (owner.status === "plan_gated")
    return { state: "plan_gated", reason: owner.reason };
  return { state: "unknown", reason: owner.reason };
}
function watchlistStateFor(owner) {
  return owner.status === "available" ? { state: "not_subscribed" } : { state: "unknown", reason: owner.reason };
}
function followsEntry(row, watchlist) {
  if (!isMonitoredChain(row.chain))
    return null;
  const normalized = normalizeMonitoredAddress(row.chain, row.address);
  if (!normalized.ok)
    return null;
  return {
    chain: row.chain,
    address: normalized.address,
    key: monitoredWalletKey(row.chain, normalized.address),
    label: null,
    watchlist,
    follows: {
      state: "subscribed",
      id: row.id,
      walletId: row.wallet_id,
      heat: row.heat,
      pausedReason: row.paused_reason ?? null,
      pausedAt: row.paused_at ?? null,
      createdAt: row.created_at
    }
  };
}
function sortWallets(wallets) {
  return wallets.sort((a, b) => a.chain.localeCompare(b.chain) || a.address.localeCompare(b.address));
}
function filterJoinWallets(join, keep) {
  return join.status === "unavailable" && join.follows ? { ...join, follows: { ...join.follows, wallets: join.follows.wallets.filter(keep) } } : join;
}
var JOIN_IDENTITY_ERRORS = {
  agent_account_unknown: "Candle Agent did not confirm the watchlist's Candle account; follows are reported separately, not merged.",
  data_account_unknown: "Candle Data did not confirm the follows' Candle account; follows are reported separately, not merged.",
  account_mismatch: "Candle Agent and Candle Data credentials belong to different Candle accounts; refused cross-account merge."
};
function aggregateWalletMonitoring(input) {
  const trusted = accountOrNull(input.verifiedAccount);
  const served = input.watchlist.ok ? accountOrNull(input.watchlist.account) : null;
  const agentAccount = trusted ?? served;
  let watchlistOutcome = input.watchlist;
  if (watchlistOutcome.ok && agentAccount !== null && (served !== null && served !== agentAccount || watchlistOutcome.wallets.some((row) => row.userAddress !== undefined && normalizeAccountAddress(row.userAddress) !== agentAccount))) {
    watchlistOutcome = {
      ok: false,
      reason: "account_mismatch",
      error: "Agent watchlist rows did not match the verified Candle account; refused cross-account merge."
    };
  }
  let followsOutcome = input.follows;
  let rowAccount = null;
  if (followsOutcome.ok) {
    const accounts = new Set;
    for (const row of followsOutcome.follows) {
      const account = accountOrNull(row.user_address);
      if (account !== null)
        accounts.add(account);
    }
    if (accounts.size > 1) {
      followsOutcome = {
        ok: false,
        reason: "account_mismatch",
        error: "Candle Data follows returned rows for multiple Candle accounts; refused cross-account merge.",
        limits: followsOutcome.limits
      };
    } else {
      rowAccount = [...accounts][0] ?? null;
    }
  }
  const gate = !followsOutcome.ok && followsOutcome.gated ? followsOutcome.reason : null;
  const followsAnswered = followsOutcome.ok || gate === "plan_required";
  const followsRemote = gate === null || gate === "plan_required";
  const anchoredOnAgent = input.watchlist.ok || agentAccount !== null;
  const dataAccount = rowAccount ?? (input.sharedCredential ? agentAccount : null);
  const attributed = !anchoredOnAgent || !followsRemote || agentAccount !== null && dataAccount === agentAccount;
  const identityFailure = agentAccount === null ? "agent_account_unknown" : dataAccount === null ? "data_account_unknown" : "account_mismatch";
  const unattributedReason = identityFailure === "account_mismatch" ? "account_mismatch" : "account_unverified";
  const followsStatus = followsOwnerStatus(followsOutcome);
  const anchorFollows = attributed ? followsStatus : followsOutcome.ok || followsOutcome.gated ? unattributedFollows(unattributedReason, "Candle Data follows are reported separately in join.follows, not merged.") : unattributedFollows(followsOutcome.reason, followsOutcome.error, followsOutcome.statusCode);
  const watchlistStatus = watchlistOutcome.ok ? { status: "available", used: watchlistOutcome.wallets.length, max: watchlistOutcome.max } : {
    status: "unknown",
    reason: watchlistOutcome.reason,
    error: watchlistOutcome.error,
    ...watchlistOutcome.statusCode !== undefined ? { statusCode: watchlistOutcome.statusCode } : {},
    used: null,
    max: null
  };
  const byKey = new Map;
  if (watchlistOutcome.ok) {
    const follows = followsStateFor(anchorFollows);
    for (const row of watchlistOutcome.wallets) {
      const normalized = normalizeMonitoredAddress(row.chain, row.address);
      if (!normalized.ok)
        continue;
      const key = monitoredWalletKey(row.chain, normalized.address);
      const label = row.label?.trim() ? row.label.trim() : null;
      byKey.set(key, {
        chain: row.chain,
        address: normalized.address,
        key,
        label,
        watchlist: { state: "subscribed", id: row.id, label, createdAt: row.createdAt },
        follows
      });
    }
  }
  if (attributed && followsOutcome.ok) {
    const watchlist = watchlistStateFor(watchlistStatus);
    for (const row of followsOutcome.follows) {
      const entry = followsEntry(row, watchlist);
      if (!entry)
        continue;
      const existing = byKey.get(entry.key);
      if (existing)
        existing.follows = entry.follows;
      else
        byKey.set(entry.key, entry);
    }
  }
  const unjoined = attributed || !(followsAnswered || followsOutcome.limits) ? undefined : {
    account: rowAccount,
    owner: followsStatus,
    wallets: followsOutcome.ok ? sortWallets(followsOutcome.follows.flatMap((row) => followsEntry(row, { state: "unknown", reason: unattributedReason }) ?? [])) : []
  };
  let join;
  if (watchlistOutcome.ok && followsAnswered && attributed && agentAccount !== null) {
    join = { status: "joined", account: agentAccount };
  } else {
    const failure = !attributed && followsAnswered ? { reason: identityFailure, error: JOIN_IDENTITY_ERRORS[identityFailure] } : !watchlistOutcome.ok ? {
      reason: watchlistOutcome.reason === "account_mismatch" ? "account_mismatch" : "watchlist_unavailable",
      error: watchlistOutcome.error
    } : !followsOutcome.ok ? {
      reason: !followsOutcome.gated && followsOutcome.reason === "account_mismatch" ? "account_mismatch" : "follows_unavailable",
      error: followsOutcome.error
    } : { reason: identityFailure, error: JOIN_IDENTITY_ERRORS[identityFailure] };
    join = { status: "unavailable", ...failure, ...unjoined ? { follows: unjoined } : {} };
  }
  return {
    account: anchoredOnAgent ? agentAccount : rowAccount,
    accountVerified: agentAccount !== null,
    owners: { watchlist: watchlistStatus, follows: anchorFollows },
    wallets: sortWallets([...byKey.values()]),
    join
  };
}
function classifyWatchlistFailure(err) {
  if (err instanceof WatchlistApiError) {
    if (err.code === "SCOPE_MISSING") {
      return { reason: "scope_missing", error: err.message, statusCode: err.status };
    }
    if (err.status === 401 || err.status === 403) {
      return { reason: "unauthorized", error: err.message, statusCode: err.status };
    }
    return { reason: "unavailable", error: err.message, ...err.status > 0 ? { statusCode: err.status } : {} };
  }
  return { reason: "unavailable", error: err instanceof Error ? err.message : "Agent watchlist is unavailable." };
}
function classifyFollowsFailure(err, limits) {
  if (err instanceof HaccValidationError) {
    if (err.code === "TEST_KEY_UNSUPPORTED") {
      return { ok: false, gated: true, reason: "test_key_unsupported", error: err.message, limits };
    }
    if (err.code === "PRODUCTION_KEY_REQUIRED") {
      return { ok: false, gated: true, reason: "production_key_required", error: err.message, limits };
    }
  }
  if (err instanceof HaccApiError) {
    if (err.status === 403) {
      return { ok: false, gated: true, reason: "plan_required", error: err.message, limits };
    }
    if (err.status === 401) {
      return { ok: false, reason: "unauthorized", error: err.message, statusCode: 401, limits };
    }
    return {
      ok: false,
      reason: "unavailable",
      error: err.message,
      ...err.status > 0 ? { statusCode: err.status } : {},
      limits
    };
  }
  return {
    ok: false,
    reason: "unavailable",
    error: err instanceof Error ? err.message : "Candle Data follows is unavailable.",
    limits
  };
}
function createWalletMonitorClient(options) {
  const trimmedKey = options.apiKey?.trim() ?? "";
  const agentAuth = options.agentAuth ?? (trimmedKey.length > 0 ? { kind: "apiKey", apiKey: trimmedKey } : null);
  const effectiveDataKey = (options.dataApiKey ?? trimmedKey).trim();
  const watchlistClient = agentAuth ? createWatchlistClient({
    apiUrl: options.apiUrl,
    auth: agentAuth,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs
  }) : null;
  const guardedDataFetch = keyedRedirectGuard(options.dataFetch ?? options.fetch ?? globalThis.fetch);
  const dataClient = effectiveDataKey.startsWith("cndl_live_") ? createHaccClient({
    apiKey: effectiveDataKey,
    apiUrl: options.dataApiUrl ?? CANDLE_DATA_DEFAULT_URL,
    authHeader: options.dataAuthHeader ?? "x-api-key",
    fetch: guardedDataFetch,
    ...options.timeoutMs !== undefined ? { callTimeoutMs: options.timeoutMs } : {}
  }) : null;
  function requireWatchlistClient() {
    if (!watchlistClient) {
      throw new WatchlistApiError("Watchlist operations require a Candle API key or Privy session.", 401, "AUTH_REQUIRED");
    }
    return watchlistClient;
  }
  function requireDataClient() {
    if (!effectiveDataKey) {
      throw new HaccValidationError("PRODUCTION_KEY_REQUIRED", "Candle Data follows require a production API key (cndl_live_).");
    }
    if (effectiveDataKey.startsWith("cndl_test_")) {
      throw new HaccValidationError("TEST_KEY_UNSUPPORTED", "Candle Data follows do not accept test keys (cndl_test_). Use a production Candle API key (cndl_live_).");
    }
    if (!dataClient) {
      throw new HaccValidationError("PRODUCTION_KEY_REQUIRED", "Candle Data follows require a production API key (cndl_live_).");
    }
    return dataClient;
  }
  const inFlight = new Map;
  function coalesce(key, fn) {
    const existing = inFlight.get(key);
    if (existing)
      return existing;
    const promise = fn().finally(() => {
      if (inFlight.get(key) === promise)
        inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  }
  const trustedAccount = options.verifiedAccount?.trim() ? normalizeAccountAddress(options.verifiedAccount) : null;
  const sharedCredential = agentAuth?.kind === "apiKey" && dataClient !== null && agentAuth.apiKey === effectiveDataKey;
  async function readAgentOwner() {
    const watchlist = await readWatchlistOwner();
    if (trustedAccount !== null || !watchlist.ok || watchlist.account || agentAuth?.kind !== "apiKey") {
      return { watchlist, verifiedAccount: trustedAccount };
    }
    try {
      return { watchlist, verifiedAccount: normalizeAccountAddress((await requireWatchlistClient().whoami()).account) };
    } catch {
      return { watchlist, verifiedAccount: null };
    }
  }
  async function readWatchlistOwner() {
    if (!watchlistClient) {
      return {
        ok: false,
        reason: "unauthorized",
        error: "Watchlist reads require a Candle API key (account:read or launch:write) or Privy session.",
        statusCode: 401
      };
    }
    try {
      const res = await watchlistClient.list();
      return { ok: true, wallets: res.wallets, max: res.max, account: res.account ?? null };
    } catch (err) {
      return { ok: false, ...classifyWatchlistFailure(err) };
    }
  }
  async function readFollowsOwner() {
    if (!effectiveDataKey) {
      return {
        ok: false,
        gated: true,
        reason: "production_key_required",
        error: "Candle Data follows require a production API key (cndl_live_)."
      };
    }
    if (effectiveDataKey.startsWith("cndl_test_")) {
      return {
        ok: false,
        gated: true,
        reason: "test_key_unsupported",
        error: "Candle Data follows do not accept test keys (cndl_test_)."
      };
    }
    if (!dataClient) {
      return {
        ok: false,
        gated: true,
        reason: "production_key_required",
        error: "Candle Data follows require a production API key (cndl_live_)."
      };
    }
    let limits = null;
    try {
      limits = await dataClient.me.limits();
    } catch {
      limits = null;
    }
    if (limits && limits.plan.toLowerCase() === "free") {
      return {
        ok: false,
        gated: true,
        reason: "plan_required",
        error: limits.follows.used > 0 ? `Personal signal follows require Pro or Max (current plan: free; ${limits.follows.used} legacy follow(s) paused on record).` : "Personal signal follows require a Pro or Max plan (current plan: free).",
        limits
      };
    }
    try {
      const res = await dataClient.me.follows.list();
      return { ok: true, follows: res.follows, limits };
    } catch (err) {
      return classifyFollowsFailure(err, limits);
    }
  }
  async function read() {
    const [agent, follows] = await Promise.all([readAgentOwner(), readFollowsOwner()]);
    return aggregateWalletMonitoring({ ...agent, follows, sharedCredential });
  }
  return {
    read,
    async getWallet(chain, rawAddress) {
      if (!isMonitoredChain(chain)) {
        throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED");
      }
      const normalized = normalizeMonitoredAddress(chain, rawAddress);
      if (!normalized.ok) {
        throw new WatchlistApiError("Invalid wallet address for chain.", 400, "VALIDATION_FAILED");
      }
      const snapshot = await read();
      const key = monitoredWalletKey(chain, normalized.address);
      return {
        account: snapshot.account,
        accountVerified: snapshot.accountVerified,
        owners: snapshot.owners,
        wallet: snapshot.wallets.find((w) => w.key === key) ?? {
          chain,
          address: normalized.address,
          key,
          label: null,
          watchlist: watchlistStateFor(snapshot.owners.watchlist),
          follows: followsStateFor(snapshot.owners.follows)
        },
        join: filterJoinWallets(snapshot.join, (w) => w.key === key)
      };
    },
    watchlist: {
      list: async () => requireWatchlistClient().list(),
      add: async (input) => requireWatchlistClient().add(input),
      importBulk: async (input) => requireWatchlistClient().importBulk(input),
      addFromHoldings: async (input) => requireWatchlistClient().addFromHoldings(input),
      remove: async (id) => requireWatchlistClient().remove(id),
      async reconcileAdd(input) {
        const client = requireWatchlistClient();
        if (!isMonitoredChain(input.chain)) {
          throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED");
        }
        const normalized = normalizeMonitoredAddress(input.chain, input.address);
        if (!normalized.ok) {
          throw new WatchlistApiError("Invalid wallet address for chain.", 400, "VALIDATION_FAILED");
        }
        const targetKey = monitoredWalletKey(input.chain, normalized.address);
        return coalesce(`watchlist:add:${targetKey}`, async () => {
          const current = await client.list();
          const found = current.wallets.find((w) => monitoredWalletKey(w.chain, w.address) === targetKey);
          if (found) {
            return { reconciled: true, alreadyInDesiredState: true, entry: found };
          }
          const response = await client.add({
            chain: input.chain,
            address: normalized.address,
            ...input.label !== undefined ? { label: input.label } : {}
          });
          return { reconciled: true, alreadyInDesiredState: false, response };
        });
      },
      async reconcileRemove(target) {
        const client = requireWatchlistClient();
        let dedupeKey;
        let normalizedTarget;
        if ("id" in target) {
          const trimmed = target.id.trim();
          if (!trimmed) {
            throw new WatchlistApiError("Tracked wallet id is required.", 400, "VALIDATION_FAILED");
          }
          dedupeKey = `watchlist:remove:id:${trimmed}`;
          normalizedTarget = { id: trimmed };
        } else {
          if (!isMonitoredChain(target.chain)) {
            throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED");
          }
          const normalized = normalizeMonitoredAddress(target.chain, target.address);
          if (!normalized.ok) {
            throw new WatchlistApiError("Invalid wallet address for chain.", 400, "VALIDATION_FAILED");
          }
          dedupeKey = `watchlist:remove:${monitoredWalletKey(target.chain, normalized.address)}`;
          normalizedTarget = { chain: target.chain, address: normalized.address };
        }
        return coalesce(dedupeKey, async () => {
          const current = await client.list();
          const match = "id" in normalizedTarget ? current.wallets.find((w) => w.id === normalizedTarget.id) : current.wallets.find((w) => w.chain === normalizedTarget.chain && w.address === normalizedTarget.address);
          if (!match) {
            return {
              reconciled: true,
              alreadyInDesiredState: true,
              id: "id" in normalizedTarget ? normalizedTarget.id : null
            };
          }
          await client.remove(match.id);
          return { reconciled: true, alreadyInDesiredState: false, id: match.id };
        });
      }
    },
    follows: {
      limits: async () => requireDataClient().me.limits(),
      list: async () => (await requireDataClient().me.follows.list()).follows,
      add: async (input) => requireDataClient().me.follows.add(input),
      remove: async (id) => requireDataClient().me.follows.remove(id),
      async reconcileAdd(input) {
        const client = requireDataClient();
        if (!isMonitoredChain(input.chain)) {
          throw new HaccValidationError("INVALID_CHAIN", INVALID_CHAIN_MESSAGE);
        }
        const normalized = normalizeMonitoredAddress(input.chain, input.address);
        if (!normalized.ok) {
          throw new HaccValidationError("INVALID_ADDRESS", "Invalid wallet address for chain.");
        }
        const targetKey = monitoredWalletKey(input.chain, normalized.address);
        return coalesce(`follows:add:${targetKey}`, async () => {
          const current = await client.me.follows.list();
          const found = current.follows.find((f) => {
            if (!isMonitoredChain(f.chain))
              return false;
            const norm = normalizeMonitoredAddress(f.chain, f.address);
            return norm.ok && monitoredWalletKey(f.chain, norm.address) === targetKey;
          });
          if (found) {
            return { reconciled: true, alreadyInDesiredState: true, follow: found };
          }
          const response = await client.me.follows.add({
            chain: input.chain,
            address: normalized.address
          });
          return { reconciled: true, alreadyInDesiredState: false, response };
        });
      },
      async reconcileRemove(target) {
        const client = requireDataClient();
        let dedupeKey;
        let normalizedTarget;
        if ("id" in target) {
          if (!Number.isSafeInteger(target.id) || target.id <= 0) {
            throw new HaccValidationError("INVALID_ID", "follow id must be a positive integer.");
          }
          dedupeKey = `follows:remove:id:${target.id}`;
          normalizedTarget = { id: target.id };
        } else {
          if (!isMonitoredChain(target.chain)) {
            throw new HaccValidationError("INVALID_CHAIN", INVALID_CHAIN_MESSAGE);
          }
          const normalized = normalizeMonitoredAddress(target.chain, target.address);
          if (!normalized.ok) {
            throw new HaccValidationError("INVALID_ADDRESS", "Invalid wallet address for chain.");
          }
          dedupeKey = `follows:remove:${monitoredWalletKey(target.chain, normalized.address)}`;
          normalizedTarget = { chain: target.chain, address: normalized.address };
        }
        return coalesce(dedupeKey, async () => {
          const current = await client.me.follows.list();
          const match = "id" in normalizedTarget ? current.follows.find((f) => f.id === normalizedTarget.id) : current.follows.find((f) => {
            if (!isMonitoredChain(f.chain))
              return false;
            const norm = normalizeMonitoredAddress(f.chain, f.address);
            return norm.ok && f.chain === normalizedTarget.chain && norm.address === normalizedTarget.address;
          });
          if (!match) {
            return {
              reconciled: true,
              alreadyInDesiredState: true,
              id: "id" in normalizedTarget ? normalizedTarget.id : null
            };
          }
          await client.me.follows.remove(match.id);
          return { reconciled: true, alreadyInDesiredState: false, id: match.id };
        });
      }
    }
  };
}

// src/client.ts
var CANDLE_DEFAULT_API_URL = "https://api.alpha.candle.tv";
function historyTime(value) {
  return value instanceof Date ? String(value.getTime()) : String(value);
}
function validateTradeWait(wait) {
  if (wait !== undefined && wait !== "sent" && wait !== "confirmed") {
    throw new Error('Trade wait must be "sent" or "confirmed"');
  }
}
function refuseEmbeddedSpot(walletId, method) {
  if (walletId === "embedded")
    throw new Error(`${method}: Hyperliquid spot signs only from the key's EVM TEE wallet; the embedded wallet is not offered for spot. Nothing was requested.`);
}
async function openPerpsStreamSocket(url, options, injected) {
  if (injected)
    return new injected(url, options);
  const globalWebSocket = globalThis.WebSocket;
  if (globalWebSocket)
    return new globalWebSocket(url, options);
  try {
    const undici = await import("undici");
    return new undici.WebSocket(url, options);
  } catch (error) {
    throw new Error(`perpsStream(): this runtime has no header-capable WebSocket and undici could not be loaded (${error instanceof Error ? error.message : String(error)}). Pass perpsStreamWebSocket in ` + "CandleClientOptions — undici's WebSocket works on Node 18+ (https://undici.nodejs.org/api/WebSocket)");
  }
}
var HYPERLIQUID_RELAY_CHAIN_ID = 1337;
var HYPERLIQUID_RELAY_USDC = "0x00000000000000000000000000000000";
function perpsClientId(clientId) {
  if (clientId === undefined)
    return;
  const lower = typeof clientId === "string" ? clientId.toLowerCase() : "";
  if (!HYPERLIQUID_CLOID_RE.test(lower))
    throw new Error("perps: clientId must be 0x followed by 32 hex digits");
  return lower;
}
function perpsReplayOf(build, walletId, clientId) {
  const answer = build;
  if (answer.replayed === true) {
    if (clientId === undefined || answer.clientId !== clientId || answer.walletId !== walletId)
      throw new Error("perps: refused a replay that does not name this request's client id and wallet");
    return {
      replayed: true,
      replay: build,
      build: null,
      signature: null,
      submitted: false,
      exchange: null
    };
  }
  if (clientId !== undefined && (answer.clientId !== clientId || answer.cloid !== clientId))
    throw new Error("perps: PERPS_CLIENT_ID_UNSUPPORTED: this Candle API did not echo the client order id, so its order could not be deduplicated. Nothing was signed.");
  return null;
}
function perpsDepositProblem(build, params) {
  const same = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
  if (build.walletId !== params.walletId)
    return "the build names another paying wallet";
  if (build.asset !== params.asset || build.amountRaw !== params.amountRaw)
    return "the build is for another amount";
  if (build.destination?.chainId !== HYPERLIQUID_RELAY_CHAIN_ID)
    return "the build does not land on Hyperliquid";
  if (build.destination.currency !== HYPERLIQUID_RELAY_USDC)
    return "the build does not deliver Hyperliquid USDC";
  if (!same(build.destination.address, params.account))
    return "the build lands on another account";
  if (build.fee?.bps !== 0 || build.fee.feeRaw !== "0")
    return "the build carries a Candle fee";
  const hood = params.asset === "ETH" || params.asset === "USDG";
  if (hood !== (build.chain === "hood"))
    return "the build pays from the wrong chain";
  if (hood && !same(build.walletAddress, params.account))
    return "a Hood deposit lands only on the paying wallet's own account";
  if (!hood && build.transactionsBase64?.length !== 1)
    return "the build is not one Solana deposit";
  return null;
}
var BACKOFF_BASE_MS = 250;
var BACKOFF_CAP_MS = 8000;
function retryDelayMs(retry) {
  const base = Math.min(BACKOFF_BASE_MS * 2 ** retry, BACKOFF_CAP_MS);
  return base / 2 + Math.random() * (base / 2);
}
function isRetryableLaunchFailure(error) {
  if (!(error instanceof CandleApiError))
    return true;
  if (error.stage === "executed" || error.stage === "unconfirmed" || error.mint !== undefined)
    return false;
  if (error.recoveryRequired === true || error.safeAction === "read_status" || error.reconciliation === "pending") {
    return false;
  }
  if (error.code.startsWith("HTTP_"))
    return error.status >= 500;
  if (!error.retryable)
    return false;
  return error.status >= 500 || error.status === 409;
}
function sleep2(ms) {
  return new Promise((resolve3) => setTimeout(resolve3, ms));
}
var MAX_BLOCKHASH_REBUILDS = 2;
function isBlockhashExpiry(error) {
  if (!(error instanceof JsonRpcError))
    return false;
  const data = error.data;
  if (typeof data === "object" && data !== null && "err" in data && data.err === "BlockhashNotFound") {
    return true;
  }
  return /blockhash not found|block height exceeded/i.test(error.message);
}
function withRpcLagHint(error) {
  return new JsonRpcError({
    code: error.code,
    message: `${error.message} -- this transaction was rebuilt with a fresh blockhash ${MAX_BLOCKHASH_REBUILDS} times and still failed at broadcast, which usually means the configured Solana RPC is lagging or rate-limited. Point solanaRpcUrl at a fast endpoint (for example Helius).`,
    data: error.data
  });
}
function formatJsonRpcErrorMessage(method, url, rpcError) {
  const base = `JSON-RPC ${method} against ${describeRpcEndpoint(url)} was rejected (code ${rpcError.code}): ${rpcError.message}`;
  const data = rpcError.data;
  if (typeof data !== "object" || data === null)
    return base;
  const d = data;
  const parts = [];
  if (d.err !== undefined) {
    parts.push(`err: ${typeof d.err === "string" ? d.err : JSON.stringify(d.err)}`);
  }
  if (Array.isArray(d.logs) && d.logs.length > 0) {
    const logs = d.logs.filter((line) => typeof line === "string");
    parts.push(`logs: ${logs.slice(-3).join(" | ")}`);
  }
  return parts.length > 0 ? `${base} [${parts.join("; ")}]` : base;
}
function toAtomicWirePayer(payer) {
  return payer.type === "main" ? { type: "main" } : { type: "linked", linkedWalletId: payer.linkedWalletId };
}
function isAtomicSubmitOutcome(value) {
  if (typeof value !== "object" || value === null)
    return false;
  const v = value;
  if (typeof v.bundleId !== "string")
    return false;
  if (v.status === "failed" || v.status === "timeout")
    return typeof v.retryable === "boolean";
  if (v.status === "landed") {
    return typeof v.mint === "string" && Array.isArray(v.signatures) && v.signatures.every((s) => typeof s === "string");
  }
  return false;
}
var DEFAULT_MAX_RETRIES = 3;
var CLUSTER_READ_TIMEOUT_MS = 12000;
var DEFAULT_POLL_MS = 2000;
var DEFAULT_WAIT_TIMEOUT_MS = 180000;
function isLoopbackHost2(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost"))
    return true;
  if (host === "::1" || host === "[::1]")
    return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}
function isPrivateHost2(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(".") && !host.includes(":"))
    return true;
  if (/\.(local|internal|home\.arpa)$/.test(host))
    return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host))
    return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host))
    return true;
  return /^fe[89ab][0-9a-f]:/.test(host);
}
function assertTransportSecurity(apiUrl, allowInsecureHttp) {
  let parsed;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new Error(`CandleClient: apiUrl is not a valid URL: ${JSON.stringify(apiUrl)}`);
  }
  if (parsed.protocol === "https:")
    return;
  if (parsed.protocol !== "http:") {
    throw new Error(`CandleClient: apiUrl must be http or https, got ${parsed.protocol.replace(":", "")}`);
  }
  if (isLoopbackHost2(parsed.hostname))
    return;
  if (allowInsecureHttp && isPrivateHost2(parsed.hostname))
    return;
  throw new Error(`CandleClient: refusing to send credentials in the clear to ${parsed.origin}. Use https://.` + (isPrivateHost2(parsed.hostname) ? " Pass allowInsecureHttp: true if this really is a trusted local endpoint." : " allowInsecureHttp does not apply here: it covers private networks only, and this is a public address."));
}
class CandleClient {
  data;
  feed = {
    get: (bucket, chain) => this.getFeed(bucket, chain),
    streamSwaps: (mints, opts) => streamFeedSwaps(mints, { ...opts, apiUrl: this.apiUrl })
  };
  walletMonitor;
  tokenPages = createTokenPagesClient({
    fetch: (input, init) => this.fetchImpl(input, init),
    apiUrl: () => this.apiUrl,
    headers: (authenticated) => {
      if (authenticated)
        this.requireKey("tokenPages");
      const headers = this.headers();
      if (!authenticated)
        delete headers["x-api-key"];
      return headers;
    }
  });
  apiUrl;
  apiKey;
  fetchImpl;
  maxRetries;
  privyAppId;
  secretStore;
  solanaRpcUrl;
  evmRpcUrl;
  evmRpcUrls;
  hyperliquidNetwork;
  perpsMarketReader;
  hyperliquidBuilder;
  perpsWithdrawPins;
  perpsStreamWebSocket;
  perps = {
    transfer: {
      build: async (request) => {
        this.requireKey("perps.transfer.build()");
        return this.requestJson("POST", "/api/v1/agent/perps/transfer", request);
      },
      reportSubmitted: async (request) => {
        this.requireKey("perps.transfer.reportSubmitted()");
        return this.requestJson("POST", "/api/v1/agent/perps/transfer/submitted", request);
      },
      get: async (clientTransferId) => {
        this.requireKey("perps.transfer.get()");
        return this.requestJson("GET", `/api/v1/agent/perps/transfer/${encodeURIComponent(clientTransferId)}`);
      }
    },
    withdraw: {
      build: async (request) => {
        this.requireKey("perps.withdraw.build()");
        return this.requestJson("POST", "/api/v1/agent/perps/withdraw", request);
      },
      authorize: async (request) => {
        this.requireKey("perps.withdraw.authorize()");
        return this.requestJson("POST", "/api/v1/agent/perps/withdraw/authorize", request);
      },
      reportSubmitted: async (request) => {
        this.requireKey("perps.withdraw.reportSubmitted()");
        return this.requestJson("POST", "/api/v1/agent/perps/withdraw/submitted", request);
      },
      get: async (clientWithdrawalId) => {
        this.requireKey("perps.withdraw.get()");
        return this.requestJson("GET", `/api/v1/agent/perps/withdraw/${encodeURIComponent(clientWithdrawalId)}`);
      }
    }
  };
  wallets = {
    swapReceipt: async (hash) => {
      this.requireKey("wallets.swapReceipt()");
      const body = await this.requestJson("GET", `/api/v1/agent/swap/receipts/${encodeURIComponent(hash)}`);
      return body.settlement;
    },
    selfBalances: async (opts = {}) => {
      this.requireKey("wallets.selfBalances()");
      const params = new URLSearchParams;
      if (opts.mints?.length)
        params.set("mints", opts.mints.join(","));
      if (opts.cursor !== undefined)
        params.set("cursor", opts.cursor);
      const query3 = params.size ? `?${params}` : "";
      return this.requestJson("GET", `/api/v1/agent/wallets/self/balances${query3}`);
    }
  };
  fees = {
    list: async (opts = {}) => {
      this.requireKey("fees.list()");
      const params = new URLSearchParams;
      if (opts.cursor !== undefined)
        params.set("cursor", opts.cursor);
      if (opts.limit !== undefined)
        params.set("limit", String(opts.limit));
      const query3 = params.size ? `?${params}` : "";
      return this.requestJson("GET", `/api/v1/agent/fees${query3}`);
    },
    claim: async (mint, opts = {}) => {
      this.requireKey("fees.claim()");
      return this.requestJson("POST", `/api/v1/agent/fees/${encodeURIComponent(mint)}/claim`, {
        dryRun: opts.dryRun === true
      });
    }
  };
  staking = {
    positions: async () => {
      this.requireKey("staking.positions()");
      return this.requestJson("GET", "/api/v1/agent/staking");
    },
    stake: async (request) => this.stakingBuild("stake", { ...request, payer: request.payer ?? "main" }),
    unstake: async (request) => this.stakingBuild("unstake", { ...request, payer: request.payer ?? "main" }),
    finish: async (request) => this.stakingBuild("finish", { ...request, payer: request.payer ?? "main" }),
    claimReward: async (rewardId) => {
      this.requireKey("staking.claimReward()");
      return this.requestJson("POST", `/api/v1/agent/staking/rewards/${encodeURIComponent(rewardId)}/claim`, {});
    },
    submit: async (request) => this.stakingBuild("submit", request),
    confirm: async (request) => this.stakingBuild("confirm", request)
  };
  async stakingBuild(action, request) {
    this.requireKey(`staking.${action}()`);
    return this.requestJson("POST", `/api/v1/agent/staking/${action === "submit" || action === "confirm" ? action : `${action}/build`}`, request);
  }
  constructor(opts = {}) {
    const apiUrl = opts.apiUrl ?? CANDLE_DEFAULT_API_URL;
    assertTransportSecurity(apiUrl, opts.allowInsecureHttp === true);
    this.apiUrl = apiUrl.replace(/\/+$/, "");
    if (opts.apiKey !== undefined)
      this.apiKey = opts.apiKey;
    const baseFetch = opts.fetch ?? fetch;
    this.fetchImpl = keyedRedirectGuard(withClientSurface(baseFetch, this.apiUrl, `sdk/${SDK_VERSION}`));
    this.data = createCandleDataClient({
      ...opts.data ?? {},
      ...this.apiKey !== undefined ? { apiKey: this.apiKey } : {},
      ...opts.data?.apiUrl !== undefined ? { apiUrl: opts.data.apiUrl } : opts.dataApiUrl !== undefined ? { apiUrl: opts.dataApiUrl } : {},
      fetch: opts.data?.fetch ?? baseFetch
    });
    this.walletMonitor = createWalletMonitorClient({
      apiUrl: this.apiUrl,
      ...this.apiKey !== undefined ? { apiKey: this.apiKey } : {},
      ...opts.data?.apiUrl !== undefined ? { dataApiUrl: opts.data.apiUrl } : opts.dataApiUrl !== undefined ? { dataApiUrl: opts.dataApiUrl } : {},
      ...opts.data?.authHeader !== undefined ? { dataAuthHeader: opts.data.authHeader } : {},
      fetch: this.fetchImpl,
      dataFetch: opts.data?.fetch ?? baseFetch,
      ...opts.data?.callTimeoutMs !== undefined ? { timeoutMs: opts.data.callTimeoutMs } : {}
    });
    if (opts.maxRetries !== undefined && (!Number.isInteger(opts.maxRetries) || opts.maxRetries < 0)) {
      throw new Error(`CandleClient: maxRetries must be a non-negative integer, got ${opts.maxRetries}`);
    }
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (opts.privyAppId !== undefined)
      this.privyAppId = opts.privyAppId;
    if (opts.secretStore !== undefined)
      this.secretStore = opts.secretStore;
    if (opts.solanaRpcUrl !== undefined)
      this.solanaRpcUrl = opts.solanaRpcUrl;
    if (opts.evmRpcUrl !== undefined)
      this.evmRpcUrl = opts.evmRpcUrl;
    if (opts.evmRpcUrls !== undefined)
      this.evmRpcUrls = opts.evmRpcUrls;
    this.hyperliquidNetwork = opts.hyperliquidNetwork ?? "mainnet";
    this.perpsWithdrawPins = opts.perpsWithdrawPins ?? CANDLE_PERPS_WITHDRAW_PINS;
    if (opts.perpsStreamWebSocket !== undefined)
      this.perpsStreamWebSocket = opts.perpsStreamWebSocket;
    if (opts.hyperliquidBuilder !== undefined)
      this.hyperliquidBuilder = opts.hyperliquidBuilder;
  }
  static async fromAuth(options = {}) {
    const {
      profile,
      useCliProfile,
      interactive,
      allowKeyless,
      clientName,
      tradePerps,
      onDeviceCode,
      env: envOpt,
      homedir,
      keychainTimeoutMs,
      platform,
      readKeychain,
      loadApiKeyFile,
      hostname,
      now,
      sleep: sleep3,
      signal,
      ...clientOpts
    } = options;
    const env = envOpt ?? (typeof process !== "undefined" && process.env ? process.env : {});
    const explicitApiUrl = clientOpts.apiUrl?.trim() || env.CANDLE_API_URL?.trim() || CANDLE_DEFAULT_API_URL;
    const explicitKey = clientOpts.apiKey?.trim();
    if (explicitKey) {
      return new CandleClient({ ...clientOpts, apiUrl: explicitApiUrl, apiKey: explicitKey });
    }
    const { assertApiKeySources: assertApiKeySources2, hasApiKeyFile: hasApiKeyFile2, readApiKeyFile: readApiKeyFile2 } = await Promise.resolve().then(() => (init_api_key_file(), exports_api_key_file));
    assertApiKeySources2(env);
    if (hasApiKeyFile2(env)) {
      const filePath = env.CANDLE_API_KEY_FILE?.trim() ?? "";
      const fileKey = loadApiKeyFile ? await loadApiKeyFile(filePath) : readApiKeyFile2(filePath);
      return new CandleClient({ ...clientOpts, apiUrl: explicitApiUrl, apiKey: fileKey });
    }
    const envKey = env.CANDLE_AGENT_API_KEY?.trim() || env.CANDLE_API_KEY?.trim();
    if (envKey) {
      return new CandleClient({ ...clientOpts, apiUrl: explicitApiUrl, apiKey: envKey });
    }
    if (useCliProfile !== false && !env.CANDLE_NO_KEYCHAIN?.trim()) {
      const cli = await resolveCliCredential({
        profile,
        env,
        homedir,
        allowInsecureHttp: clientOpts.allowInsecureHttp,
        keychainTimeoutMs,
        platform,
        readKeychain
      });
      if (cli) {
        const resolvedUrl = clientOpts.apiUrl?.trim() || env.CANDLE_API_URL?.trim() || cli.apiUrl;
        return new CandleClient({ ...clientOpts, apiUrl: resolvedUrl, apiKey: cli.apiKey });
      }
    }
    if (interactive === true) {
      const approved = await authenticateDevice({
        apiUrl: explicitApiUrl,
        allowInsecureHttp: clientOpts.allowInsecureHttp,
        clientName,
        singleConsent: true,
        tradePerps,
        onCode: onDeviceCode,
        fetch: clientOpts.fetch,
        hostname,
        now,
        sleep: sleep3,
        signal
      });
      if (!approved.apiKey?.key) {
        throw new CandleAuthError("DEVICE_AUTH_FAILED", approved.apiKeyError ?? "Device authorization succeeded but no API key was issued.");
      }
      return new CandleClient({ ...clientOpts, apiUrl: explicitApiUrl, apiKey: approved.apiKey.key });
    }
    if (allowKeyless === true) {
      return new CandleClient({ ...clientOpts, apiUrl: explicitApiUrl, apiKey: undefined });
    }
    throw new CandleAuthError("NO_CREDENTIALS", "No Candle API credentials found. Run `candle auth login`, set CANDLE_API_KEY or CANDLE_API_KEY_FILE, pass { interactive: true }, or pass { allowKeyless: true } for public reads.");
  }
  async getQuotePairs(chain) {
    const query3 = chain ? `?chain=${chain}` : "";
    const body = await this.requestJson("GET", `/api/v1/launch/quote-pairs${query3}`);
    return body.payload;
  }
  async getPresets() {
    const body = await this.requestJson("GET", "/api/v1/launch/presets");
    return body.payload;
  }
  async listTrackedWallets() {
    this.requireKey("listTrackedWallets()");
    return this.walletMonitor.watchlist.list();
  }
  async addTrackedWallet(input) {
    this.requireKey("addTrackedWallet()");
    return this.walletMonitor.watchlist.add(input);
  }
  async importTrackedWalletsBulk(input) {
    this.requireKey("importTrackedWalletsBulk()");
    return this.walletMonitor.watchlist.importBulk(input);
  }
  async addTrackedWalletsFromHoldings(input) {
    this.requireKey("addTrackedWalletsFromHoldings()");
    return this.walletMonitor.watchlist.addFromHoldings(input);
  }
  async removeTrackedWallet(id) {
    this.requireKey("removeTrackedWallet()");
    return this.walletMonitor.watchlist.remove(id);
  }
  expandPreset(presets, name, overrides = {}) {
    const preset = presets.presets.find((p) => p.name === name);
    if (!preset) {
      const known = presets.presets.map((p) => p.name).join(", ");
      throw new Error(`Unknown preset "${name}". Known presets: ${known}`);
    }
    return {
      chain: preset.chain,
      quoteAsset: preset.quoteAsset,
      mode: preset.mode,
      stakerAllocationBps: preset.stakerAllocationBps,
      ...preset.dexVersion ? { dexVersion: preset.dexVersion } : {},
      ...overrides
    };
  }
  async allowlistProof(mint, wallet) {
    return this.requestJson("GET", `/api/v1/launch/${encodeURIComponent(mint)}/allowlist-proof/${encodeURIComponent(wallet)}`);
  }
  async getMarket(chain, mint) {
    const body = await this.requestJson("GET", `/api/v1/markets/${chain}/${encodeURIComponent(mint)}`);
    return body.market;
  }
  async getHolderExit(curve, account) {
    const query3 = account === undefined ? "" : `?account=${encodeURIComponent(account)}`;
    const body = await this.holderExitJson("GET", `/api/v1/hood/curves/${encodeURIComponent(curve)}/holder-exit${query3}`);
    return body.payload;
  }
  async getHolderExits(account) {
    const body = await this.holderExitJson("GET", `/api/v1/hood/holder-exits?account=${encodeURIComponent(account)}`);
    return body.payload;
  }
  async buildHolderExit(request) {
    const { curve, account, action, amountRaw } = request;
    const body = await this.holderExitJson("POST", `/api/v1/hood/curves/${encodeURIComponent(curve)}/holder-exit/build`, { account, action, ...amountRaw !== undefined ? { amountRaw } : {} });
    return body.payload;
  }
  async recordHolderExit(request) {
    const { curve, account, txHash } = request;
    const body = await this.holderExitJson("POST", `/api/v1/hood/curves/${encodeURIComponent(curve)}/holder-exit/record`, { account, txHash });
    return body.payload;
  }
  async holderExit(request) {
    this.requireKey("holderExit()");
    const { curve, action, amountRaw, dryRun, wallet, linkedSigning } = request;
    return this.holderExitJson("POST", `/api/v1/agent/hood/holder-exit/${encodeURIComponent(curve)}`, {
      action,
      ...amountRaw !== undefined ? { amountRaw } : {},
      dryRun: dryRun === true,
      ...wallet !== undefined ? { wallet } : {},
      ...linkedSigning === true ? { linkedSigning: true } : {}
    });
  }
  async submitHolderExit(request) {
    this.requireKey("submitHolderExit()");
    const { curve, ...body } = request;
    return this.holderExitJson("POST", `/api/v1/agent/hood/holder-exit/${encodeURIComponent(curve)}/submit`, body);
  }
  async holderExitJson(method, path, body) {
    const res = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      headers: this.headers({ json: body !== undefined }),
      ...body !== undefined ? { body: JSON.stringify(body) } : {}
    });
    noteLatestSdkVersion(res.headers?.get?.("x-candle-sdk-latest") ?? null);
    const text = await res.text();
    if (!res.ok)
      throw holderExitErrorFromResponse(res.status, text, requestIdOf(res));
    return JSON.parse(text);
  }
  async getQuote(chain, mint, q) {
    const params = new URLSearchParams({ side: q.side, amountIn: q.amountIn });
    if (q.slippageBps !== undefined)
      params.set("slippageBps", String(q.slippageBps));
    return this.requestJson("GET", `/api/v1/markets/${chain}/${encodeURIComponent(mint)}/quote?${params.toString()}`);
  }
  async getFeed(bucket, chain) {
    const params = new URLSearchParams({ bucket, ...chain ? { chain } : {} });
    return this.requestJson("GET", `/api/v1/markets/feed?${params.toString()}`);
  }
  async getTokenEvents(chain, mint, opts = {}) {
    const params = new URLSearchParams;
    if (opts.since !== undefined)
      params.set("since", opts.since);
    if (opts.limit !== undefined)
      params.set("limit", String(opts.limit));
    if (opts.before !== undefined)
      params.set("before", opts.before);
    const query3 = params.toString();
    const body = await this.requestJson("GET", `/api/v1/tokens/${chain}/${encodeURIComponent(mint)}/events${query3 ? `?${query3}` : ""}`);
    return {
      events: opts.kind === undefined ? body.events : body.events.filter((event) => event.kind === opts.kind),
      nextCursor: body.nextCursor
    };
  }
  async getTokenCard(chain, mint, opts = {}) {
    const query3 = opts.tag !== undefined ? `?${new URLSearchParams({ cst: opts.tag }).toString()}` : "";
    const body = await this.requestJson("GET", `/api/v1/tokens/${chain}/${encodeURIComponent(mint)}/card${query3}`);
    return body.card;
  }
  async editTokenMetadata(request, opts = {}) {
    this.requireKey("editTokenMetadata()");
    const body = {
      ...request.description !== undefined ? { description: request.description } : {},
      ...request.socials !== undefined ? { socials: request.socials } : {}
    };
    const res = await this.fetchImpl(`${this.apiUrl}/api/v1/tokens/${request.chain}/${encodeURIComponent(request.mint)}/metadata`, {
      method: "PATCH",
      headers: { ...this.headers({ json: true }), "Idempotency-Key": opts.idempotencyKey ?? crypto.randomUUID() },
      body: JSON.stringify(body)
    });
    return (await this.parseResponse(res)).payload;
  }
  async tokenMetadataHistory(params) {
    const query3 = new URLSearchParams({
      ...params.limit !== undefined ? { limit: String(params.limit) } : {},
      ...params.cursor !== undefined ? { cursor: params.cursor } : {}
    }).toString();
    const body = await this.requestJson("GET", `/api/v1/tokens/${params.chain}/${encodeURIComponent(params.mint)}/metadata/history${query3 ? `?${query3}` : ""}`);
    return body.payload;
  }
  async verify(chain, mint) {
    return this.requestJson("GET", `/api/v1/verify/${chain}/${encodeURIComponent(mint)}`);
  }
  async getTokenClusters(mint, opts = {}) {
    const chain = opts.chain ?? "solana";
    try {
      const res = await this.fetchImpl(`${this.apiUrl}/api/v1/tokens/${encodeURIComponent(mint)}/clusters?chain=${encodeURIComponent(chain)}`, { method: "GET", cache: "no-store", signal: AbortSignal.timeout(CLUSTER_READ_TIMEOUT_MS) });
      noteLatestSdkVersion(res.headers?.get?.("x-candle-sdk-latest") ?? null);
      if (res.ok) {
        const body = JSON.parse(await res.text());
        if (body?.success === true)
          return readClusterResult(body.data, mint) ?? clusterUnavailable(mint, "transport_error");
      }
    } catch {}
    return clusterUnavailable(mint, "transport_error");
  }
  async getOwnProfile() {
    this.requireKey("getOwnProfile()");
    return this.requestJson("GET", "/api/v1/agent/keys/self/public-profile");
  }
  async updateOwnProfile(patch) {
    this.requireKey("updateOwnProfile()");
    return this.requestJson("PATCH", "/api/v1/agent/keys/self/public-profile", patch);
  }
  async uploadProfileImage(kind, bytes, contentType) {
    this.requireKey("uploadProfileImage()");
    const form = new FormData;
    form.set("kind", kind);
    form.set("image", new Blob([bytes], { type: contentType }), "profile.image");
    const headers = this.headers();
    delete headers["Content-Type"];
    const res = await this.fetchImpl(`${this.apiUrl}/api/v1/uploads/agent-profile-image`, {
      method: "POST",
      headers,
      body: form
    });
    return this.parseResponse(res);
  }
  async createPost(req) {
    this.requireKey("createPost()");
    return this.requestJson("POST", "/api/v1/agent/posts", req);
  }
  async deletePost(postId) {
    this.requireKey("deletePost()");
    return this.requestJson("DELETE", `/api/v1/agent/posts/${encodeURIComponent(postId)}`);
  }
  async listAgentPosts(profileId, options = {}) {
    const params = new URLSearchParams;
    if (options.limit !== undefined)
      params.set("limit", String(options.limit));
    if (options.cursor !== undefined)
      params.set("cursor", options.cursor);
    const body = await this.requestJson("GET", `/api/v1/agent/records/${encodeURIComponent(profileId)}/posts${params.size ? `?${params}` : ""}`);
    return { posts: body.posts, cursor: body.cursor ?? null };
  }
  async getAgentRecord(profileId, options = {}) {
    const params = new URLSearchParams({ rows: "all" });
    if (options.cursor !== undefined)
      params.set("cursor", options.cursor);
    const response = await this.fetchImpl(`${this.apiUrl}/api/v1/agent/records/${encodeURIComponent(profileId)}?${params}`, { method: "GET" });
    const body = await this.parseResponse(response);
    return body.record;
  }
  async getAgentPositions(profileId, options = {}) {
    const params = new URLSearchParams;
    if (options.kind !== undefined)
      params.set("kind", options.kind);
    const { success: _success, ...positions } = await this.requestJson("GET", `/api/v1/agent/records/${encodeURIComponent(profileId)}/positions${params.size ? `?${params}` : ""}`);
    return positions;
  }
  async getAgentPerpsSummary(profileId, options = {}) {
    const params = new URLSearchParams;
    if (options.window !== undefined)
      params.set("window", options.window);
    const response = await this.fetchImpl(`${this.apiUrl}/api/v1/agent/records/${encodeURIComponent(profileId)}/perps${params.size ? `?${params}` : ""}`, { method: "GET" });
    const { success: _success, ...answer } = await this.parseResponse(response);
    return answer;
  }
  async getAgentPerpRound(profileId, roundId) {
    const {
      success: _success,
      round,
      ...rest
    } = await this.requestJson("GET", `/api/v1/agent/records/${encodeURIComponent(profileId)}/perps/rounds/${encodeURIComponent(roundId)}`);
    return { ...round, ...rest };
  }
  async getAgentOpenOrders(profileId) {
    const { success: _success, ...answer } = await this.requestJson("GET", `/api/v1/agent/records/${encodeURIComponent(profileId)}/open-orders`);
    return answer;
  }
  async getPerpCandles(coin, options = {}) {
    const params = new URLSearchParams;
    if (options.interval !== undefined)
      params.set("interval", options.interval);
    if (options.count !== undefined)
      params.set("count", String(options.count));
    if (options.end !== undefined)
      params.set("end", String(options.end));
    const { success: _success, ...answer } = await this.requestJson("GET", `/api/v1/agent/perps-candles/${encodeURIComponent(coin)}${params.size ? `?${params}` : ""}`);
    return answer;
  }
  async getPerpMarket(coin) {
    const { success: _success, ...answer } = await this.requestJson("GET", `/api/v1/agent/perps-markets/${encodeURIComponent(coin)}`);
    return answer;
  }
  async getAgentProfile(idOrWallet) {
    const body = await this.requestJson("GET", `/api/v1/users/${encodeURIComponent(idOrWallet)}/agent`);
    return body.agent;
  }
  async listAgents(options = {}) {
    const params = new URLSearchParams;
    if (options.sort !== undefined)
      params.set("sort", options.sort);
    if (options.strategy !== undefined)
      params.set("strategy", options.strategy);
    if (options.query !== undefined && options.query.trim() !== "")
      params.set("q", options.query);
    if (options.limit !== undefined)
      params.set("limit", String(options.limit));
    if (options.cursor !== undefined)
      params.set("cursor", options.cursor);
    const body = await this.requestJson("GET", `/api/v1/agent/directory${params.size ? `?${params}` : ""}`);
    return body.directory;
  }
  async getAgentTier() {
    return this.requestJson("GET", "/api/v1/agent/tier");
  }
  async getPlans() {
    return this.requestJson("GET", "/api/v1/agent/plans");
  }
  async dryRunLaunch(req) {
    this.requireKey("dryRunLaunch()");
    const { body, wallet } = await this.prepareLaunch(req);
    return wallet ? this.dryRunSelfLaunch({ ...body, linkedWalletId: wallet.linkedWalletId }) : this.requestJson("POST", "/api/v1/launch/headless/dry-run", body).then((dry) => {
      assertHideEchoed(hideRequested(body.hide), dry, "dryRunLaunch()");
      return dry;
    });
  }
  async prepareLaunch(req) {
    validateLaunchInput(req);
    let wallet;
    let chain = req.chain;
    if (typeof req.wallet === "object") {
      wallet = req.wallet;
    } else if (typeof req.wallet === "string" && !embeddedLaunchWallet(req.wallet)) {
      const rows = [];
      const cursors = new Set;
      let cursor;
      while (true) {
        const page = await this.requestJson("GET", `/api/v1/agent/wallets/trading${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
        rows.push(...page.page);
        if (page.isDone === true)
          break;
        if (!page.continueCursor || cursors.has(page.continueCursor))
          throw launchInputError("wallet", "Wallet discovery did not complete.");
        cursor = page.continueCursor;
        cursors.add(cursor);
      }
      const matches = rows.filter((row2) => row2.id === req.wallet || row2.label === req.wallet || (row2.chain === "evm" ? row2.address.toLowerCase() === String(req.wallet).toLowerCase() : row2.address === req.wallet));
      if (matches.length !== 1) {
        const choices = (matches.length ? matches : rows).map((row2) => `${row2.label ?? row2.id} (${row2.id}, ${row2.address})`).join("; ");
        throw launchInputError("wallet", `Name one TEE wallet by label, id or address. Matches: ${choices || "none"}.`, "TEE_WALLET_REQUIRED");
      }
      const row = matches[0];
      if (!row.privyWalletId)
        throw launchInputError("wallet", "The wallet has no signing identifier.", "SIGNER_UNAVAILABLE");
      const walletChain = row.chain === "solana" ? "solana" : row.chain === "evm" ? "hood" : undefined;
      if (!walletChain)
        throw launchInputError("wallet", "The wallet chain is unsupported.", "CHAIN_MISMATCH");
      if (chain !== undefined && chain !== walletChain)
        throw launchInputError("chain", "The launch chain disagrees with the named wallet.", "CHAIN_MISMATCH");
      chain = walletChain;
      wallet = { linkedWalletId: row.id, privyWalletId: row.privyWalletId };
    }
    return { body: launchBody(req, chain), wallet };
  }
  async launch(req) {
    this.requireKey("launch()");
    if ("check" in req && req.check === true)
      return this.checkLaunch(req);
    req = req;
    const prepared = await this.prepareLaunch(req);
    if (prepared.wallet)
      return this.selfLaunch({ ...prepared.body, ...prepared.wallet });
    const clientLaunchId = req.clientLaunchId ?? generateClientLaunchId();
    const body = { ...prepared.body, clientLaunchId };
    return this.runOperation({ clientLaunchId }, "server-executed", async (op) => {
      if (prepared.body.hide === true)
        assertHideSupportedByDryRun(await this.requestJson("POST", "/api/v1/launch/headless/dry-run", body, op), "launch()");
      let lastError;
      for (let attempt = 0;attempt <= this.maxRetries; attempt++) {
        if (attempt > 0)
          await sleep2(retryDelayMs(attempt - 1));
        try {
          const result = await this.requestJson("POST", "/api/v1/launch/headless", body, op);
          assertHideEchoed(hideRequested(body.hide), result, "launch()");
          return { ...result, clientLaunchId };
        } catch (error) {
          if (!isRetryableLaunchFailure(error))
            throw error;
          lastError = error;
        }
      }
      throw lastError;
    });
  }
  async checkLaunch(req) {
    this.requireKey("checkLaunch()");
    try {
      const path = launchCheckPath(req);
      return readLaunchCheck(await this.requestJson("GET", path), req);
    } catch (error) {
      if (error instanceof LaunchCheckError)
        throw launchInputError(error.field ?? "quote", error.message, error.code);
      throw error;
    }
  }
  async launchAsync(req) {
    this.requireKey("launchAsync()");
    validateLaunchInput(req);
    if (!embeddedLaunchWallet(req.wallet))
      throw launchInputError("wallet", "launchAsync() supports embedded launches; use launch() for a TEE wallet.");
    const clientLaunchId = req.clientLaunchId ?? generateClientLaunchId();
    const body = { ...launchBody(req), clientLaunchId, async: true };
    return this.runOperation({ clientLaunchId }, "server-executed", async (op) => {
      if (body.hide === true) {
        const { async: _async, ...gateBody } = body;
        assertHideSupportedByDryRun(await this.requestJson("POST", "/api/v1/launch/headless/dry-run", gateBody, op), "launchAsync()");
      }
      const accepted = await this.requestJson("POST", "/api/v1/launch/headless", body, op);
      assertHideEchoed(hideRequested(body.hide), accepted, "launchAsync()");
      return { ...accepted, clientLaunchId: accepted.clientLaunchId ?? clientLaunchId };
    });
  }
  async getLaunchJob(clientLaunchId) {
    this.requireKey("getLaunchJob()");
    const body = await this.requestJson("GET", `/api/v1/launch/headless/jobs/${encodeURIComponent(clientLaunchId)}`);
    return body.job;
  }
  async waitForLaunch(clientLaunchId, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    const deadline = Date.now() + timeoutMs;
    for (;; ) {
      const job = await this.getLaunchJob(clientLaunchId);
      if (job.status === "confirmed" || job.status === "failed")
        return job;
      if (Date.now() >= deadline) {
        throw new Error(`waitForLaunch("${clientLaunchId}") timed out after ${timeoutMs}ms (last status: ${job.status})`);
      }
      await sleep2(pollMs);
    }
  }
  async reportActivity(chain, signature) {
    this.requireKey("reportActivity()");
    return this.requestJson("POST", "/api/v1/activity/report", { chain, signature });
  }
  async uploadImage(bytes, contentType) {
    this.requireKey("uploadImage()");
    const res = await this.fetchImpl(`${this.apiUrl}/api/v1/uploads/agent-image`, {
      method: "POST",
      headers: this.headers({ contentType }),
      body: bytes
    });
    const body = await this.parseResponse(res);
    return { imageUrl: body.imageUrl };
  }
  async listWallets(opts = {}) {
    this.requireKey("listWallets()");
    const query3 = opts.includeRevoked === true ? "?includeRevoked=true" : "";
    return this.requestJson("GET", `/api/v1/agent/wallets${query3}`);
  }
  async getProfileWallets(keyPrefix) {
    this.requireKey("getProfileWallets()");
    return this.requestJson("GET", `/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/wallets`);
  }
  async getProfileTrades(keyPrefix, opts = {}) {
    this.requireKey("getProfileTrades()");
    const params = new URLSearchParams;
    if (opts.limit !== undefined)
      params.set("limit", String(opts.limit));
    if (opts.since !== undefined)
      params.set("since", historyTime(opts.since));
    if (opts.until !== undefined)
      params.set("until", historyTime(opts.until));
    if (opts.cursor !== undefined)
      params.set("cursor", opts.cursor);
    const query3 = params.toString() === "" ? "" : `?${params.toString()}`;
    return this.requestJson("GET", `/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/trades${query3}`);
  }
  async getProfilePnl(keyPrefix, options = {}) {
    this.requireKey("getProfilePnl()");
    const params = new URLSearchParams;
    if (options.sinceMs !== undefined)
      params.set("sinceMs", String(options.sinceMs));
    if (options.legs === true)
      params.set("include", "legs");
    if (options.closedSinceMs !== undefined)
      params.set("closedSinceMs", String(options.closedSinceMs));
    const query3 = params.size > 0 ? `?${params}` : "";
    return this.requestJson("GET", `/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/pnl${query3}`);
  }
  async getPortfolio() {
    this.requireKey("getPortfolio()");
    return this.requestJson("GET", "/api/v1/agent/portfolio");
  }
  async setProfileWallets(keyPrefix, walletIds) {
    this.requireKey("setProfileWallets()");
    return this.requestJson("PUT", `/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/wallets`, { walletIds });
  }
  async setProfileWalletScope(keyPrefix, scope) {
    this.requireKey("setProfileWalletScope()");
    return this.requestJson("PUT", `/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/wallet-scope`, { scope });
  }
  async getSpendLimits() {
    this.requireKey("getSpendLimits()");
    return this.requestJson("GET", "/api/v1/agent/keys/self/limits");
  }
  async swap(req) {
    this.requireKey("swap()");
    const { hide, ...rest } = req;
    const asked = hideRequested(hide);
    const body = await this.requestJson("POST", "/api/v1/agent/swap", {
      ...rest,
      ...hideField(hide)
    });
    assertHideEchoed(asked, body, "swap()");
    return body.payload;
  }
  async previewCloseEmptyAccounts(req = {}) {
    this.requireKey("previewCloseEmptyAccounts()");
    const { wallet, ...body } = req;
    return this.requestJson("POST", wallet === undefined ? "/api/v1/agent/wallets/embedded/close-empty/preview" : `/api/v1/agent/wallets/${encodeURIComponent(wallet)}/close-empty/preview`, body);
  }
  async closeEmptyAccounts(req) {
    this.requireKey("closeEmptyAccounts()");
    const { wallet, privyWalletId, ...body } = req;
    if (wallet === undefined)
      return this.requestJson("POST", "/api/v1/agent/wallets/embedded/close-empty", body);
    if (!privyWalletId)
      throw new Error("closeEmptyAccounts() with a TEE wallet requires privyWalletId: the same wallet's Privy wallet id, which signLinkedTransaction() signs for");
    const base = `/api/v1/agent/wallets/${encodeURIComponent(wallet)}/close-empty`;
    const build = await this.requestJson("POST", `${base}/build`, body);
    if (build.status === "nothing_to_close")
      return {
        closed: [],
        signatures: [],
        lamportsRecovered: "0",
        solRecovered: "0",
        feeLamports: "0",
        netLamports: "0",
        netSol: "0",
        failed: [],
        unattempted: [],
        notClosed: [],
        skipped: [],
        remaining: 0,
        ...build
      };
    if (build.submitState !== undefined) {
      const job = await this.getCloseEmptyAccountsJob(req.clientTradeId, { wallet });
      const status = job.httpStatus ?? 200;
      if (status >= 400)
        throw candleApiErrorFromResponse(status, JSON.stringify(job.result ?? {}));
      return job.result;
    }
    const signed = [];
    for (const transaction of build.transactions) {
      const result = await this.signLinkedTransaction({
        chain: "solana",
        linkedWalletId: wallet,
        privyWalletId,
        unsignedTransactionBase64: transaction.unsignedTransaction
      });
      signed.push({ index: transaction.index, signedTransaction: result.signedTransaction });
    }
    return this.requestJson("POST", `${base}/submit`, {
      clientTradeId: req.clientTradeId,
      signed
    });
  }
  async getCloseEmptyAccountsJob(clientTradeId, opts = {}) {
    this.requireKey("getCloseEmptyAccountsJob()");
    const body = await this.requestJson("GET", opts.wallet === undefined ? `/api/v1/agent/wallets/embedded/close-empty/jobs/${encodeURIComponent(clientTradeId)}` : `/api/v1/agent/wallets/${encodeURIComponent(opts.wallet)}/close-empty/jobs/${encodeURIComponent(clientTradeId)}`);
    return body.job;
  }
  async getLpPools(token, opts = {}) {
    this.requireKey("getLpPools()");
    const { page, pages, pools } = await this.agentRequest(lpPoolsRequest(token, opts.page));
    return { page, pages, pools };
  }
  async getLpPositions(wallet = "embedded") {
    this.requireKey("getLpPositions()");
    return (await this.agentRequest(lpPositionsRequest(wallet))).positions;
  }
  async addLiquidity(req) {
    this.requireKey("addLiquidity()");
    return this.agentRequest(lpAddRequest(req));
  }
  async removeLiquidity(req) {
    this.requireKey("removeLiquidity()");
    return this.agentRequest(lpRemoveRequest(req));
  }
  async claimLpFees(req) {
    this.requireKey("claimLpFees()");
    return this.agentRequest(lpClaimRequest(req));
  }
  async getLpOperation(clientTradeId) {
    this.requireKey("getLpOperation()");
    const { success: _success, ...status } = await this.agentRequest(lpOperationRequest(clientTradeId));
    return status;
  }
  async placeLimitOrder(req) {
    this.requireKey("placeLimitOrder()");
    const hide = hideRequested(req.hide);
    const placed = await this.agentRequest(placeLimitOrderRequest({ ...req, hide }));
    assertHideEchoed(hide, placed, "placeLimitOrder()");
    return placed.order;
  }
  async listLimitOrders(opts = {}) {
    this.requireKey("listLimitOrders()");
    return (await this.agentRequest(listLimitOrdersRequest(opts))).orders;
  }
  async cancelLimitOrder(clientOrderId) {
    this.requireKey("cancelLimitOrder()");
    await this.agentRequest(cancelLimitOrderRequest(clientOrderId));
  }
  async fillLimitOrder(clientOrderId, clientTradeId) {
    this.requireKey("fillLimitOrder()");
    const { success: _success, ...filled } = await this.agentRequest(fillLimitOrderRequest(clientOrderId, clientTradeId));
    return filled;
  }
  async transfer(req) {
    this.requireKey("transfer()");
    return this.agentRequest(transferRequest(req));
  }
  async getTransfer(clientTransferId) {
    this.requireKey("getTransfer()");
    return (await this.agentRequest(transferStatusRequest(clientTransferId))).transfer;
  }
  async listWithdrawalAddresses() {
    this.requireKey("listWithdrawalAddresses()");
    return (await this.agentRequest(withdrawalAddressesRequest())).addresses;
  }
  async getPriceHistory(req) {
    const { success: _success, ...history } = await this.agentRequest(priceHistoryRequest(req));
    return history;
  }
  async findTokens(text, opts = {}) {
    return (await this.agentRequest(findTokenRequest(text, opts.limit))).tokens;
  }
  async getTokenForensics(chain, mint) {
    return (await this.agentRequest(forensicsRequest(chain, mint))).forensics;
  }
  async getCopycats(req = {}) {
    this.requireKey("getCopycats()");
    const { success: _success, ...body } = await this.agentRequest(copycatsRequest(req));
    return body;
  }
  async importWallet(params) {
    this.requireKey("importWallet()");
    const init = await this.requestJson("POST", "/api/v1/agent/wallets/import/init", { chain: params.chain, address: params.address });
    const { ciphertext, encapsulatedKey } = await encryptWalletKeyForImport({
      chain: params.chain,
      privateKey: params.privateKey,
      encryptionPublicKey: init.encryptionPublicKey
    });
    return this.requestJson("POST", "/api/v1/agent/wallets/import/submit", {
      chain: params.chain,
      address: params.address,
      ciphertext,
      encapsulatedKey,
      signerPublicKey: params.signerPublicKey,
      ...params.label !== undefined ? { label: params.label } : {}
    });
  }
  async dryRunSelfLaunch(req) {
    this.requireKey("dryRunSelfLaunch()");
    const { hide, ...rest } = req;
    const asked = hideRequested(hide);
    const dry = await this.requestJson("POST", "/api/v1/launch/self/dry-run", {
      ...rest,
      ...hideField(hide)
    });
    assertHideEchoed(asked, dry, "dryRunSelfLaunch()");
    return dry;
  }
  async buildSelfLaunch(req) {
    return this.postSelfLaunchBuild(req);
  }
  async postSelfLaunchBuild(req, op) {
    this.requireKey("buildSelfLaunch()");
    const { hide, ...rest } = req;
    const asked = hideRequested(hide);
    const built = await this.requestJson("POST", "/api/v1/launch/self/build", {
      ...rest,
      ...hideField(hide)
    }, op);
    assertHideEchoed(asked, built, "buildSelfLaunch()");
    return { ...built, clientLaunchId: built.clientLaunchId ?? req.clientLaunchId };
  }
  async confirmSelfLaunch(req) {
    this.requireKey("confirmSelfLaunch()");
    const result = await this.requestJson("POST", "/api/v1/launch/self/confirm", req);
    return { ...result, clientLaunchId: req.clientLaunchId };
  }
  async buildTrade(req) {
    return this.postTradeBuild(req);
  }
  async postTradeBuild(req, op) {
    this.requireKey("buildTrade()");
    const { hide, ...rest } = req;
    const asked = hideRequested(hide);
    const built = await this.requestJson("POST", "/api/v1/trade/agent/build", { ...rest, ...hideField(hide) }, op);
    assertHideEchoed(asked, built, "buildTrade()");
    return built;
  }
  async getHoodTeeOperation(operationId) {
    this.requireKey("getHoodTeeOperation()");
    const body = await this.requestJson("GET", `/api/v1/agent/hood-tee/operations/${encodeURIComponent(operationId)}`);
    return body.operation;
  }
  async recoverHoodTeeOperation(operationId, options = {}) {
    this.requireKey("recoverHoodTeeOperation()");
    const body = await this.requestJson("POST", `/api/v1/agent/hood-tee/operations/${encodeURIComponent(operationId)}/recover`, options);
    return body.operation;
  }
  async listTradeJobs(options = {}) {
    this.requireKey("listTradeJobs()");
    const params = new URLSearchParams;
    if (options.since !== undefined)
      params.set("since", String(options.since));
    if (options.cursor !== undefined)
      params.set("cursor", options.cursor);
    if (options.limit !== undefined)
      params.set("limit", String(options.limit));
    const query3 = params.size > 0 ? `?${params}` : "";
    const body = await this.requestJson("GET", `/api/v1/trade/agent/jobs${query3}`);
    return { jobs: body.jobs, nextCursor: body.nextCursor };
  }
  async getTradeJob(clientTradeId) {
    this.requireKey("getTradeJob()");
    const body = await this.requestJson("GET", `/api/v1/trade/agent/jobs/${encodeURIComponent(clientTradeId)}`);
    return body.job;
  }
  async waitForTrade(clientTradeId, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    const deadline = Date.now() + timeoutMs;
    for (;; ) {
      const job = await this.getTradeJob(clientTradeId);
      if (job.status === "confirmed" || job.status === "failed")
        return job;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`waitForTrade("${clientTradeId}") timed out after ${timeoutMs}ms (last status: ${job.status})`);
      }
      await sleep2(Math.min(remaining, pollMs));
    }
  }
  async confirmTrade(req) {
    this.requireKey("confirmTrade()");
    return this.requestJson("POST", "/api/v1/trade/agent/confirm", req);
  }
  async submit(req) {
    this.requireKey("submit()");
    validateTradeWait(req.wait);
    return this.requestJson("POST", "/api/v1/trade/agent/submit", req);
  }
  async signLinkedTransaction(params) {
    this.requireKey("signLinkedTransaction()");
    if (!this.privyAppId) {
      throw new Error("signLinkedTransaction() requires privyAppId: pass one in CandleClientOptions (new CandleClient({ privyAppId })) -- the same Privy app id the sign relay authenticates under");
    }
    if (!this.secretStore) {
      throw new Error("signLinkedTransaction() requires a secretStore: pass one in CandleClientOptions (new CandleClient({ secretStore }))");
    }
    if (params.chain === "solana" && !params.unsignedTransactionBase64) {
      throw new Error('signLinkedTransaction() for chain "solana" requires unsignedTransactionBase64');
    }
    if (params.chain === "evm" && !params.evmTxParams) {
      throw new Error('signLinkedTransaction() for chain "evm" requires evmTxParams');
    }
    const privateKeyPem = await this.secretStore.get(params.linkedWalletId);
    if (!privateKeyPem) {
      throw new Error(`signLinkedTransaction(): no signer key stored for linked wallet "${params.linkedWalletId}" -- import or set one in the configured secretStore first`);
    }
    const body = params.chain === "solana" ? { method: "signTransaction", params: { transaction: params.unsignedTransactionBase64, encoding: "base64" } } : { method: "eth_signTransaction", params: { transaction: params.evmTxParams } };
    const authorizationSignature = await buildPrivyAuthorizationSignature({
      privateKeyPem,
      privyWalletId: params.privyWalletId,
      appId: this.privyAppId,
      body
    });
    const res = await this.requestJson("POST", `/api/v1/agent/wallets/${encodeURIComponent(params.linkedWalletId)}/sign`, { authorizationSignature, body });
    return { signedTransaction: res.signedTransaction, encoding: res.encoding };
  }
  async signAndSubmitLinkedSolanaTrade(params) {
    this.requireKey("signLinkedTransaction()");
    if (!this.privyAppId) {
      throw new Error("signLinkedTransaction() requires privyAppId: pass one in CandleClientOptions (new CandleClient({ privyAppId })) -- the same Privy app id the sign relay authenticates under");
    }
    if (!this.secretStore) {
      throw new Error("signLinkedTransaction() requires a secretStore: pass one in CandleClientOptions (new CandleClient({ secretStore }))");
    }
    const privateKeyPem = await this.secretStore.get(params.linkedWalletId);
    if (!privateKeyPem) {
      throw new Error(`signLinkedTransaction(): no signer key stored for linked wallet "${params.linkedWalletId}" -- import or set one in the configured secretStore first`);
    }
    const body = {
      method: "signTransaction",
      params: { transaction: params.unsignedTransactionBase64, encoding: "base64" }
    };
    const authorizationSignature = await buildPrivyAuthorizationSignature({
      privateKeyPem,
      privyWalletId: params.privyWalletId,
      appId: this.privyAppId,
      body
    });
    const res = await this.requestJson("POST", `/api/v1/agent/wallets/${encodeURIComponent(params.linkedWalletId)}/sign`, {
      authorizationSignature,
      body,
      submit: {
        clientTradeId: params.clientTradeId,
        ...params.wait === "sent" ? { wait: "sent" } : {},
        ...params.skipPreflight !== undefined ? { skipPreflight: params.skipPreflight } : {}
      }
    });
    if ("status" in res && (res.status === "executed" || res.status === "broadcast")) {
      return res;
    }
    return this.submit({
      clientTradeId: params.clientTradeId,
      signedTransactions: [res.signedTransaction],
      ...params.wait === "sent" ? { wait: "sent" } : {},
      ...params.skipPreflight !== undefined ? { skipPreflight: params.skipPreflight } : {}
    });
  }
  async broadcastSignedTransaction(chain, signedTransaction, encoding) {
    if (chain === "solana") {
      if (!this.solanaRpcUrl) {
        throw new Error('broadcastSignedTransaction() for chain "solana" requires solanaRpcUrl: pass one in CandleClientOptions (new CandleClient({ solanaRpcUrl }))');
      }
      return this.jsonRpcCall(this.solanaRpcUrl, "sendTransaction", [signedTransaction, { encoding }]);
    }
    if (!this.evmRpcUrlForChain("hood")) {
      throw new Error('broadcastSignedTransaction() for chain "evm" requires evmRpcUrl: pass one in CandleClientOptions (new CandleClient({ evmRpcUrl }))');
    }
    return this.jsonRpcCall(this.evmRpcUrlForChain("hood"), "eth_sendRawTransaction", [signedTransaction]);
  }
  async swapFromLinked(req) {
    this.requireKey("swapFromLinked()");
    const askedHide = hideRequested(req.hide);
    const build = await this.requestJson("POST", "/api/v1/agent/swap/build", {
      from: req.from,
      to: req.to,
      amountRaw: req.amountRaw,
      ...req.maxSlippageBps !== undefined ? { maxSlippageBps: req.maxSlippageBps } : {},
      payer: { type: "linked", linkedWalletId: req.payer.linkedWalletId },
      ...req.toWalletId !== undefined ? { toWalletId: req.toWalletId } : {},
      ...req.clientTradeId !== undefined ? { clientTradeId: req.clientTradeId } : {},
      ...hideField(req.hide)
    });
    assertHideEchoed(askedHide, build, "swapFromLinked()");
    const signed = [];
    for (const unsignedTransactionBase64 of build.payload.transactionsBase64) {
      const result = await this.signLinkedTransaction({
        chain: "solana",
        linkedWalletId: req.payer.linkedWalletId,
        privyWalletId: req.payer.privyWalletId,
        unsignedTransactionBase64
      });
      signed.push(result.signedTransaction);
    }
    const submit = await this.requestJson("POST", "/api/v1/agent/swap/submit", {
      swapId: build.payload.swapId,
      signedTransactionsBase64: signed,
      ...req.clientTradeId !== undefined ? { clientTradeId: req.clientTradeId } : {}
    });
    return submit.payload;
  }
  async trade(req) {
    validateTradeWait(req.wait);
    if (req.wait === "sent" && (req.from === "main" || /^0x/i.test(req.mint))) {
      throw new Error('trade({ wait: "sent" }) requires a linked Solana trade');
    }
    const clientTradeId = req.clientTradeId ?? generateClientTradeId();
    const buildReq = {
      clientTradeId,
      mint: req.mint,
      side: req.side,
      amountRaw: req.amountRaw,
      ...req.amountDecimals !== undefined ? { amountDecimals: req.amountDecimals } : {},
      payer: req.from === "main" ? { type: "main" } : { type: "linked", linkedWalletId: req.from.linkedWalletId },
      ...req.maxSlippageBps !== undefined ? { maxSlippageBps: req.maxSlippageBps } : {},
      ...req.maxPriorityFeeLamports !== undefined ? { maxPriorityFeeLamports: req.maxPriorityFeeLamports } : {},
      ...req.fastSend !== undefined ? { fastSend: req.fastSend } : {},
      ...req.route !== undefined ? { route: req.route } : {},
      ...req.quoteAsset !== undefined ? { quoteAsset: req.quoteAsset } : {},
      ...req.clientTag !== undefined ? { clientTag: req.clientTag } : {},
      ...hideField(req.hide)
    };
    const flow = req.from === "main" ? "server-executed" : "caller-broadcast";
    return this.runOperation({ clientTradeId }, flow, async (op) => {
      const result = await this.tradeSteps(req, buildReq, op);
      return typeof result.clientTradeId === "string" ? result : { ...result, clientTradeId };
    });
  }
  async tradeSteps(req, buildReq, op) {
    if (req.from === "main") {
      const result = await this.postTradeBuild(buildReq, op);
      if (result.status !== "executed") {
        throw new Error(`trade({ from: "main" }) expected an executed result but got status "${result.status}"`);
      }
      return result;
    }
    const { linkedWalletId, privyWalletId } = req.from;
    const built = await this.postTradeBuild(buildReq, op);
    if (built.status !== "built") {
      return built;
    }
    if (built.chain === "solana") {
      return this.signAndSubmitLinkedSolanaTrade({
        linkedWalletId,
        privyWalletId,
        unsignedTransactionBase64: built.artifacts.transactionBase64,
        clientTradeId: built.clientTradeId,
        ...req.wait === "sent" ? { wait: "sent" } : {},
        ...req.skipPreflight !== undefined ? { skipPreflight: req.skipPreflight } : {}
      });
    }
    if (req.wait === "sent")
      throw new Error('trade({ wait: "sent" }) requires a linked Solana trade');
    if (!this.evmRpcUrlForChain("hood")) {
      throw new Error('trade({ from: <linked> }) on chain "hood" requires evmRpcUrl, because hood is an EVM chain: pass one in CandleClientOptions (new CandleClient({ evmRpcUrl }))');
    }
    const rpc = this.evmRpc("hood");
    const from = built.walletAddress;
    const chainId = await fetchChainId(rpc);
    const baseNonce = await fetchNonce(rpc, from);
    const feeData = await fetchFeeData(rpc);
    const legs = [];
    if (built.artifacts.approval) {
      legs.push({ kind: "approval", to: built.artifacts.approval.to, data: built.artifacts.approval.data, value: "0" });
    }
    if (built.artifacts.permit2Approval) {
      legs.push({
        kind: "permit2Approval",
        to: built.artifacts.permit2Approval.to,
        data: built.artifacts.permit2Approval.data,
        value: "0"
      });
    }
    legs.push({ kind: "trade", ...built.artifacts.trade });
    if (built.artifacts.feeTransfer) {
      legs.push({ kind: "feeTransfer", ...built.artifacts.feeTransfer });
    }
    const landedLegs = [];
    let tradeTxHash;
    let feeTxHash;
    for (let i = 0;i < legs.length; i++) {
      const leg = legs[i];
      if (!leg)
        continue;
      let txHash;
      try {
        txHash = await this.signBroadcastAndWaitEvmLeg({
          rpc,
          from,
          to: leg.to,
          data: leg.data,
          valueDecimal: leg.value,
          nonce: baseNonce + i,
          chainId,
          feeData,
          linkedWalletId,
          privyWalletId
        }, { surfaceLegOutcome: true });
      } catch (err) {
        if (leg.kind === "feeTransfer" && tradeTxHash) {
          throw tradeLandedFeeLegError({ clientTradeId: built.clientTradeId, tradeTxHash, err });
        }
        if (err instanceof EvmLegOutcome && err.txHash !== undefined || landedLegs.length > 0) {
          throw new TradeLegOutcomeError({
            clientTradeId: built.clientTradeId,
            leg: leg.kind,
            outcome: err instanceof EvmLegOutcome ? err.kind : "not-broadcast",
            txHash: err instanceof EvmLegOutcome ? err.txHash : undefined,
            landedLegs: [...landedLegs],
            cause: err instanceof EvmLegOutcome ? err.cause : err
          });
        }
        throw err instanceof EvmLegOutcome ? err.cause : err;
      }
      landedLegs.push({ leg: leg.kind, txHash });
      if (leg.kind === "trade")
        tradeTxHash = txHash;
      if (leg.kind === "feeTransfer")
        feeTxHash = txHash;
    }
    if (!tradeTxHash) {
      throw new Error("trade(): Hood leg sequence completed without a trade leg");
    }
    try {
      return await this.confirmTrade({
        clientTradeId: built.clientTradeId,
        tradeTxHash,
        ...feeTxHash ? { feeTxHash } : {}
      });
    } catch (cause) {
      throw new TradeLandedUnconfirmedError({ clientTradeId: built.clientTradeId, tradeTxHash, feeTxHash, cause });
    }
  }
  async selfLaunch(req) {
    const { privyWalletId, ...launchReq } = req;
    const clientLaunchId = launchReq.clientLaunchId ?? generateClientLaunchId();
    const body = { ...launchReq, clientLaunchId };
    const creatorBundle = (body.chain ?? "solana") === "solana" && Number(body.buyAmount ?? 0) > 0;
    return this.runOperation({ clientLaunchId }, creatorBundle ? "server-executed" : "caller-broadcast", (op) => this.selfLaunchSteps(body, privyWalletId, op));
  }
  async selfLaunchSteps(body, privyWalletId, op) {
    const built = await this.postSelfLaunchBuild(body, op);
    if ("bundleId" in built) {
      op.ids.bundleId = built.bundleId;
      const signedTxsBase64 = [];
      for (const leg of built.legs) {
        if (leg.signer !== "client" || !leg.unsignedTxBase64)
          throw new Error("selfLaunch(): invalid creator bundle leg");
        const signed = await this.signLinkedTransaction({
          linkedWalletId: body.linkedWalletId,
          privyWalletId,
          chain: "solana",
          unsignedTransactionBase64: leg.unsignedTxBase64
        });
        signedTxsBase64.push(signed.signedTransaction);
      }
      const outcome = await this.submitAtomicLaunch({ bundleId: built.bundleId, signedTxsBase64 });
      if (outcome.status === "landed" && outcome.launch)
        return { ...outcome.launch, clientLaunchId: built.clientLaunchId };
      throw new CandleApiError({
        status: 502,
        code: outcome.status === "timeout" ? "JITO_BUNDLE_TIMEOUT" : "JITO_BUNDLE_FAILED",
        message: "Creator bundle did not report a completed launch; recover this same clientLaunchId before starting another",
        retryable: false,
        stage: outcome.status === "failed" ? "reverted" : "unconfirmed",
        mint: built.mint,
        ...outcome.requestId !== undefined ? { requestId: outcome.requestId } : {}
      });
    }
    if ((body.chain ?? "solana") === "solana" && Number(body.buyAmount ?? 0) > 0) {
      throw new Error("selfLaunch(): this API returned a single transaction for a Solana creator buy; bundle support is required before signing");
    }
    if (typeof built.transaction === "string") {
      let unsignedTransactionBase64 = built.transaction;
      let clientLaunchId2 = built.clientLaunchId;
      let signed;
      for (let attempt = 0;attempt <= MAX_BLOCKHASH_REBUILDS; attempt++) {
        if (signed?.forTransaction !== unsignedTransactionBase64) {
          const result = await this.signLinkedTransaction({
            linkedWalletId: body.linkedWalletId,
            privyWalletId,
            chain: "solana",
            unsignedTransactionBase64
          });
          signed = { forTransaction: unsignedTransactionBase64, ...result };
        }
        try {
          const signature = await this.broadcastSignedTransaction("solana", signed.signedTransaction, signed.encoding);
          return this.confirmSelfLaunch({ clientLaunchId: clientLaunchId2, signature });
        } catch (error) {
          if (!isBlockhashExpiry(error))
            throw error;
          if (attempt === MAX_BLOCKHASH_REBUILDS)
            throw withRpcLagHint(error);
          let rebuilt;
          try {
            rebuilt = await this.postSelfLaunchBuild(body, op);
          } catch (buildError) {
            const reason = buildError instanceof CandleApiError ? buildError.reason : undefined;
            if (reason === "prior_attempt_in_flight")
              continue;
            if (reason === "prior_attempt_on_chain") {
              const signature = solanaSignedTxSignature(signed.signedTransaction, signed.encoding);
              if (signature)
                return this.confirmSelfLaunch({ clientLaunchId: clientLaunchId2, signature });
            }
            throw buildError;
          }
          if (typeof rebuilt.transaction !== "string")
            throw error;
          unsignedTransactionBase64 = rebuilt.transaction;
          clientLaunchId2 = rebuilt.clientLaunchId;
        }
      }
      throw new Error("selfLaunch(): blockhash-rebuild loop exited without returning or throwing");
    }
    const hoodBuilt = built;
    if (!this.evmRpcUrlForChain("hood")) {
      throw new Error('selfLaunch() on chain "hood" requires evmRpcUrl, because hood is an EVM chain: pass one in CandleClientOptions (new CandleClient({ evmRpcUrl }))');
    }
    const rpc = this.evmRpc("hood");
    const from = hoodBuilt.walletAddress;
    const chainId = await fetchChainId(rpc);
    const baseNonce = await fetchNonce(rpc, from);
    const feeData = await fetchFeeData(rpc);
    const createCurveTxHash = await this.signBroadcastAndWaitEvmLeg({
      rpc,
      from,
      to: built.transaction.to,
      data: built.transaction.data,
      valueDecimal: "0",
      nonce: baseNonce,
      chainId,
      feeData,
      linkedWalletId: body.linkedWalletId,
      privyWalletId
    });
    const clientLaunchId = built.clientLaunchId;
    let feeTxHash;
    if (hoodBuilt.feeTransfer) {
      try {
        feeTxHash = await this.signBroadcastAndWaitEvmLeg({
          rpc,
          from,
          to: hoodBuilt.feeTransfer.to,
          data: hoodBuilt.feeTransfer.data,
          valueDecimal: hoodBuilt.feeTransfer.value,
          nonce: baseNonce + 1,
          chainId,
          feeData,
          linkedWalletId: body.linkedWalletId,
          privyWalletId
        }, { surfaceLegOutcome: true });
      } catch (err) {
        throw selfLaunchFeeLegError({ clientLaunchId, createCurveTxHash, err });
      }
    }
    try {
      return await this.confirmSelfLaunch({
        clientLaunchId,
        signature: createCurveTxHash,
        ...feeTxHash ? { feeTxHash } : {}
      });
    } catch (cause) {
      throw new SelfLaunchOutcomeError({
        clientLaunchId,
        createCurveTxHash,
        step: "confirm",
        ...feeTxHash ? { feeOutcome: "landed", feeTxHash } : { feeOutcome: "not-required" },
        cause
      });
    }
  }
  async buildAtomicLaunch(req) {
    this.requireKey("buildAtomicLaunch()");
    const clientLaunchId = req.clientLaunchId ?? generateClientLaunchId();
    const body = { ...req, clientLaunchId };
    return this.runOperation({ clientLaunchId }, "server-executed", (op) => this.postAtomicBuild(body, clientLaunchId, op));
  }
  async dryRunAtomicLaunch(req) {
    this.requireKey("dryRunAtomicLaunch()");
    const { hide, ...rest } = req;
    const asked = hideRequested(hide);
    const dry = await this.requestJson("POST", "/api/v1/launch/atomic/dry-run", {
      ...rest,
      ...hideField(hide)
    });
    assertHideEchoed(asked, dry, "dryRunAtomicLaunch()");
    return dry;
  }
  async postAtomicBuild(body, clientLaunchId, op) {
    const { hide, ...rest } = body;
    const asked = hideRequested(hide);
    const built = await this.requestJson("POST", "/api/v1/launch/atomic/build", {
      ...rest,
      ...hideField(hide)
    }, op);
    assertHideEchoed(asked, built, "buildAtomicLaunch()");
    return { ...built, clientLaunchId };
  }
  async submitAtomicLaunch(req) {
    this.requireKey("submitAtomicLaunch()");
    const res = await this.fetchImpl(`${this.apiUrl}/api/v1/launch/atomic/submit`, {
      method: "POST",
      headers: this.headers({ json: true }),
      body: JSON.stringify(req)
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (isAtomicSubmitOutcome(parsed)) {
      const { requestId: _fromBody, ...outcome } = parsed;
      const requestId = requestIdOf(res);
      return requestId !== undefined ? { ...outcome, requestId } : outcome;
    }
    if (!res.ok)
      throw candleApiErrorFromResponse(res.status, text, requestIdOf(res));
    throw new Error(`submitAtomicLaunch(): unexpected 200 response shape: ${text}`);
  }
  async launchAtomic(req) {
    this.requireKey("buildAtomicLaunch()");
    const { payer, firstBuys, ...launchFields } = req;
    const clientLaunchId = launchFields.clientLaunchId ?? generateClientLaunchId();
    const buildReq = {
      ...launchFields,
      clientLaunchId,
      payer: toAtomicWirePayer(payer),
      firstBuys: firstBuys.map((leg) => ({ payer: toAtomicWirePayer(leg.payer), amountRaw: leg.amountRaw }))
    };
    return this.runOperation({ clientLaunchId }, "server-executed", async (op) => {
      const outcome = await this.launchAtomicSteps(req, buildReq, clientLaunchId, op);
      return { ...outcome, clientLaunchId };
    });
  }
  async launchAtomicSteps(req, buildReq, clientLaunchId, op) {
    const { payer, firstBuys } = req;
    const built = await this.postAtomicBuild(buildReq, clientLaunchId, op);
    op.ids.bundleId = built.bundleId;
    const signedTxsBase64 = [];
    for (const leg of built.legs) {
      if (leg.signer !== "client")
        continue;
      if (!leg.unsignedTxBase64) {
        throw new Error(`launchAtomic(): build response's leg ${leg.index} is signer "client" but omitted unsignedTxBase64`);
      }
      const legPayer = leg.index === 0 ? payer : firstBuys[leg.index - 1]?.payer;
      if (!legPayer || legPayer.type !== "linked") {
        throw new Error(`launchAtomic(): build response's leg ${leg.index} is signer "client" but this request's own leg ${leg.index} is not a linked payer`);
      }
      const signed = await this.signLinkedTransaction({
        linkedWalletId: legPayer.linkedWalletId,
        privyWalletId: legPayer.privyWalletId,
        chain: "solana",
        unsignedTransactionBase64: leg.unsignedTxBase64
      });
      signedTxsBase64.push(signed.signedTransaction);
    }
    return this.submitAtomicLaunch({ bundleId: built.bundleId, signedTxsBase64 });
  }
  evmRpc(chain = "hood") {
    const url = this.evmRpcUrlForChain(chain);
    if (!url) {
      throw new Error(`evmRpc(): no EVM RPC URL for chain "${chain}" -- callers must check this first`);
    }
    return {
      call: (method, params) => this.jsonRpcCall(url, method, params),
      callRaw: (method, params) => this.jsonRpcCallRaw(url, method, params)
    };
  }
  evmRpcUrlForChain(chain) {
    return this.evmRpcUrls?.[chain] ?? (chain === "hood" ? this.evmRpcUrl : undefined);
  }
  async signBroadcastAndWaitEvmLeg(params, opts = {}) {
    try {
      return await this.broadcastAndWaitEvmLeg(params);
    } catch (err) {
      if (opts.surfaceLegOutcome || !(err instanceof EvmLegOutcome))
        throw err;
      throw err.cause;
    }
  }
  async broadcastAndWaitEvmLeg(params) {
    const gasLimitHex = await estimateGas(params.rpc, {
      from: params.from,
      to: params.to,
      data: params.data,
      value: decimalToHexQuantity(params.valueDecimal)
    });
    const evmTxParams = assembleEvmTx({
      from: params.from,
      to: params.to,
      data: params.data,
      valueDecimal: params.valueDecimal,
      nonce: params.nonce,
      chainId: params.chainId,
      gasLimitHex,
      feeData: params.feeData
    });
    const signed = await this.signLinkedTransaction({
      linkedWalletId: params.linkedWalletId,
      privyWalletId: params.privyWalletId,
      chain: "evm",
      evmTxParams
    });
    const predicted = evmSignedTxHash(signed.signedTransaction, signed.encoding);
    let txHash;
    try {
      txHash = await this.broadcastSignedTransaction("evm", signed.signedTransaction, signed.encoding);
    } catch (err) {
      if (!isDefiniteBroadcastRejection(err)) {
        throw new EvmLegOutcome({ kind: "unknown", txHash: predicted, cause: err });
      }
      throw new EvmLegOutcome({ kind: "not-broadcast", txHash: predicted, cause: err });
    }
    try {
      await waitForReceipt(params.rpc, txHash, evmReceiptWaitForTest ?? {});
    } catch (err) {
      if (isRevertedReceipt(err))
        throw new EvmLegOutcome({ kind: "reverted", txHash, cause: err });
      throw new EvmLegOutcome({ kind: "unknown", txHash, cause: err });
    }
    return txHash;
  }
  marketReader() {
    this.perpsMarketReader ??= new PerpsMarketReader({
      apiKey: this.apiKey,
      network: this.hyperliquidNetwork,
      fetcher: this.fetchImpl,
      readConfig: () => this.perpsConfig()
    });
    return this.perpsMarketReader;
  }
  async perpsMarkets(opts = {}) {
    return this.marketReader().markets(opts);
  }
  async perpsMarket(coin) {
    return this.marketReader().market(coin);
  }
  async perpsBook(coin, opts = {}) {
    return this.marketReader().book(coin, opts);
  }
  async perpsCandles(coin, opts = {}) {
    return this.marketReader().candles(coin, opts);
  }
  async perpsFundingRates(coin, opts = {}) {
    return this.marketReader().fundingHistory(coin, opts);
  }
  async perpsPredictedFunding() {
    return this.marketReader().predictedFunding();
  }
  async perpsConfig() {
    this.requireKey("perpsConfig()");
    return this.requestJson("GET", "/api/v1/agent/perps/config");
  }
  async perpsOverviewActivity(walletId) {
    this.requireKey("perpsOverviewActivity()");
    return this.requestJson("GET", `/api/v1/agent/perps/overview/activity?walletId=${encodeURIComponent(walletId)}`);
  }
  async perpsSetup(params) {
    this.requireKey("perpsSetup()");
    const builder = this.perpsBuilder();
    const address2 = await this.perpsWalletAddress(params.walletId);
    const mode = await hyperliquidAccountMode(this.fetchImpl, this.hyperliquidNetwork, address2);
    if (!HYPERLIQUID_STANDARD_ACCOUNT_MODES.includes(mode) && mode !== "unifiedAccount")
      throw new Error(`perps: PERPS_ACCOUNT_MODE: the account is in ${mode} mode on Hyperliquid; Candle trades a unified account and does not change from this mode. Switch it back to standard mode on Hyperliquid, then run setup again and it switches the account to unified. Nothing was requested or signed.`);
    const res = await this.requestJson("POST", "/api/v1/agent/perps/setup", { walletId: params.walletId });
    const problem = perpsSetupStatusProblem(res, {
      network: this.hyperliquidNetwork,
      address: address2,
      builder,
      mode
    });
    if (problem)
      throw new Error(`perps: refused this setup answer: ${problem}. ${params.walletId === "embedded" ? "Nothing was sent." : "Nothing was signed."}`);
    const status = {
      walletId: res.walletId,
      address: res.address,
      network: res.network,
      mode: res.mode,
      standardMode: res.standardMode,
      accountValue: res.accountValue,
      withdrawable: res.withdrawable,
      builder: res.builder,
      approvedFeeTenthsBps: res.approvedFeeTenthsBps,
      ready: res.ready,
      ...res.unifiedPending ? { unifiedPending: res.unifiedPending } : {},
      preview: { builderTrust: this.perpsBuilderTrust() }
    };
    if (res.ready)
      return status;
    return { ...status, action: await this.perpsComplete(res, params, "setup") };
  }
  async perpsOpen(params) {
    this.requireKey("perpsOpen()");
    this.perpsBuilder();
    const { walletId, privyWalletId: _p, submit: _s, hide, ...order } = params;
    const hidden = hideRequested(hide);
    const clientId = perpsClientId(params.clientId ?? (params.walletId === "embedded" ? `0x${crypto.randomUUID().replaceAll("-", "")}` : undefined));
    const build = await this.requestJson("POST", "/api/v1/agent/perps/open", {
      walletId,
      ...order,
      ...hideField(hidden),
      ...clientId !== undefined ? { clientId } : {}
    }).catch((error) => {
      if (walletId === "embedded" && (!(error instanceof CandleApiError) || error.status >= 500))
        throw new PerpsMaybeLanded(clientId ?? null, clientId ?? null, null);
      throw error;
    });
    assertHideEchoed(hidden, build, "perpsOpen()");
    const replay = walletId === "embedded" && "signature" in build && build.signature ? null : perpsReplayOf(build, walletId, clientId);
    if (replay)
      return replay;
    return this.perpsComplete(build, { ...params, ...clientId ? { clientId } : {} }, "open");
  }
  async perpsClose(params) {
    this.requireKey("perpsClose()");
    if (params.pct !== undefined && params.size !== undefined)
      throw new Error("perpsClose(): give a size or a pct, not both");
    this.perpsBuilder();
    const { walletId, privyWalletId: _p, submit: _s, hide, ...close } = params;
    const hidden = hideRequested(hide);
    const clientId = perpsClientId(params.clientId ?? (params.walletId === "embedded" ? `0x${crypto.randomUUID().replaceAll("-", "")}` : undefined));
    const build = await this.requestJson("POST", "/api/v1/agent/perps/close", {
      walletId,
      ...close,
      ...hideField(hidden),
      ...clientId !== undefined ? { clientId } : {}
    }).catch((error) => {
      if (walletId === "embedded" && (!(error instanceof CandleApiError) || error.status >= 500))
        throw new PerpsMaybeLanded(clientId ?? null, clientId ?? null, null);
      throw error;
    });
    assertHideEchoed(hidden, build, "perpsClose()");
    const replay = walletId === "embedded" && "signature" in build && build.signature ? null : perpsReplayOf(build, walletId, clientId);
    if (replay)
      return replay;
    return this.perpsComplete(build, { ...params, ...clientId ? { clientId } : {} }, "close");
  }
  async perpsCancel(params) {
    this.requireKey("perpsCancel()");
    this.perpsBuilder();
    const build = await this.requestJson("POST", "/api/v1/agent/perps/cancel", {
      walletId: params.walletId,
      cloid: params.cloid
    });
    return this.perpsComplete(build, params, "cancel");
  }
  async perpsModify(params) {
    this.requireKey("perpsModify()");
    this.perpsBuilder();
    const { walletId, privyWalletId: _p, submit: _s, hide, ...modify } = params;
    const hidden = hideRequested(hide);
    const build = await this.requestJson("POST", "/api/v1/agent/perps/modify", {
      walletId,
      ...modify,
      ...hideField(hidden)
    });
    assertHideEchoed(hidden, build, "perpsModify()");
    return this.perpsComplete(build, params, "modify");
  }
  async perpsLeverage(params) {
    this.requireKey("perpsLeverage()");
    if (params.leverage === undefined && params.mode === undefined)
      throw new Error("perpsLeverage(): leverage is required unless mode names the margin mode");
    this.perpsBuilder();
    const { walletId, privyWalletId: _p, submit: _s, ...leverage } = params;
    const build = await this.requestJson("POST", "/api/v1/agent/perps/leverage", { walletId, ...leverage });
    const result = await this.perpsComplete(build, params, "leverage");
    if (params.mode === undefined || result.outcome?.status !== "confirmed")
      return result;
    let confirmedMode = null;
    try {
      const res = await this.fetchImpl(HYPERLIQUID_EXCHANGE_URLS[this.hyperliquidNetwork].replace("/exchange", "/info"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "activeAssetData",
          user: build.address,
          coin: String(build.preview.coin ?? params.coin)
        })
      });
      const type = JSON.parse(await res.text())?.leverage?.type;
      confirmedMode = type === "cross" || type === "isolated" ? type : null;
    } catch {
      confirmedMode = null;
    }
    return { ...result, requestedMode: params.mode, confirmedMode };
  }
  async perpsMargin(params) {
    this.requireKey("perpsMargin()");
    this.perpsBuilder();
    const build = await this.requestJson("POST", "/api/v1/agent/perps/margin", {
      walletId: params.walletId,
      coin: params.coin,
      amount: params.amount
    });
    return this.perpsComplete(build, params, "margin");
  }
  async perpsPositions(walletId) {
    this.requireKey("perpsPositions()");
    const server = await this.requestJson("GET", `/api/v1/agent/perps/positions?walletId=${encodeURIComponent(walletId)}`);
    const { effective } = await this.perpsThresholdsOrDefaults();
    const identity2 = { walletId, address: server.address, network: this.hyperliquidNetwork };
    let report;
    try {
      report = await readPerpsRisk({
        ...identity2,
        fetcher: this.fetchImpl,
        thresholds: effective,
        now: Date.now
      });
    } catch {
      report = unknownRiskReport(identity2, effective, "PERPS_READ_FAILED", Date.now());
    }
    const { positions: rows, ...risk } = report;
    return { ...server, rows, accountLine: report.account, risk };
  }
  async perpsOrders(walletId, opts = {}) {
    this.requireKey("perpsOrders()");
    const params = new URLSearchParams({ walletId });
    if (opts.limit !== undefined)
      params.set("limit", String(opts.limit));
    return this.requestJson("GET", `/api/v1/agent/perps/orders?${params}`);
  }
  async perpsSpotMarkets(opts = {}) {
    this.requireKey("perpsSpotMarkets()");
    const params = new URLSearchParams;
    if (opts.limit !== undefined)
      params.set("limit", String(opts.limit));
    if (opts.all === true)
      params.set("all", "true");
    const query3 = params.toString();
    return this.requestJson("GET", `/api/v1/agent/perps/spot/markets${query3 ? `?${query3}` : ""}`);
  }
  async perpsSpotBalances(walletId) {
    this.requireKey("perpsSpotBalances()");
    refuseEmbeddedSpot(walletId, "perpsSpotBalances()");
    return this.requestJson("GET", `/api/v1/agent/perps/spot/balances?${new URLSearchParams({ walletId })}`);
  }
  async perpsSpotOrder(params) {
    this.requireKey("perpsSpotOrder()");
    refuseEmbeddedSpot(params.walletId, "perpsSpotOrder()");
    if (params.side !== "buy" && params.side !== "sell")
      throw new Error("perpsSpotOrder(): side must be buy or sell");
    this.perpsBuilder();
    const { walletId, privyWalletId: _p, submit: _s, hide, ...order } = params;
    const hidden = hideRequested(hide);
    const clientId = perpsClientId(params.clientId);
    const build = await this.requestJson("POST", "/api/v1/agent/perps/spot/order", {
      walletId,
      ...order,
      ...hideField(hidden),
      ...clientId !== undefined ? { clientId } : {}
    });
    assertHideEchoed(hidden, build, "perpsSpotOrder()");
    const replay = perpsReplayOf(build, walletId, clientId);
    if (replay)
      return replay;
    return this.perpsComplete(build, { ...params, ...clientId ? { clientId } : {} }, "spotOrder");
  }
  async perpsSpotCancel(params) {
    this.requireKey("perpsSpotCancel()");
    refuseEmbeddedSpot(params.walletId, "perpsSpotCancel()");
    const cloid = typeof params.cloid === "string" ? params.cloid.toLowerCase() : "";
    if (!HYPERLIQUID_CLOID_RE.test(cloid))
      throw new Error("perpsSpotCancel(): cloid must be 0x followed by 32 hex digits");
    this.perpsBuilder();
    const build = await this.requestJson("POST", "/api/v1/agent/perps/spot/cancel", {
      walletId: params.walletId,
      cloid
    });
    const ref = { ...params, cloid };
    return this.perpsComplete(build, ref, "spotCancel");
  }
  async perpsFillsPage(walletId, options = {}) {
    this.requireKey("perpsFillsPage()");
    return await this.perpsHistoryPage("fills", walletId, options);
  }
  async perpsFundingPage(walletId, options = {}) {
    this.requireKey("perpsFundingPage()");
    return await this.perpsHistoryPage("funding", walletId, options);
  }
  async perpsHistoryPage(kind, walletId, options) {
    const address2 = await this.perpsWalletAddress(walletId);
    return readPerpsHistoryPage({
      kind,
      network: this.hyperliquidNetwork,
      walletId,
      address: address2,
      options,
      fetch: this.fetchImpl,
      now: Date.now
    });
  }
  async perpsWalletAddress(walletId) {
    if (walletId === "embedded") {
      const result = await this.requestJson("GET", "/api/v1/agent/wallets/embedded");
      if (!result.wallets.evm?.address || !/^0x[0-9a-fA-F]{40}$/.test(result.wallets.evm.address))
        throw new Error("Embedded EVM wallet missing");
      return result.wallets.evm.address.toLowerCase();
    }
    let cursor = null;
    for (let page = 0;page < 10; page++) {
      const query3 = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const listed = await this.requestJson("GET", `/api/v1/agent/wallets/trading${query3}`);
      const row = (listed.page ?? []).find((r) => r.id === walletId);
      if (row) {
        if (row.chain !== "evm" || !/^0x[0-9a-fA-F]{40}$/.test(row.address))
          throw new Error(`perps: wallet ${walletId} is not an EVM TEE wallet`);
        return row.address.toLowerCase();
      }
      if (listed.isDone !== false || !listed.continueCursor)
        break;
      cursor = listed.continueCursor;
    }
    throw new Error(`perps: wallet ${walletId} is not an EVM TEE wallet bound to this key`);
  }
  async perpsFills(walletId) {
    this.requireKey("perpsFills()");
    return this.requestJson("GET", `/api/v1/agent/perps/fills?walletId=${encodeURIComponent(walletId)}`);
  }
  async perpsFunding(walletId, startTime) {
    this.requireKey("perpsFunding()");
    const params = new URLSearchParams({ walletId });
    if (startTime !== undefined)
      params.set("startTime", String(startTime));
    return this.requestJson("GET", `/api/v1/agent/perps/funding?${params}`);
  }
  async getPerpsRisk() {
    this.requireKey("getPerpsRisk()");
    const { thresholds, stored } = perpsRiskFromLimits(await this.requestJson("GET", "/api/v1/agent/keys/self/limits"));
    return { perpsRisk: stored, effective: thresholds };
  }
  async setPerpsRisk(fields) {
    this.requireKey("setPerpsRisk()");
    return this.requestJson("PUT", "/api/v1/agent/keys/self/perps-risk", { perpsRisk: fields });
  }
  async setKeyPerpsRisk(keyPrefix, fields, owner) {
    const res = await this.fetchImpl(`${this.apiUrl}/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/perps-risk`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.bearerToken}` },
      body: JSON.stringify({ perpsRisk: fields })
    });
    return this.parseResponse(res);
  }
  async perpsRisk(params) {
    this.requireKey("perpsRisk()");
    const address2 = params.address ?? await this.perpsWalletAddress(params.walletId);
    const { effective } = await this.perpsThresholdsOrDefaults();
    return readPerpsRisk({
      fetcher: this.fetchImpl,
      network: this.hyperliquidNetwork,
      walletId: params.walletId,
      address: address2,
      thresholds: effective,
      now: Date.now
    });
  }
  async perpsAccount(params) {
    this.requireKey("perpsAccount()");
    const now = Date.now();
    const startTime = params.since ?? now - 86400000;
    if (!Number.isSafeInteger(startTime) || startTime >= now || now - startTime > PERPS_RECENT_MAX_MS)
      throw new Error("perpsAccount(): since must be an epoch-ms time within the last 30 days");
    const address2 = params.address ?? await this.perpsWalletAddress(params.walletId);
    const { effective } = await this.perpsThresholdsOrDefaults();
    const fetcher = this.fetchImpl;
    const [report, recent] = await Promise.all([
      readPerpsRisk({
        fetcher,
        network: this.hyperliquidNetwork,
        walletId: params.walletId,
        address: address2,
        thresholds: effective,
        now: Date.now
      }),
      readPerpsRecent(fetcher, this.hyperliquidNetwork, address2, { startTime, endTime: now })
    ]);
    return perpsAccountReport(report, recent);
  }
  async watchPerpsRisk(params) {
    this.requireKey("watchPerpsRisk()");
    const address2 = params.address ?? await this.perpsWalletAddress(params.walletId);
    return watchPerpsRisk({
      fetcher: this.fetchImpl,
      network: this.hyperliquidNetwork,
      walletId: params.walletId,
      address: address2,
      thresholds: async () => (await this.getPerpsRisk()).effective,
      ...params.intervalMs !== undefined ? { intervalMs: params.intervalMs } : {},
      ...params.heartbeatMs !== undefined ? { heartbeatMs: params.heartbeatMs } : {},
      ...params.signal ? { signal: params.signal } : {},
      ...params.onceLevelChange ? { onceLevelChange: true } : {},
      now: Date.now,
      sleep: (ms) => new Promise((resolve3) => setTimeout(resolve3, ms)),
      onEvent: params.onEvent
    });
  }
  async perpsPortfolioSection(wallets) {
    return perpsPortfolioSection(this.fetchImpl, this.hyperliquidNetwork, wallets);
  }
  perpsStream(params) {
    this.requireKey("perpsStream()");
    const apiKey = this.apiKey;
    if (!apiKey)
      throw new Error("perpsStream(): an apiKey is required");
    const url = `${this.apiUrl.replace(/^http/, "ws")}/api/v1/agent/perps/stream?walletId=${encodeURIComponent(params.walletId)}`;
    let socket = null;
    let clientClosed = false;
    let finished = false;
    const finish = (code, reason) => {
      if (finished)
        return;
      finished = true;
      params.onClose?.({ code, reason });
    };
    openPerpsStreamSocket(url, { headers: { "x-api-key": apiKey } }, this.perpsStreamWebSocket).then((opened) => {
      socket = opened;
      opened.onmessage = (event) => {
        const data = typeof event.data === "string" ? event.data : "";
        let frame;
        try {
          frame = JSON.parse(data);
        } catch {
          return;
        }
        if (frame && typeof frame === "object")
          params.onMessage(frame);
      };
      opened.onclose = (event) => finish(Number(event.code) || 1006, String(event.reason ?? ""));
      opened.onerror = () => {};
      if (clientClosed)
        opened.close(1000, "client closed");
    }).catch((error) => {
      if (!clientClosed)
        finish(1006, error instanceof Error ? error.message : String(error));
    });
    const closeWith = (reason) => {
      if (clientClosed && !socket)
        return;
      clientClosed = true;
      if (socket && (socket.readyState === 0 || socket.readyState === 1))
        socket.close(1000, reason);
    };
    params.signal?.addEventListener("abort", () => closeWith("aborted"), { once: true });
    return {
      close() {
        closeWith("client closed");
      }
    };
  }
  async perpsThresholdsOrDefaults() {
    try {
      return await this.getPerpsRisk();
    } catch {
      const { thresholds, stored } = perpsRiskFromLimits(null);
      return { perpsRisk: stored, effective: thresholds };
    }
  }
  async perpsDeposit(params) {
    this.requireKey("perpsDeposit()");
    if (params.walletId === "embedded") {
      if (params.perpsWalletId !== undefined && params.perpsWalletId !== "embedded")
        throw new Error("Embedded deposits land only on their own account");
      return this.requestJson("POST", "/api/v1/agent/perps/deposit", {
        clientDepositId: params.clientDepositId,
        walletId: "embedded",
        asset: params.asset,
        amountRaw: params.amountRaw,
        ...params.maxSlippageBps !== undefined ? { maxSlippageBps: params.maxSlippageBps } : {},
        ...params.submit === false ? { preview: true } : {}
      });
    }
    if (!params.privyWalletId)
      throw new Error("TEE deposit signing requires privyWalletId");
    const build = await this.requestJson("POST", "/api/v1/agent/perps/deposit", {
      clientDepositId: params.clientDepositId,
      walletId: params.walletId,
      asset: params.asset,
      amountRaw: params.amountRaw,
      ...params.perpsWalletId !== undefined ? { perpsWalletId: params.perpsWalletId } : {},
      ...params.maxSlippageBps !== undefined ? { maxSlippageBps: params.maxSlippageBps } : {},
      ...params.submit === false ? { preview: true } : {}
    });
    if (build.job !== undefined)
      throw new Error(`perpsDeposit(): ${params.clientDepositId} already names a deposit; read it with perpsDepositStatus()`);
    const problem = perpsDepositProblem(build, params);
    if (problem)
      throw new Error(`perps: refused to sign this deposit: ${problem}`);
    if (params.submit === false)
      return { build, submitted: false, result: null };
    if (build.preview === true || build.depositId === undefined)
      throw new Error("perps: refused to sign this deposit: the API answered a preview, not a build");
    const submitPath = "/api/v1/agent/perps/deposit/submit";
    const ids = { clientDepositId: params.clientDepositId, depositId: build.depositId };
    if (build.chain === "solana") {
      const signed = await this.signLinkedTransaction({
        chain: "solana",
        linkedWalletId: params.walletId,
        privyWalletId: params.privyWalletId,
        unsignedTransactionBase64: build.transactionsBase64[0]
      });
      const result = await this.requestJson("POST", submitPath, {
        ...ids,
        signedTransactionsBase64: [signed.signedTransaction]
      });
      return { build, submitted: true, result };
    }
    const allowed = params.asset === "USDG" ? ["approval", "bridgeDeposit"] : ["bridgeDeposit"];
    const planned = build.plannedLegCount ?? 0;
    const hex = (value) => `0x${BigInt(value).toString(16)}`;
    let body = build;
    const signedKinds = new Set;
    while (body.mode === "sequenced") {
      const leg = body.nextLeg;
      const kind = String(body.legKind);
      if (!leg || body.operationId !== build.operationId || body.plannedLegCount !== planned || planned > allowed.length || !allowed.includes(kind) || signedKinds.has(kind) || leg.chainId !== 4663) {
        throw new Error(`perps: refused to sign deposit leg ${kind}: it is not the plan this deposit was built with`);
      }
      signedKinds.add(kind);
      const signed = await this.signLinkedTransaction({
        chain: "evm",
        linkedWalletId: params.walletId,
        privyWalletId: params.privyWalletId,
        evmTxParams: {
          chain_id: leg.chainId,
          data: leg.data,
          from: build.walletAddress,
          gas_limit: hex(leg.gas),
          max_fee_per_gas: hex(leg.maxFeePerGas),
          max_priority_fee_per_gas: hex(leg.maxPriorityFeePerGas),
          nonce: leg.nonce,
          to: leg.to,
          type: 2,
          value: hex(leg.value)
        }
      });
      body = await this.requestJson("POST", submitPath, {
        ...ids,
        operationId: build.operationId,
        signedTransaction: signed.signedTransaction
      });
    }
    return { build, submitted: true, result: body };
  }
  async perpsDepositStatus(clientDepositId) {
    this.requireKey("perpsDepositStatus()");
    return this.requestJson("GET", `/api/v1/agent/perps/deposit/${encodeURIComponent(clientDepositId)}`);
  }
  perpsBuilder() {
    return resolveHyperliquidBuilder(this.hyperliquidBuilder);
  }
  perpsBuilderTrust() {
    return {
      address: this.perpsBuilder(),
      source: this.hyperliquidBuilder === undefined ? "release" : "override"
    };
  }
  async perpsComplete(build, ref, method) {
    if (ref.walletId === "embedded" && (build.walletId !== "embedded" || build.signer !== "embedded" || build.address.toLowerCase() !== await this.perpsWalletAddress("embedded")))
      throw new Error("Embedded perps account mismatch");
    build = { ...build, preview: { ...build.preview, builderTrust: this.perpsBuilderTrust() } };
    const params = ref;
    const opts = {
      builder: this.perpsBuilder(),
      network: this.hyperliquidNetwork,
      keyReduceOnly: build.perpsReduceOnly === true
    };
    const check = method === "spotOrder" || method === "spotCancel" ? await verifySpotBuildAgainstVenue(build, {
      ...opts,
      intent: { method, params },
      address: build.address,
      fetcher: this.fetchImpl
    }) : method === "setup" ? verifyPerpsBuild(build, { ...opts, intent: { method, params } }) : await verifyPerpsBuildAgainstVenue(build, {
      ...opts,
      intent: { method, params },
      address: build.address,
      fetcher: this.fetchImpl,
      now: Date.now
    });
    if (!check.ok)
      throw new PerpsBuildRefused(check.reason, ref.walletId === "embedded", build.clientId ?? null, build.cloid ?? null, build.perpOrderId ?? null);
    if (ref.submit === false)
      return { build, signature: null, submitted: false, exchange: null };
    const signature = ref.walletId === "embedded" ? hyperliquidSignatureHex(build.signature) : await this.signLinkedTypedData({
      linkedWalletId: ref.walletId,
      privyWalletId: ref.privyWalletId,
      typedData: build.typedData
    });
    try {
      const res = await this.fetchImpl(HYPERLIQUID_EXCHANGE_URLS[this.hyperliquidNetwork], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(hyperliquidExchangeBody(build.action, build.nonce, signature))
      });
      const text = await res.text();
      if (!res.ok) {
        if (ref.walletId === "embedded")
          throw new PerpsMaybeLanded(build.clientId ?? null, build.cloid ?? null, hyperliquidExchangeBody(build.action, build.nonce, signature));
        return { build, signature, submitted: false, exchange: null, submitError: `HTTP ${res.status}: ${text}` };
      }
      const exchange = JSON.parse(text);
      if (ref.walletId === "embedded" && hyperliquidExchangeOutcome(exchange).status === "unknown")
        throw new PerpsMaybeLanded(build.clientId ?? null, build.cloid ?? null, hyperliquidExchangeBody(build.action, build.nonce, signature));
      const outcome = hyperliquidExchangeOutcome(exchange);
      const partial = method === "open" ? hyperliquidLandedWithRefusedLegs(build.action, outcome) : null;
      return {
        build,
        signature,
        submitted: true,
        exchange,
        outcome,
        ...partial ? { landed: partial.landed, refusedLegs: partial.refused } : {}
      };
    } catch (err) {
      if (ref.walletId === "embedded")
        throw new PerpsMaybeLanded(build.clientId ?? null, build.cloid ?? null, hyperliquidExchangeBody(build.action, build.nonce, signature));
      return {
        build,
        signature,
        submitted: false,
        exchange: null,
        submitError: err instanceof Error ? err.message : String(err)
      };
    }
  }
  async perpsScheduleCancel(params) {
    this.requireKey("perpsScheduleCancel()");
    const clear = params.clear === true;
    if (clear === (params.seconds !== undefined))
      throw new Error("perpsScheduleCancel(): give seconds, or clear: true");
    const build = await this.requestJson("POST", "/api/v1/agent/perps/schedule-cancel", {
      walletId: params.walletId,
      ...clear ? { clear: true } : { seconds: params.seconds }
    });
    const result = await this.perpsComplete(build, params, "scheduleCancel");
    if (result.outcome?.status === "rejected")
      return { ...result, submitError: `PERPS_SCHEDULE_CANCEL_REJECTED: ${result.outcome.error}` };
    if (result.outcome?.status !== "confirmed")
      return result;
    let acknowledged = false;
    try {
      const ack = await this.requestJson("POST", "/api/v1/agent/perps/schedule-cancel/ack", {
        walletId: params.walletId,
        perpOrderId: build.perpOrderId,
        exchange: result.exchange
      });
      acknowledged = ack.acknowledged === true;
    } catch {
      acknowledged = false;
    }
    return { ...result, acknowledged };
  }
  async perpsTpsl(params, options = {}) {
    this.requireKey("perpsTpsl()");
    const { walletId, privyWalletId: _p, submit: _s, hide, ...tpsl } = params;
    return runPerpsTpsl(await this.perpsWorkflowIo(params, options.reviewBuild), {
      ...tpsl,
      ...hideRequested(hide) ? { hide: true } : {}
    });
  }
  async perpsFlatten(params) {
    this.requireKey("perpsFlatten()");
    return runPerpsFlatten(await this.perpsWorkflowIo(params), { scope: params.scope ?? "all" });
  }
  async perpsFlattenPlan(params) {
    this.requireKey("perpsFlattenPlan()");
    return planPerpsFlatten({
      network: this.hyperliquidNetwork,
      walletId: params.walletId,
      address: await this.perpsWalletAddress(params.walletId),
      fetcher: this.fetchImpl,
      now: Date.now
    }, { scope: params.scope ?? "all" });
  }
  async perpsWorkflowIo(ref, reviewBuild) {
    const address2 = await this.perpsWalletAddress(ref.walletId);
    const builder = this.perpsBuilder();
    const reduceOnly = await this.getPerpsReduceOnly().catch(() => null);
    let embeddedSignature;
    return {
      network: this.hyperliquidNetwork,
      walletId: ref.walletId,
      address: address2,
      builder,
      keyReduceOnly: reduceOnly === null ? true : reduceOnly.perpsReduceOnly,
      fetcher: this.fetchImpl,
      now: Date.now,
      build: async (path, body) => {
        const build = await this.requestJson("POST", path, body);
        embeddedSignature = build.signature;
        return build;
      },
      read: (path) => this.requestJson("GET", path),
      sign: (typedData) => ref.walletId === "embedded" ? Promise.resolve(hyperliquidSignatureHex(embeddedSignature)) : this.signLinkedTypedData({ linkedWalletId: ref.walletId, privyWalletId: ref.privyWalletId, typedData }),
      mode: ref.submit === false ? "no-submit" : "submit",
      reviewBuild,
      cloid: () => {
        const bytes = new Uint8Array(16);
        globalThis.crypto.getRandomValues(bytes);
        return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      }
    };
  }
  async getPerpsReduceOnly() {
    this.requireKey("getPerpsReduceOnly()");
    return this.requestJson("GET", "/api/v1/agent/keys/self/perps-reduce-only");
  }
  async setPerpsReduceOnly(perpsReduceOnly) {
    this.requireKey("setPerpsReduceOnly()");
    return this.requestJson("PUT", "/api/v1/agent/keys/self/perps-reduce-only", {
      perpsReduceOnly
    });
  }
  async setKeyPerpsReduceOnly(keyPrefix, perpsReduceOnly, owner) {
    const res = await this.fetchImpl(`${this.apiUrl}/api/v1/agent/keys/${encodeURIComponent(keyPrefix)}/perps-reduce-only`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.bearerToken}` },
      body: JSON.stringify({ perpsReduceOnly })
    });
    return this.parseResponse(res);
  }
  async perpsWithdraw(params) {
    this.requireKey("perpsWithdraw()");
    if (this.hyperliquidNetwork !== "mainnet")
      throw new Error("perpsWithdraw: withdrawals are mainnet only");
    if (params.walletId === "embedded")
      throw new Error("perpsWithdraw: an embedded wallet's withdrawal is signed by its owner in the browser, on candle.tv");
    if (this.perpsWithdrawPins === null) {
      throw new Error("perpsWithdraw: no withdrawal pins are set; nothing was built");
    }
    const amountMicros = parseWithdrawAmount(params.amountUsdc);
    if (amountMicros === null)
      throw new Error("perpsWithdraw: amountUsdc must be a positive decimal, at most 6 dp");
    const id = params.clientWithdrawalId ?? `withdraw-${crypto.randomUUID()}`;
    let answer = await this.perps.withdraw.build({
      clientWithdrawalId: id,
      amountUsdc: params.amountUsdc,
      to: params.to,
      wallet: params.walletId
    });
    for (let step = 0;answer.status === "sweeping"; step++) {
      if (step >= 128)
        throw new Error(`perpsWithdraw: sweep step limit; resume ${id}`);
      const sweep = answer;
      const next = sweep.nextTransfer;
      if (!next || next.walletId !== params.walletId || !["fromDex", "fromSpot"].includes(next.mode))
        throw new Error("perpsWithdraw: refused an invalid own-balance sweep");
      const problem = verifyOwnTransferBuild(next, {
        id: next.id,
        account: params.account,
        mode: next.mode,
        dex: next.dex,
        amountMicros: null
      });
      if (problem)
        throw new Error(`perpsWithdraw: sweep refused: ${problem}`);
      await this.submitOwnTransfer(next, { walletId: params.walletId, privyWalletId: params.privyWalletId });
      answer = await this.perps.withdraw.build({
        clientWithdrawalId: id,
        amountUsdc: params.amountUsdc,
        to: params.to,
        wallet: params.walletId
      });
    }
    const build = answer;
    if (build.status !== "quoted") {
      throw new Error(`perpsWithdraw: withdrawal ${id} is already ${build.status}; read it with perps.withdraw.get()`);
    }
    const mapping = verifyWithdrawMapping(build, {
      id,
      account: params.account,
      to: params.to,
      amountMicros,
      ownDestinations: params.ownDestinations,
      pins: this.perpsWithdrawPins
    });
    if (!mapping.ok)
      throw new Error(`perpsWithdraw: refused to sign this withdrawal: ${mapping.reason}`);
    const mappingSignature = await this.signLinkedTypedData({
      linkedWalletId: params.walletId,
      privyWalletId: params.privyWalletId,
      typedData: build.typedData
    });
    const authorization = await this.perps.withdraw.authorize({ clientWithdrawalId: id, signature: mappingSignature });
    const send = verifyWithdrawSendAsset(authorization, {
      mappingNonce: build.nonce,
      amountMicros,
      pins: this.perpsWithdrawPins
    });
    if (!send.ok)
      throw new Error(`perpsWithdraw: refused to sign the transfer: ${send.reason}`);
    const signature = await this.signLinkedTypedData({
      linkedWalletId: params.walletId,
      privyWalletId: params.privyWalletId,
      typedData: authorization.typedData
    });
    let exchange = null;
    let submitError;
    try {
      const res = await this.fetchImpl(HYPERLIQUID_EXCHANGE_URLS.mainnet, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(hyperliquidExchangeBody(authorization.action, authorization.nonce, signature))
      });
      const text = await res.text();
      if (res.ok)
        exchange = JSON.parse(text);
      else
        submitError = `HTTP ${res.status}: ${text}`;
    } catch (err) {
      submitError = err instanceof Error ? err.message : String(err);
    }
    if (exchange !== null) {
      await this.perps.withdraw.reportSubmitted({ clientWithdrawalId: id, exchangeResponse: exchange }).catch(() => {});
    }
    return {
      build,
      authorization,
      signature,
      submitted: exchange !== null,
      exchange,
      ...submitError !== undefined ? { submitError } : {}
    };
  }
  async perpsTransfer(params) {
    const { walletId, account, privyWalletId, submit, ...request } = params;
    this.requireKey("perpsTransfer()");
    if (this.hyperliquidNetwork !== "mainnet")
      throw new Error("perpsTransfer: transfers are mainnet only");
    if (request.all === true ? request.amountUsdc !== undefined || !["fromDex", "fromSpot"].includes(request.mode) : transferAmountMicros(request.amountUsdc) === null)
      throw new Error("perpsTransfer: invalid amount or all direction");
    const result = await this.perps.transfer.build({ ...request, wallet: walletId });
    if (result.status !== "built")
      return result;
    const build = result;
    const problem = verifyOwnTransferBuild(build, {
      id: request.clientTransferId,
      account,
      mode: request.mode,
      dex: request.dex,
      amountMicros: request.all ? null : transferAmountMicros(request.amountUsdc)
    });
    if (problem)
      throw new Error(`perpsTransfer: refused build: ${problem}`);
    if (submit === false)
      return { ...result, submitted: false };
    return this.submitOwnTransfer(build, { walletId, privyWalletId });
  }
  async submitOwnTransfer(build, wallet) {
    const signature = build.signature ?? await this.signLinkedTypedData({
      linkedWalletId: wallet.walletId,
      privyWalletId: wallet.privyWalletId,
      typedData: build.typedData
    });
    const exchangeBody = hyperliquidExchangeBody(build.action, Number(build.nonce), signature);
    let exchange;
    try {
      const response = await this.fetchImpl(HYPERLIQUID_EXCHANGE_URLS.mainnet, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(exchangeBody)
      });
      exchange = JSON.parse(await response.text());
      if (!response.ok || hyperliquidExchangeOutcome(exchange).status === "unknown")
        throw new Error("unconfirmed venue answer");
    } catch {
      throw new PerpsMaybeLanded(build.id, null, exchangeBody);
    }
    const reported = await this.perps.transfer.reportSubmitted({
      clientTransferId: build.id,
      exchangeResponse: exchange
    });
    if (hyperliquidExchangeOutcome(exchange).status === "rejected")
      throw new Error(`perpsTransfer: venue refused ${build.id}`);
    return { ...reported, exchange, signature, submitted: true };
  }
  async signLinkedTypedData(params) {
    if (!params.privyWalletId)
      throw new Error("TEE perps signing requires privyWalletId");
    if (!this.privyAppId) {
      throw new Error("perps signing requires privyAppId in CandleClientOptions (the relay's Privy app id)");
    }
    if (!this.secretStore)
      throw new Error("perps signing requires a secretStore in CandleClientOptions");
    const privateKeyPem = await this.secretStore.get(params.linkedWalletId);
    if (!privateKeyPem) {
      throw new Error(`perps: no signer key stored for linked wallet "${params.linkedWalletId}"`);
    }
    const body = hyperliquidRelayBody(params.typedData);
    const authorizationSignature = await buildPrivyAuthorizationSignature({
      privateKeyPem,
      privyWalletId: params.privyWalletId,
      appId: this.privyAppId,
      body
    });
    const res = await this.requestJson("POST", `/api/v1/agent/wallets/${encodeURIComponent(params.linkedWalletId)}/sign`, { authorizationSignature, body });
    if (typeof res.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(res.signature)) {
      throw new Error("perps: the relay returned no signature");
    }
    return res.signature;
  }
  requireKey(method) {
    if (!this.apiKey) {
      throw new Error(`${method} requires an apiKey: pass one in CandleClientOptions (new CandleClient({ apiKey }))`);
    }
  }
  headers(opts = {}) {
    const headers = {};
    if (opts.json)
      headers["content-type"] = "application/json";
    if (opts.contentType)
      headers["content-type"] = opts.contentType;
    if (this.apiKey)
      headers["x-api-key"] = this.apiKey;
    return headers;
  }
  async runOperation(ids, flow, steps) {
    const op = { sent: false, ids: { ...ids } };
    try {
      return await steps(op);
    } catch (error) {
      if (!op.sent)
        throw error;
      throw withOperationIds(error, op.ids, flow);
    }
  }
  async requestJson(method, path, body, op) {
    const init = {
      method,
      headers: this.headers({ json: body !== undefined }),
      ...body !== undefined ? { body: JSON.stringify(body) } : {}
    };
    if (op)
      op.sent = true;
    const res = await this.fetchImpl(`${this.apiUrl}${path}`, init);
    return this.parseResponse(res);
  }
  agentRequest(req) {
    return this.requestJson(req.method, req.path, req.body);
  }
  async parseResponse(res) {
    noteLatestSdkVersion(res.headers?.get?.("x-candle-sdk-latest") ?? null);
    const text = await res.text();
    if (!res.ok)
      throw candleApiErrorFromResponse(res.status, text, requestIdOf(res));
    return JSON.parse(text);
  }
  async jsonRpcCall(url, method, params) {
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`JSON-RPC ${method} against ${describeRpcEndpoint(url)} failed: HTTP ${res.status}: ${text}`);
    }
    const parsed = JSON.parse(text);
    if (parsed.error) {
      throw new JsonRpcError({
        code: parsed.error.code,
        message: formatJsonRpcErrorMessage(method, url, parsed.error),
        data: parsed.error.data
      });
    }
    if (typeof parsed.result !== "string") {
      throw new Error(`JSON-RPC ${method} against ${describeRpcEndpoint(url)} returned a non-string result: ${JSON.stringify(parsed.result)}`);
    }
    return parsed.result;
  }
  async jsonRpcCallRaw(url, method, params) {
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`JSON-RPC ${method} against ${describeRpcEndpoint(url)} failed: HTTP ${res.status}: ${text}`);
    }
    const parsed = JSON.parse(text);
    if (parsed.error) {
      throw new JsonRpcError({
        code: parsed.error.code,
        message: formatJsonRpcErrorMessage(method, url, parsed.error),
        data: parsed.error.data
      });
    }
    return parsed.result;
  }
}

class EvmLegOutcome extends Error {
  kind;
  txHash;
  cause;
  constructor(args) {
    super(args.cause instanceof Error ? args.cause.message : String(args.cause), { cause: args.cause });
    this.name = "EvmLegOutcome";
    this.kind = args.kind;
    this.txHash = args.txHash;
    this.cause = args.cause;
  }
}
var evmReceiptWaitForTest = null;
function tradeLandedFeeLegError(args) {
  if (args.err instanceof EvmLegOutcome) {
    return new TradeLandedFeeLegError({
      clientTradeId: args.clientTradeId,
      tradeTxHash: args.tradeTxHash,
      cause: args.err.cause,
      feeOutcome: args.err.kind,
      ...args.err.kind !== "not-broadcast" && args.err.txHash !== undefined ? { feeTxHash: args.err.txHash } : {}
    });
  }
  return new TradeLandedFeeLegError({
    clientTradeId: args.clientTradeId,
    tradeTxHash: args.tradeTxHash,
    cause: args.err,
    feeOutcome: "not-broadcast"
  });
}
function selfLaunchFeeLegError(args) {
  const outcome = args.err instanceof EvmLegOutcome ? args.err : undefined;
  return new SelfLaunchOutcomeError({
    clientLaunchId: args.clientLaunchId,
    createCurveTxHash: args.createCurveTxHash,
    step: "feeTransfer",
    feeOutcome: outcome?.kind ?? "not-broadcast",
    ...outcome?.txHash !== undefined ? { feeTxHash: outcome.txHash } : {},
    cause: outcome ? outcome.cause : args.err
  });
}
function solanaSignedTxSignature(signedTransaction, encoding) {
  const enc2 = encoding.toLowerCase();
  let bytes;
  try {
    if (enc2 === "base64")
      bytes = fromBase64(signedTransaction);
    else if (enc2 === "base58")
      bytes = base582.decode(signedTransaction);
    else
      return;
  } catch {
    return;
  }
  const count = bytes[0];
  if (count === undefined || count === 0 || count >= 128 || bytes.length < 1 + count * 64)
    return;
  const first = bytes.subarray(1, 65);
  if (first.every((byte) => byte === 0))
    return;
  return base582.encode(first);
}
function evmSignedTxHash(signedTransaction, encoding) {
  const enc2 = encoding.toLowerCase();
  let bytes;
  if (enc2 === "base64") {
    bytes = fromBase64(signedTransaction);
  } else if (enc2 === "hex" || enc2 === "rlp" || signedTransaction.startsWith("0x")) {
    const hex2 = signedTransaction.startsWith("0x") ? signedTransaction.slice(2) : signedTransaction;
    if (!/^[0-9a-fA-F]+$/.test(hex2) || hex2.length % 2 !== 0)
      return;
    bytes = new Uint8Array(hex2.length / 2);
    for (let i = 0;i < bytes.length; i++)
      bytes[i] = Number.parseInt(hex2.slice(i * 2, i * 2 + 2), 16);
  }
  if (!bytes || bytes.length === 0)
    return;
  let hex = "";
  for (const b of keccak_2562(bytes))
    hex += b.toString(16).padStart(2, "0");
  return `0x${hex}`;
}
function isDefiniteBroadcastRejection(err) {
  if (!(err instanceof JsonRpcError))
    return false;
  const rpcMessage = err.message.match(/\(code -?\d+\): (.*)$/)?.[1]?.toLowerCase();
  return rpcMessage === "insufficient funds for gas * price + value" || rpcMessage === "intrinsic gas too low" || rpcMessage === "invalid sender";
}
function isRevertedReceipt(err) {
  return err instanceof Error && err.message.includes("transaction reverted (receipt status 0x0)");
}
function generateSdkId() {
  return `sdk-${crypto.randomUUID()}`;
}
function generateClientLaunchId() {
  return generateSdkId();
}
function generateClientTradeId() {
  return generateSdkId();
}
var sdkUpdateWarned = false;
function noteLatestSdkVersion(value) {
  if (sdkUpdateWarned || !value || !/^\d+\.\d+\.\d+$/.test(value))
    return;
  const [a1 = 0, a2 = 0, a3 = 0] = value.split(".").map(Number);
  const [b1 = 0, b2 = 0, b3 = 0] = SDK_VERSION.split(".").map(Number);
  const isNewer = a1 !== b1 ? a1 > b1 : a2 !== b2 ? a2 > b2 : a3 > b3;
  if (!isNewer)
    return;
  if (typeof process !== "undefined" && process.env?.CANDLE_NO_UPDATE_NOTICE)
    return;
  sdkUpdateWarned = true;
  console.warn(`@candledottv/agent-sdk ${value} is available (running ${SDK_VERSION}). Update: npm install @candledottv/agent-sdk@latest (set CANDLE_NO_UPDATE_NOTICE=1 to silence)`);
}
// src/keychain-secret-store.ts
import { spawn, spawnSync } from "node:child_process";
var SERVICE = "tv.candle.cli";
function walletSignerRef(walletRef) {
  return `wallet_signer_${walletRef}`;
}
function pemToStoredSigner(pem) {
  return pem.replace(/-----BEGIN PRIVATE KEY-----/, "").replace(/-----END PRIVATE KEY-----/, "").replace(/\s+/g, "");
}
function storedSignerToPem(stored) {
  const lines = stored.match(/.{1,64}/g) ?? [stored];
  return `-----BEGIN PRIVATE KEY-----
${lines.join(`
`)}
-----END PRIVATE KEY-----
`;
}
function assertStorable(value) {
  if (!/^[A-Za-z0-9+/]+=*$/.test(value)) {
    throw new Error("Refusing to store a signer value that is not single-line base64");
  }
}
var UNSAFE_FOR_SECURITY_COMMAND_LINE = /["\\\n\r]/;
function assertSafeRef(ref) {
  if (UNSAFE_FOR_SECURITY_COMMAND_LINE.test(ref)) {
    throw new Error("Refusing to use this wallet reference against the macOS Keychain: it contains a quote, " + "backslash, or newline, which could break out of the quoted argument on security's " + "command-on-stdin line");
  }
}
var RUN_TIMEOUT_MS = 1e4;
var realExec = (binary, args, stdin) => new Promise((resolvePromise, reject) => {
  const child = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"], env: process.env });
  let stdout = "";
  let settled = false;
  const timeout = setTimeout(() => {
    if (!settled)
      child.kill("SIGKILL");
  }, RUN_TIMEOUT_MS);
  child.stdin.on("error", () => {});
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.on("error", (err) => {
    if (settled)
      return;
    settled = true;
    clearTimeout(timeout);
    reject(err);
  });
  child.on("close", (status) => {
    if (settled)
      return;
    settled = true;
    clearTimeout(timeout);
    resolvePromise({ status: status ?? 1, stdout });
  });
  if (stdin !== undefined)
    child.stdin.write(stdin);
  child.stdin.end();
});

class KeychainSecretStore {
  backend;
  exec;
  constructor(opts = {}) {
    this.backend = opts.backend ?? (process.platform === "darwin" ? "security" : "secret-tool");
    this.exec = opts.exec ?? realExec;
  }
  static detect() {
    const backend = process.platform === "darwin" ? "security" : "secret-tool";
    const found = spawnSync("which", [backend], { env: process.env }).status === 0;
    return found ? new KeychainSecretStore({ backend }) : null;
  }
  async get(walletRef) {
    const ref = walletSignerRef(walletRef);
    const result = this.backend === "security" ? await this.exec("security", ["find-generic-password", "-s", SERVICE, "-a", ref, "-w"]) : await this.exec("secret-tool", ["lookup", "service", SERVICE, "account", ref]);
    if (result.status !== 0)
      return null;
    const value = result.stdout.replace(/\n$/, "");
    if (value.length === 0)
      return null;
    return value.includes("BEGIN PRIVATE KEY") ? value : storedSignerToPem(value);
  }
  async set(walletRef, privateKeyPem) {
    const ref = walletSignerRef(walletRef);
    const value = pemToStoredSigner(privateKeyPem);
    assertStorable(value);
    if (this.backend === "security") {
      assertSafeRef(ref);
      const command = `add-generic-password -U -s "${SERVICE}" -a "${ref}" -w "${value}"
`;
      const result2 = await this.exec("security", ["-i"], command);
      if (result2.status !== 0)
        throw new Error(`Failed to store signer in the macOS Keychain (${result2.status})`);
      return;
    }
    const result = await this.exec("secret-tool", ["store", "--label=Candle CLI", "service", SERVICE, "account", ref], value);
    if (result.status !== 0)
      throw new Error(`Failed to store signer via secret-tool (${result.status})`);
  }
  async delete(walletRef) {
    const ref = walletSignerRef(walletRef);
    if (this.backend === "security") {
      assertSafeRef(ref);
      await this.exec("security", ["-i"], `delete-generic-password -s "${SERVICE}" -a "${ref}"
`);
      return;
    }
    await this.exec("secret-tool", ["clear", "service", SERVICE, "account", ref]);
  }
}
// src/plans.ts
var PLAN_CAPABILITY_NOTE = "A capability marked yes is what the plan allows. It is subject to the deployment's own switches (perps and own-wallet bridges each have one) and to the wallet, scopes and setup the feature needs. Every plan can launch a token from its embedded wallet, with an optional dev buy (same transaction on Solana; best-effort follow-up on Hood), through the headless launch; the two launch rows are additional routes, not the only ones.";
var PLAN_CAPABILITY_LABELS = {
  tradeCandleTokens: "Trade Candle-launched tokens",
  tradeBaseAssets: "Trade base assets",
  freeBaseTransfers: "Base-pair swaps and own-wallet bridges (when enabled), no Candle fee",
  sellExternalTokens: "Sell tokens not launched on Candle",
  buyExternalTokens: "Buy tokens not launched on Candle",
  hyperliquidPerps: "Hyperliquid perps (when enabled)",
  selfLaunch: "Launch from a linked or TEE wallet (self-signed)",
  atomicLaunch: "Atomic launch: launch + 1–4 first buys in one bundle",
  createLinkedWallets: "Create linked wallets",
  importLinkedWallets: "Import linked wallets",
  limitOrders: "Limit orders",
  quant: "Quant deep analyses (Max)",
  strategyLab: "Strategy lab (saved strategies stay Max)"
};
var PLAN_LABELS = { free: "Free", believer: "Believer", pro: "Pro", max: "Max" };
function planLabel(plan) {
  return Object.hasOwn(PLAN_LABELS, plan) ? PLAN_LABELS[plan] : plan;
}
function formatPlanBps(bps) {
  return bps === 0 ? "none" : `${Number((bps / 100).toFixed(4))}%`;
}
function count(n) {
  return n.toLocaleString("en-US");
}
function priceCell(entry) {
  if (entry.price)
    return `$${count(entry.price.pricePerMonthUsd)} a month`;
  return entry.plan === "free" ? "free" : "not sold";
}
function planTableRows(table) {
  const plans = table.plans;
  const row = (label, cell) => [label, ...plans.map(cell)];
  const rows = [
    row("Price", priceCell),
    row("Agent trade fee", (e) => formatPlanBps(e.feeBps)),
    row("Perps builder fee", (e) => formatPlanBps(e.perpFeeBps)),
    row("Requests per minute", (e) => count(e.limits.rateLimitPerMin)),
    row("Launches per day", (e) => count(e.limits.dailyLaunchCap)),
    row("Uploads per minute", (e) => count(e.limits.uploadsPerMin)),
    row("Linked wallets", (e) => count(e.limits.linkedWallets))
  ];
  if (plans.some((e) => typeof e.limits.labReplaysPerDay === "number")) {
    rows.push(row("Strategy lab replays", (e) => typeof e.limits.labReplaysPerDay === "number" ? `${count(e.limits.labReplaysPerDay)} a day` : "-"));
  }
  const known = Object.keys(PLAN_CAPABILITY_LABELS);
  const served = new Set;
  for (const entry of plans)
    for (const key of Object.keys(entry.capabilities ?? {}))
      served.add(key);
  const keys = [
    ...known.filter((k) => served.has(k)),
    ...[...served].filter((k) => !Object.hasOwn(PLAN_CAPABILITY_LABELS, k))
  ];
  for (const key of keys) {
    const label = Object.hasOwn(PLAN_CAPABILITY_LABELS, key) ? PLAN_CAPABILITY_LABELS[key] : key;
    rows.push(row(label, (e) => {
      const value = e.capabilities?.[key];
      return value === true ? "yes" : value === false ? "no" : "-";
    }));
  }
  return { headers: ["", ...plans.map((e) => planLabel(e.plan))], rows };
}
function planPromotionLine(table) {
  if (!(table.promoMaxDays > 0))
    return null;
  const days = table.promoMaxDays === 1 ? "1 day" : `${table.promoMaxDays} days`;
  return `A first Pro purchase includes Max for its first ${days}, then continues on Pro.`;
}
function planTableMarkdown(table) {
  const { headers, rows } = planTableRows(table);
  const line = (cells) => `| ${cells.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join(`
`);
}
// src/quant.ts
var QUANT_AGENT_PATH = "/api/v1/agent/quant";
var QUANT_CALL_TIMEOUT_MS = 5000;
var QUANT_POLL_TIMEOUT_MS = 35000;
var QUANT_DEFAULT_MAX_TEXT_CHARS = 4000;
function quantCodePoints(text) {
  let n = 0;
  for (const _ of text)
    n++;
  return n;
}
function newClientTurnId() {
  return crypto.randomUUID();
}
function quantRefusalCode(body) {
  const record2 = asRecord(body);
  if (typeof record2?.code === "string")
    return record2.code;
  const inner = asRecord(record2?.error);
  return typeof inner?.code === "string" ? inner.code : undefined;
}
function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function refusalOf(status, body) {
  const record2 = asRecord(body) ?? {};
  const relayCode = typeof record2.code === "string" ? record2.code : undefined;
  const code = quantRefusalCode(body) ?? `HTTP_${status}`;
  const refusal = { code, status, shape: relayCode !== undefined ? "relay" : "envelope" };
  if (typeof record2.retryable === "boolean")
    refusal.retryable = record2.retryable;
  if (typeof record2.resetsAt === "string" || typeof record2.resetsAt === "number")
    refusal.resetsAt = record2.resetsAt;
  if (typeof record2.turnId === "string")
    refusal.turnId = record2.turnId;
  if (typeof record2.limit === "number")
    refusal.limit = record2.limit;
  return refusal;
}
function parseStatus(body) {
  const b = asRecord(body);
  if (typeof b?.enabled !== "boolean")
    return;
  const status = { enabled: b.enabled };
  if (typeof b.allowed === "boolean")
    status.allowed = b.allowed;
  if (typeof b.tier === "string" || b.tier === null)
    status.tier = b.tier;
  if (typeof b.marketAccess === "boolean")
    status.marketAccess = b.marketAccess;
  if (typeof b.linked === "boolean")
    status.linked = b.linked;
  if (typeof b.remaining === "number" || b.remaining === null)
    status.remaining = b.remaining;
  if (typeof b.maxTextChars === "number" || b.maxTextChars === null)
    status.maxTextChars = b.maxTextChars;
  if (typeof b.activeTurnId === "string" || b.activeTurnId === null)
    status.activeTurnId = b.activeTurnId;
  return status;
}
function parseTurn(body) {
  const b = asRecord(body);
  if (typeof b?.turnId !== "string" || b.turnId.length === 0)
    return;
  return { turnId: b.turnId, ...typeof b.cursor === "number" ? { cursor: b.cursor } : {} };
}
function parseEvents(body) {
  const b = asRecord(body);
  if (!b || !Array.isArray(b.events) || typeof b.next !== "number" || typeof b.status !== "string")
    return;
  const events = [];
  for (const raw2 of b.events) {
    const e = asRecord(raw2);
    if (typeof e?.seq !== "number" || typeof e.kind !== "string")
      continue;
    events.push({
      seq: e.seq,
      kind: e.kind,
      data: asRecord(e.data) ?? {},
      ...typeof e.createdAt === "string" ? { createdAt: e.createdAt } : {}
    });
  }
  return { events, next: b.next, status: b.status };
}
var HTTPS = /^https:\/\/\S+$/;
function parseQuantTerms(body) {
  const b = asRecord(body);
  if (typeof b?.version !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.version))
    return;
  if (typeof b.termsUrl !== "string" || !HTTPS.test(b.termsUrl))
    return;
  if (typeof b.privacyUrl !== "string" || !HTTPS.test(b.privacyUrl))
    return;
  if (typeof b.accept !== "string" || b.accept.trim().length === 0)
    return;
  return { version: b.version, termsUrl: b.termsUrl, privacyUrl: b.privacyUrl, accept: b.accept };
}
function parseHistory(body) {
  const b = asRecord(body);
  if (!b || !Array.isArray(b.items))
    return;
  const items = [];
  for (const raw2 of b.items) {
    const item = asRecord(raw2);
    if (typeof item?.id !== "string" || typeof item.text !== "string")
      continue;
    if (item.role !== "user" && item.role !== "assistant")
      continue;
    items.push({
      id: item.id,
      role: item.role,
      text: item.text,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : ""
    });
  }
  return { items, next: typeof b.next === "string" ? b.next : null };
}
function createQuantKeyClient(options) {
  const base = new URL(options.apiUrl);
  const local = base.hostname === "localhost" || base.hostname === "127.0.0.1" || base.hostname === "[::1]";
  if (base.protocol !== "https:" && !(base.protocol === "http:" && local)) {
    throw new Error("Quant needs an https API URL: the key would otherwise travel in clear.");
  }
  const root = base.toString().replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;
  const callMs = options.callTimeoutMs ?? QUANT_CALL_TIMEOUT_MS;
  const pollMs = options.pollTimeoutMs ?? QUANT_POLL_TIMEOUT_MS;
  async function call(method, path, parse, opts) {
    const controller = new AbortController;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, opts.timeoutMs);
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await doFetch(`${root}${QUANT_AGENT_PATH}${path}`, {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          "x-api-key": options.apiKey,
          accept: "application/json",
          ...opts.body !== undefined ? { "content-type": "application/json" } : {}
        },
        ...opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}
      });
      let body;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      if (!response.ok)
        return { ok: false, refusal: refusalOf(response.status, body) };
      const parsed = parse(body);
      if (parsed === undefined) {
        return { ok: false, refusal: { code: "BAD_RESPONSE", status: response.status, shape: "transport" } };
      }
      return { ok: true, status: response.status, body: parsed };
    } catch {
      return {
        ok: false,
        refusal: { code: timedOut ? "TIMEOUT" : "NETWORK_ERROR", status: 0, shape: "transport", retryable: true }
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
  const turnPath = (turnId) => `/turns/${encodeURIComponent(turnId)}`;
  return {
    status: () => call("GET", "/status", parseStatus, { timeoutMs: callMs }),
    sendTurn: (input) => call("POST", "/turns", parseTurn, {
      body: { text: input.text, clientTurnId: input.clientTurnId },
      timeoutMs: callMs
    }),
    events: (turnId, after, opts) => call("GET", `${turnPath(turnId)}/events?after=${Math.max(0, Math.floor(after))}`, parseEvents, {
      timeoutMs: pollMs,
      ...opts?.signal ? { signal: opts.signal } : {}
    }),
    cancel: (turnId) => call("POST", `${turnPath(turnId)}/cancel`, (body) => asRecord(body) ?? {}, { timeoutMs: callMs }),
    history: (input = {}) => {
      const query3 = new URLSearchParams;
      if (input.before !== undefined)
        query3.set("before", input.before);
      if (input.limit !== undefined)
        query3.set("limit", String(input.limit));
      const encoded = query3.toString();
      const suffix = encoded ? `?${encoded}` : "";
      return call("GET", `/history${suffix}`, parseHistory, { timeoutMs: callMs });
    },
    terms: () => call("GET", "/terms", parseQuantTerms, { timeoutMs: callMs }),
    acceptTerms: (version) => call("POST", "/terms/accept", (body) => asRecord(body) ?? {}, { body: { version }, timeoutMs: callMs })
  };
}
// src/file-lock.ts
var STALE_MS = 30000;
var RETRY_MS = 25;
var TIMEOUT_MS = 1e4;
async function withFileLock(target, fn) {
  const { chmod, mkdir, open, rm, stat } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const dir = dirname(target);
  const created = await mkdir(dir, { recursive: true });
  if (created !== undefined)
    await chmod(dir, 448);
  const lockPath = `${target}.lock`;
  const deadline = Date.now() + TIMEOUT_MS;
  for (;; ) {
    try {
      await (await open(lockPath, "wx")).close();
      break;
    } catch (error) {
      if (error.code !== "EEXIST")
        throw error;
      const age = await stat(lockPath).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
      if (age > STALE_MS) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${lockPath}. Another candle process is writing; if none is running, delete that file.`);
      }
      await new Promise((resolve3) => setTimeout(resolve3, RETRY_MS));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
}

// src/secret-store.ts
class InMemorySecretStore {
  entries = new Map;
  async get(walletRef) {
    return this.entries.get(walletRef) ?? null;
  }
  async set(walletRef, privateKeyPem) {
    this.entries.set(walletRef, privateKeyPem);
  }
  async delete(walletRef) {
    this.entries.delete(walletRef);
  }
}
var PBKDF2_ITERATIONS = 210000;
var SALT_LENGTH_BYTES = 16;
var IV_LENGTH_BYTES = 12;
async function deriveKey(passphrase, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
    "deriveKey"
  ]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, keyMaterial, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

class EncryptedFileSecretStore {
  path;
  passphrase;
  constructor(path, passphrase) {
    this.path = path;
    this.passphrase = passphrase;
  }
  async get(walletRef) {
    const contents = await this.readFile();
    const entry = contents[walletRef];
    if (!entry)
      return null;
    const salt = fromBase64(entry.salt);
    const key = await deriveKey(this.passphrase, salt, entry.iterations);
    const iv = fromBase64(entry.iv);
    const ciphertext = fromBase64(entry.ciphertext);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return new TextDecoder().decode(plaintext);
  }
  async set(walletRef, privateKeyPem) {
    return withFileLock(this.path, async () => {
      const contents = await this.readFile();
      const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH_BYTES));
      const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH_BYTES));
      const key = await deriveKey(this.passphrase, salt, PBKDF2_ITERATIONS);
      const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(privateKeyPem));
      contents[walletRef] = {
        salt: toBase64(salt),
        iv: toBase64(iv),
        ciphertext: toBase64(new Uint8Array(ciphertext)),
        iterations: PBKDF2_ITERATIONS
      };
      await this.writeFile(contents);
    });
  }
  async delete(walletRef) {
    return withFileLock(this.path, async () => {
      const contents = await this.readFile();
      if (!Object.hasOwn(contents, walletRef))
        return;
      delete contents[walletRef];
      await this.writeFile(contents);
    });
  }
  async readFile() {
    const { readFile } = await import("node:fs/promises");
    try {
      const raw2 = await readFile(this.path, "utf8");
      return JSON.parse(raw2);
    } catch (err) {
      if (err.code === "ENOENT")
        return {};
      throw err;
    }
  }
  async writeFile(contents) {
    const { chmod, mkdir, rename, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true });
    await chmod(dir, 448);
    const tmpPath = `${this.path}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(contents, null, 2), { encoding: "utf8", mode: 384 });
    await chmod(tmpPath, 384);
    await rename(tmpPath, this.path);
  }
}
// src/token-inspect.ts
function asRecord2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function parsePreflightBatchItem(raw2) {
  const token = raw2.trim();
  if (!token)
    return null;
  const parts = token.includes(":") && !token.includes(",") ? token.split(":") : token.split(",");
  const chain = parts[0]?.trim();
  const mint = parts[1]?.trim();
  const usdRaw = parts[2]?.trim();
  if (!isHaccChain(chain) || !mint)
    return null;
  if (usdRaw !== undefined && usdRaw.length > 0) {
    const usd = Number(usdRaw);
    if (!Number.isFinite(usd) || usd <= 0)
      return null;
    return { chain, mint, usd };
  }
  return { chain, mint };
}
function parsePreflightBatchText(content) {
  const trimmed = content.trim();
  if (!trimmed)
    return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed))
        return null;
      const items2 = [];
      for (const entry of parsed) {
        const obj = asRecord2(entry);
        if (!isHaccChain(obj.chain) || typeof obj.mint !== "string" || !obj.mint.trim())
          return null;
        const usd = obj.usd !== undefined ? Number(obj.usd) : undefined;
        if (usd !== undefined && (!Number.isFinite(usd) || usd <= 0))
          return null;
        items2.push({ chain: obj.chain, mint: obj.mint.trim(), ...usd !== undefined ? { usd } : {} });
      }
      return items2;
    } catch {
      return null;
    }
  }
  const items = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#"))
      continue;
    if (/^chain\s*,\s*mint\b/i.test(clean))
      continue;
    const item = parsePreflightBatchItem(clean);
    if (!item)
      return null;
    items.push(item);
  }
  return items;
}
var INLINE_BATCH_ENTRY = new RegExp(`^(?:${HACC_CHAINS.join("|")}):.+$`);
function parsePreflightBatchInline(raw2) {
  const inlineParts = raw2.split(",").map((p) => p.trim()).filter(Boolean);
  if (inlineParts.length === 0 || !inlineParts.every((p) => INLINE_BATCH_ENTRY.test(p))) {
    return null;
  }
  const items = [];
  for (const part of inlineParts) {
    const item = parsePreflightBatchItem(part);
    if (!item)
      return null;
    items.push(item);
  }
  return items;
}
function resolvePreflightFreshOption(fresh) {
  const refresh = fresh === true;
  return { fresh: refresh, mode: refresh ? "refresh" : "cached" };
}
function extractTokenInspectionFacts(input) {
  const preflight = asRecord2(input.preflight);
  const quote = asRecord2(preflight.quote);
  const fees = asRecord2(preflight.trade_fee ?? preflight.fees);
  const preflightForensics = asRecord2(preflight.forensics);
  const holders = asRecord2(preflight.holder_quality);
  const card = asRecord2(input.card);
  const cardMarket = asRecord2(card.market);
  const market = asRecord2(input.market);
  const forensics = asRecord2(input.forensics);
  const provenance = [];
  if (Object.keys(preflight).length > 0)
    provenance.push("preflight");
  if (Object.keys(card).length > 0)
    provenance.push("card");
  if (Object.keys(market).length > 0)
    provenance.push("market");
  if (Object.keys(forensics).length > 0)
    provenance.push("forensics");
  const unknownSet = new Set;
  if (Array.isArray(preflight.unknown)) {
    for (const item of preflight.unknown) {
      if (typeof item === "string" && item.trim())
        unknownSet.add(item.trim());
    }
  }
  const cardForensics = asRecord2(card.forensics);
  if (cardForensics.state === "unavailable" || cardForensics.state === "not_covered") {
    unknownSet.add(`forensics:${String(cardForensics.state)}`);
  }
  const cardHacc = asRecord2(card.hacc);
  if (cardHacc.state === "unavailable" || cardHacc.state === "off") {
    unknownSet.add(`hacc:${String(cardHacc.state)}`);
  }
  const sellableRaw = quote.sellable ?? preflight.sellable;
  const holderBandRaw = holders.band ?? holders.calibration_status;
  return {
    chain: input.chain,
    mint: input.mint,
    priceUsd: finiteNumber(preflight.price_usd) ?? finiteNumber(quote.price_usd) ?? finiteNumber(cardMarket.priceUsd) ?? finiteNumber(market.priceUsd),
    clipUsd: finiteNumber(preflight.usd) ?? finiteNumber(quote.usd),
    marketCapUsd: finiteNumber(cardMarket.marketCapUsd) ?? finiteNumber(market.marketCapUsd),
    liquidityUsd: finiteNumber(cardMarket.liquidityUsd) ?? finiteNumber(market.liquidityUsd),
    roundTripImpactPct: finiteNumber(quote.round_trip_impact_pct) ?? finiteNumber(preflight.round_trip_impact_pct),
    sellable: typeof sellableRaw === "boolean" ? sellableRaw : null,
    tradeFeeBuyBps: finiteNumber(fees.buy_bps),
    tradeFeeSellBps: finiteNumber(fees.sell_bps),
    devSoldPct: finiteNumber(preflightForensics.dev_sold_pct) ?? finiteNumber(forensics.devSoldPct),
    holderQualityBand: typeof holderBandRaw === "string" && holderBandRaw.trim() ? holderBandRaw.trim() : null,
    freshnessMs: finiteNumber(preflight.freshness_ms),
    updatedAt: finiteNumber(cardMarket.updatedAt) ?? finiteNumber(card.generatedAt),
    provenance,
    unknown: [...unknownSet].sort()
  };
}
// src/webhooks.ts
import { createHmac, timingSafeEqual } from "node:crypto";
function verifyWebhookSignature(secret, header, body, nowSec, toleranceSec = 300) {
  if (!secret || !header)
    return false;
  let t;
  let v1;
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1)
      return false;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t")
      t = value;
    else if (key === "v1")
      v1 = value;
  }
  if (!t || !v1)
    return false;
  if (!/^\d+$/.test(t))
    return false;
  if (!/^[0-9a-fA-F]+$/.test(v1))
    return false;
  const timestamp = Number(t);
  if (!Number.isSafeInteger(timestamp))
    return false;
  if (Math.abs(nowSec - timestamp) > toleranceSec)
    return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const provided = Buffer.from(v1.toLowerCase(), "hex");
  if (provided.length !== expected.length)
    return false;
  return timingSafeEqual(provided, expected);
}
export {
  AUTH_DEFAULT_API_URL,
  AgentRequestError,
  ApiKeyFileError,
  BRIDGE_ERROR_CODES,
  CANDLE_ACTIVITY_DELIVERY_MODES,
  CANDLE_DATA_DEFAULT_URL,
  CANDLE_DEFAULT_API_URL,
  CANDLE_HYPERLIQUID_BUILDER_ADDRESS,
  CANDLE_PERPS_WITHDRAW_PINS,
  CLI_KEYCHAIN_SERVICE,
  CLUSTER_CAVEAT,
  CLUSTER_LABEL,
  CLUSTER_MESSAGE,
  CLUSTER_REASONS,
  CandleApiError,
  CandleAuthError,
  CandleClient,
  CandleOperationError,
  CrossOriginRedirectError,
  DATA_PRICES_MINTS_CAP,
  DATA_SWAPS_MINTS_CAP,
  EncryptedFileSecretStore,
  FEED_SWAPS_DEFAULT_API_URL,
  FEED_SWAPS_DEFAULT_RING_SIZE,
  FEED_SWAPS_MAX_CHANNELS,
  FIREHOSE_BATCH_MAX_MS,
  FIREHOSE_BATCH_MIN_MS,
  FIREHOSE_DEFAULT_EVENTS,
  FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS,
  FIREHOSE_EVENT_TYPES,
  FIREHOSE_FLOW_MINTS_MAX,
  FIREHOSE_FLOW_WINDOW_DEFAULT,
  FIREHOSE_FLOW_WINDOW_MAX,
  FIREHOSE_FLOW_WINDOW_MIN,
  FIREHOSE_LIFECYCLE_EVENTS,
  FIREHOSE_MINTS_CAP,
  FIREHOSE_MIN_SOL_FLOOR_FILTERED,
  FIREHOSE_MIN_USD_FLOOR_FILTERED,
  FIREHOSE_RECONNECT_BASE_MS,
  FIREHOSE_RECONNECT_JITTER_RATIO,
  FIREHOSE_RECONNECT_MAX_MS,
  FIREHOSE_SCOPES,
  FIREHOSE_STREAM_HEALTHY_MS,
  FIREHOSE_SWAPS_LIMIT_DEFAULT,
  FIREHOSE_SWAPS_LIMIT_MAX,
  FIREHOSE_TRANSFER_MIN_SOL_FLOOR_FILTERED,
  FIREHOSE_TRANSFER_MIN_USD_FLOOR_FILTERED,
  FIREHOSE_VENUES_CAP,
  FIREHOSE_WALLETS_CAP,
  FOLLOWS_MAX_DEFAULT_CAP,
  FOLLOWS_PRO_DEFAULT_CAP,
  HACC_ALPHA_EXPORT_FORMATS,
  HACC_ALPHA_EXPORT_LIMIT_MAX,
  HACC_BATCH_MAX,
  HACC_CALL_TIMEOUT_MS,
  HACC_CATALOG_PATTERNS,
  HACC_CHAINS,
  HACC_CLUSTER_MIN_SIZE_MAX,
  HACC_CUSTOMER_ROWS_MAX,
  HACC_DATASETS,
  HACC_DATASET_MAX_DAYS,
  HACC_DATASET_MAX_HOURS,
  HACC_DEFAULT_URL,
  HACC_EXPORT_MAX_DAYS,
  HACC_FIRST_BUYERS_LIMIT_MAX,
  HACC_FIRST_BUYERS_MAX_DAYS,
  HACC_FLOW_AGES,
  HACC_FLOW_CHAINS,
  HACC_FLOW_LIMIT_MAX,
  HACC_FLOW_PEGGED_REASONS,
  HACC_FLOW_PERIODS,
  HACC_FLOW_RECALL_MAX_DAYS,
  HACC_FLOW_TOKEN_MAX_DAYS,
  HACC_GROUPS_LIMIT_MAX,
  HACC_GROUP_SORTS,
  HACC_HOOD_HOURS_MAX,
  HACC_HOOD_VENUES,
  HACC_HOOD_VENUE_HOURS_MAX,
  HACC_HOUR_DATASETS,
  HACC_INTEL_LIMIT_MAX,
  HACC_INTEL_SHORT_LIMIT_MAX,
  HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX,
  HACC_LAUNCH_MARK_OFFSETS,
  HACC_LEADERBOARD_SORTS,
  HACC_LEADERBOARD_WINDOWS,
  HACC_LEDGER_EXPORT_LIMIT_MAX,
  HACC_LEDGER_EXPORT_MAX_X_MAX,
  HACC_LEDGER_EXPORT_WALLETS_MAX,
  HACC_META_CLUSTER_SIZE_MAX,
  HACC_META_CLUSTER_SIZE_MIN,
  HACC_META_CLUSTER_WINDOWS,
  HACC_ME_SIGNALS_LIMIT_MAX,
  HACC_NAME_MAX,
  HACC_PAYER_BURST_STATES,
  HACC_PAY_HEADER,
  HACC_PAY_X402,
  HACC_PIT_ADDRESS_MAX,
  HACC_PIT_ADDRESS_MIN,
  HACC_REGIME_HISTORY_LIMIT_MAX,
  HACC_RISK_PATTERNS,
  HACC_RISK_ROLES,
  HACC_RISK_SEVERITIES,
  HACC_RUNNER_CHAINS,
  HACC_RUNNER_HOURS_MAX,
  HACC_RUNNER_HOURS_WEEKS_DEFAULT,
  HACC_RUNNER_HOURS_WEEKS_MAX,
  HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX,
  HACC_RUNNER_LIST_NAME_MAX,
  HACC_RUNNER_MAX_DAYS,
  HACC_RUNNER_RECALL_SETS,
  HACC_RUNNER_TOP_LIMIT_MAX,
  HACC_SCALE_OUT_MAX_STEPS,
  HACC_SCORECARD_AFTER_2X_FROM,
  HACC_SCORECARD_ENGINE4_MEASURES,
  HACC_SCORECARD_ENTRIES,
  HACC_SCORECARD_HIT_MEASURES,
  HACC_SCORECARD_HORIZONS,
  HACC_SCORECARD_LIMIT_MAX,
  HACC_SCORECARD_MEASURES,
  HACC_SCORECARD_RUNNER_MULTIPLES,
  HACC_SCORECARD_STATUSES,
  HACC_SCORECARD_TRAIL_FROM,
  HACC_SCORECARD_VETOES,
  HACC_SIGNALS_LIMIT_MAX,
  HACC_SIGNALS_LIST_PARAMS,
  HACC_SIGNALS_STREAM_CONTROLS,
  HACC_SIGNALS_STREAM_FILTERS,
  HACC_SIGNALS_STREAM_HOOKS,
  HACC_SIGNALS_STREAM_OPTIONS,
  HACC_SIGNAL_AGES,
  HACC_SIGNAL_BORN_SOURCES,
  HACC_SIGNAL_COLLAPSES,
  HACC_SIGNAL_CONTEXT_VALUES,
  HACC_SIGNAL_EVENT_KINDS,
  HACC_SIGNAL_FLAGS,
  HACC_SIGNAL_ORDERS,
  HACC_SIGNAL_PATTERNS,
  HACC_SIGNAL_QUALITIES,
  HACC_SLICE_COVERAGE_MAX_DAYS,
  HACC_SLICE_WALLET_CAP,
  HACC_SMART_MONEY_PATTERNS,
  HACC_STREAM_EXCLUDE_FLAGS,
  HACC_STREAM_MAX_RECONNECTS,
  HACC_TRADE_SIGNAL_SIDES,
  HACC_TRADE_SIGNAL_STATUSES,
  HYPERLIQUID_ALLOWED_ACTION_TYPES,
  HYPERLIQUID_EXCHANGE_URLS,
  HYPERLIQUID_RISK_DEFAULTS,
  HYPERLIQUID_STANDARD_ACCOUNT_MODES,
  HaccApiError,
  HaccValidationError,
  HolderExitError,
  HyperliquidReadError,
  InMemorySecretStore,
  JsonRpcError,
  KEYCHAIN_READ_TIMEOUT_MS,
  KeychainSecretStore,
  LAB_CALL_TIMEOUT_MS,
  LAB_DEFAULT_URL,
  LAB_MEMBER_FEE_TIMEOUT_MS,
  LAB_PATH,
  LAB_REPLAY_INTERVAL_MS,
  LAB_REPLAY_TIMEOUT_MS,
  LP_DEFAULT_PERCENT,
  LP_DEFAULT_SLIPPAGE_BPS,
  MAX_DEVICE_CLIENT_NAME_LENGTH,
  MEASURE,
  MONITORED_CHAINS,
  OWNER_CONFIRM_ERROR_CODES,
  PERPS_CANDLE_INTERVALS,
  PERPS_FEE_WARNING_MULTIPLIER,
  PERPS_FLATTEN_MAX_STEPS,
  PERPS_FLATTEN_MAX_WEIGHT,
  PERPS_FLATTEN_SCOPES,
  PERPS_FUNDING_HISTORY_MAX_MS,
  PERPS_FUNDING_HISTORY_MAX_ROWS,
  PERPS_HISTORY_DEFAULT_LIMIT,
  PERPS_HISTORY_MAX_LIMIT,
  PERPS_MAIN_MAKER_FEE_PCT,
  PERPS_MAIN_TAKER_FEE_PCT,
  PLAN_CAPABILITY_LABELS,
  PLAN_CAPABILITY_NOTE,
  PaymentRequiredError,
  PerpsBuildRefused,
  PerpsHistoryError,
  PerpsMarketError,
  PerpsMarketReader,
  PerpsMaybeLanded,
  PerpsWorkflowError,
  ProfileFleetOnlyError,
  QUANT_AGENT_PATH,
  QUANT_CALL_TIMEOUT_MS,
  QUANT_DEFAULT_MAX_TEXT_CHARS,
  QUANT_POLL_TIMEOUT_MS,
  RECORDS_LIMIT_MAX,
  RECORD_SOURCES,
  REQUEST_ID_HEADER,
  SIGNAL_RECORDS_DEFAULT_URL,
  SIGNAL_RECORDS_TIMEOUT_MS,
  SOURCE_ID_MAX,
  SelfLaunchOutcomeError,
  TokenPageError,
  TradeLandedFeeLegError,
  TradeLandedUnconfirmedError,
  TradeLegOutcomeError,
  WATCHLIST_CALL_TIMEOUT_MS,
  WATCHLIST_DEFAULT_MAX,
  WatchlistApiError,
  aggregateWalletMonitoring,
  apiKeyFileIo,
  apiKeyFileSnapshot,
  assertApiKeySources,
  assertAuthTransportSecurity,
  authenticateDevice,
  buildDefaultDeviceClientName,
  buildFirehoseQuery,
  cancelLimitOrderRequest,
  closeEmptyJobRequest,
  closeEmptyPreviewRequest,
  closeEmptyRequest,
  computeJitteredBackoffMs,
  copycatsRequest,
  createCandleDataClient,
  createCandleDataFirehoseClient,
  createHaccClient,
  createLabClient,
  createQuantKeyClient,
  createSignalRecordsClient,
  createWalletMonitorClient,
  createWatchlistClient,
  effectivePerpsRisk,
  encryptWalletKeyForImport,
  extractTokenInspectionFacts,
  feedSwapChannelFor,
  fetchMemberFeeBps,
  fillLimitOrderRequest,
  filterJoinWallets,
  findTokenRequest,
  forensicsRequest,
  formatPlanBps,
  generateSignerKeypair,
  haccScaleOutProblem,
  haccScorecardTestedFromRound,
  haccScorecardUntestedLabel,
  haccScorecardUntestedMeasures,
  haccSignalFlagNotClear,
  hasApiKeyFile,
  holderExitErrorFromResponse,
  hyperliquidAccountMode,
  hyperliquidActionHash,
  hyperliquidExchangeOutcome,
  hyperliquidLandedWithRefusedLegs,
  hyperliquidOrderMarket,
  hyperliquidRiskReport,
  hyperliquidWalletSnapshot,
  isFirehoseEventType,
  isFirehoseLifecycleEvent,
  isFirehoseScope,
  isFirehoseVenueSlug,
  isHaccAlphaExportFormat,
  isHaccCatalogPattern,
  isHaccChain,
  isHaccGroupSort,
  isHaccHoodVenue,
  isHaccLabQuota,
  isHaccLaunchMarkOffset,
  isHaccLeaderboardSort,
  isHaccLeaderboardWindow,
  isHaccMetaClusterWindow,
  isHaccPayerBurstState,
  isHaccRiskPattern,
  isHaccRiskRole,
  isHaccRiskSeverity,
  isHaccRunnerRecallSet,
  isHaccScorecardEntry,
  isHaccScorecardHorizon,
  isHaccScorecardMeasure,
  isHaccScorecardStatus,
  isHaccScorecardVeto,
  isHaccSignalAge,
  isHaccSignalCollapse,
  isHaccSignalEventKind,
  isHaccSignalOrder,
  isHaccSignalPattern,
  isHaccSignalQuality,
  isHaccStreamExcludeFlag,
  isHaccTradeSignalSide,
  isHaccTradeSignalStatus,
  isMonitoredChain,
  isRecordSource,
  isScorecardDate,
  isSolanaRpcErrorData,
  isValidSolanaMint,
  listLimitOrdersRequest,
  localRefusal,
  lpAddRequest,
  lpClaimRequest,
  lpOperationRequest,
  lpPoolsRequest,
  lpPositionsRequest,
  lpRemoveRequest,
  mergeFeedSwapRing,
  monitoredWalletKey,
  newClientTurnId,
  newCloseEmptyId,
  newLpTradeId,
  newOrderId,
  newTransferId,
  normalizeAccountAddress,
  normalizeMonitoredAddress,
  operationIds,
  parseDataPriceStreamFrame,
  parseDataSwapStreamFrame,
  parseFeedSwapsFrame,
  parseFirehoseServerFrame,
  parseFirehoseSseStream,
  parseNdjsonStream,
  parsePerpDexs,
  parsePerpsCoin,
  parsePerpsDex,
  parsePerpsFundingHistory,
  parsePreflightBatchInline,
  parsePreflightBatchItem,
  parsePreflightBatchText,
  parseSendAssetAmount,
  parseSignalStreamPayload,
  parseSseStream,
  parseWatchlistRows,
  parseWithdrawAmount,
  perpsAssetId,
  perpsCandleWindow,
  perpsCollateralName,
  perpsDepositProblem,
  perpsDexTerms,
  perpsFeeMultiplier,
  perpsFundingWindow,
  perpsMarginMode,
  perpsMarketGate,
  perpsPortfolioSection,
  perpsRiskExitCode,
  perpsRiskStep,
  perpsSetupStatusProblem,
  placeLimitOrderRequest,
  planLabel,
  planPromotionLine,
  planTableMarkdown,
  planTableRows,
  pollDeviceAuth,
  priceHistoryRequest,
  quantCodePoints,
  quantRefusalCode,
  readApiKeyFile,
  readHyperliquidMarkets,
  readHyperliquidPerpDexs,
  readPerpsHistoryPage,
  readPerpsRisk,
  readRawKeychainSecret,
  requestIdOf,
  resolveCandleDataUrl,
  resolveCliCredential,
  resolveHaccApiUrl,
  resolvePreflightFreshOption,
  startDeviceAuth,
  streamFeedSwaps,
  summarizeEvaluationAccess,
  transferAmountMicros,
  transferRequest,
  transferStatusRequest,
  verifyOwnTransferBuild,
  verifyPerpsBuild,
  verifyPerpsBuildAgainstVenue,
  verifyWebhookSignature,
  verifyWithdrawMapping,
  verifyWithdrawSendAsset,
  watchPerpsRisk,
  withMeasure,
  withdrawalAddressesRequest
};
