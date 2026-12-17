import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApiKeyFileError } from "./api-key-file"
import {
  authenticateDevice,
  buildDefaultDeviceClientName,
  CandleAuthError,
  CLI_KEYCHAIN_SERVICE,
  ProfileFleetOnlyError,
  pollDeviceAuth,
  readRawKeychainSecret,
  resolveCliCredential,
  startDeviceAuth,
} from "./auth"
import { CandleClient, SDK_VERSION } from "./client"

const dirs: string[] = []
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

/** Mirrors `apps/api/src/lib/device-user-code.ts:findBrandWord` verbatim. */
function findBrandWordMirror(clientName: string): string | null {
  const CLI_DEFAULT_PREFIX = /^candle-cli\/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?:@|$)/
  const BRAND_WORDS = ["candle", "security", "support", "official"]
  const map: Record<string, string> = {
    "0": "o",
    "1": "l",
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "@": "a",
    $: "s",
    "!": "i",
  }
  const remainder = clientName.replace(CLI_DEFAULT_PREFIX, "")
  const folded = Array.from(remainder.normalize("NFKC").toLowerCase(), (ch) => map[ch] ?? ch)
    .join("")
    .replace(/[^a-z]/g, "")
  return BRAND_WORDS.find((word) => folded.includes(word)) ?? null
}

/** Encrypts a credential using the exact CLI `EncryptedFileSecretStore` wire format. */
async function writeCliEncryptedCredentials(
  configDir: string,
  passphrase: string,
  entries: Record<string, string>,
  iterations = 10_000,
): Promise<string> {
  const payload: Record<string, { salt: string; iv: string; ciphertext: string; iterations: number }> = {}
  for (const [ref, value] of Object.entries(entries)) {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
      "deriveKey",
    ])
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    )
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value))
    payload[ref] = {
      salt: Buffer.from(salt).toString("base64"),
      iv: Buffer.from(iv).toString("base64"),
      ciphertext: Buffer.from(new Uint8Array(ciphertext)).toString("base64"),
      iterations,
    }
  }
  const path = join(configDir, "credentials.enc")
  await writeFile(path, JSON.stringify(payload, null, 2), { mode: 0o600 })
  return path
}

describe("brand-word-free default device client names", () => {
  test("agent-sdk and agent-mcp default names never trip findBrandWord", () => {
    for (const prefix of ["agent-sdk", "agent-mcp"]) {
      for (const host of ["workstation", "dev-box.local", "candle-mbp", "c4ndle-host", "security-1", "a".repeat(80)]) {
        const name = buildDefaultDeviceClientName(prefix, SDK_VERSION, host)
        expect(name.length).toBeGreaterThan(0)
        expect(name.length).toBeLessThanOrEqual(64)
        expect(findBrandWordMirror(name)).toBeNull()
      }
    }
    expect(buildDefaultDeviceClientName("agent-sdk", SDK_VERSION, "devbox")).toBe(`agent-sdk/${SDK_VERSION}@devbox`)
    expect(buildDefaultDeviceClientName("agent-sdk", SDK_VERSION, "candle-dev")).toBe(`agent-sdk/${SDK_VERSION}`)
  })
})

describe("readRawKeychainSecret", () => {
  test("rejects unsafe service or account values before invoking any binary", async () => {
    let called = false
    const exec = async () => {
      called = true
      return { status: 0, stdout: "secret", stderr: "" }
    }
    for (const bad of ["", 'foo"bar', "foo\\bar", "foo\nbar", "foo\rbar"]) {
      await expect(readRawKeychainSecret(CLI_KEYCHAIN_SERVICE, bad, { platform: "darwin", exec })).rejects.toThrow(
        /unsafe keychain account/i,
      )
      await expect(readRawKeychainSecret(bad, "api_key", { platform: "darwin", exec })).rejects.toThrow(
        /unsafe keychain service/i,
      )
    }
    expect(called).toBe(false)
  })

  test("macOS invokes security find-generic-password with -s/-a/-w and trims trailing newline", async () => {
    let captured: { binary: string; args: string[] } | undefined
    const secret = await readRawKeychainSecret(CLI_KEYCHAIN_SERVICE, "profile:prod:api_key", {
      platform: "darwin",
      exec: async (binary, args) => {
        captured = { binary, args }
        return { status: 0, stdout: "cndl_live_mac_secret\n", stderr: "" }
      },
    })
    expect(secret).toBe("cndl_live_mac_secret")
    expect(captured).toEqual({
      binary: "security",
      args: ["find-generic-password", "-s", CLI_KEYCHAIN_SERVICE, "-a", "profile:prod:api_key", "-w"],
    })
  })

  test("Linux fails fast without spawning secret-tool when no session bus exists", async () => {
    const dir = await makeTempDir("sdk-no-bus-")
    const sentinel = join(dir, "invoked")
    const stub = join(dir, "secret-tool")
    await writeFile(stub, `#!/bin/sh\necho hit > "${sentinel}"\nexit 0\n`, { mode: 0o755 })
    await chmod(stub, 0o755)
    const secret = await readRawKeychainSecret(CLI_KEYCHAIN_SERVICE, "profile:prod:api_key", {
      platform: "linux",
      env: { PATH: `${dir}:${process.env.PATH ?? ""}` },
      hasLinuxSessionBus: async () => false,
    })
    expect(secret).toBeNull()
    expect(await Bun.file(sentinel).exists()).toBe(false)
  })

  test("bounded timeout kills a hung keychain process and returns null", async () => {
    const dir = await makeTempDir("sdk-hung-keychain-")
    const toolName = process.platform === "darwin" ? "security" : "secret-tool"
    const stub = join(dir, toolName)
    await writeFile(stub, "#!/bin/sh\nsleep 30\n", { mode: 0o755 })
    await chmod(stub, 0o755)

    const start = Date.now()
    const secret = await readRawKeychainSecret(CLI_KEYCHAIN_SERVICE, "profile:prod:api_key", {
      platform: process.platform === "darwin" ? "darwin" : "linux",
      timeoutMs: 150,
      env: { PATH: `${dir}:${process.env.PATH ?? ""}`, DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake" },
      hasLinuxSessionBus: async () => true,
    })
    expect(secret).toBeNull()
    expect(Date.now() - start).toBeLessThan(2000)
  })
})

describe("resolveCliCredential", () => {
  test("follows exact CLI profile precedence and hydrates profile apiUrl", async () => {
    const dir = await makeTempDir("sdk-cli-prec-")
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        activeProfile: "production",
        profiles: {
          production: { apiUrl: "https://api.alpha.candle.tv" },
          staging: { apiUrl: "https://staging.api.candle.tv" },
        },
      }),
    )

    const store: Record<string, string> = {
      "profile:production:api_key": "cndl_live_prod_key",
      "profile:staging:api_key": "cndl_test_stage_key",
    }
    const readKeychain = async (_svc: string, acct: string) => store[acct] ?? null

    // activeProfile default
    const active = await resolveCliCredential({ env: { CANDLE_CONFIG_DIR: dir }, readKeychain })
    expect(active).toEqual({
      apiKey: "cndl_live_prod_key",
      apiUrl: "https://api.alpha.candle.tv",
      profile: "production",
      source: "keychain",
    })

    // CANDLE_PROFILE beats activeProfile
    const fromEnvProfile = await resolveCliCredential({
      env: { CANDLE_CONFIG_DIR: dir, CANDLE_PROFILE: "staging" },
      readKeychain,
    })
    expect(fromEnvProfile).toEqual({
      apiKey: "cndl_test_stage_key",
      apiUrl: "https://staging.api.candle.tv",
      profile: "staging",
      source: "keychain",
    })

    // explicit profile beats CANDLE_PROFILE
    const fromExplicit = await resolveCliCredential({
      profile: "production",
      env: { CANDLE_CONFIG_DIR: dir, CANDLE_PROFILE: "staging" },
      readKeychain,
    })
    expect(fromExplicit?.profile).toBe("production")
    expect(fromExplicit?.apiKey).toBe("cndl_live_prod_key")
  })

  test("refuses fleet-only profiles (apiKeyItem !== undefined) with ProfileFleetOnlyError", async () => {
    const dir = await makeTempDir("sdk-cli-fleet-")
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        activeProfile: "bot-fleet",
        profiles: {
          "bot-fleet": {
            apiUrl: "https://api.alpha.candle.tv",
            apiKeyItem: "candle-fleet-prod-bot-apikey",
          },
        },
      }),
    )
    let keychainCalled = false
    await expect(
      resolveCliCredential({
        env: { CANDLE_CONFIG_DIR: dir },
        readKeychain: async () => {
          keychainCalled = true
          return "cndl_live_should_never_be_read"
        },
      }),
    ).rejects.toThrow(ProfileFleetOnlyError)
    expect(keychainCalled).toBe(false)
  })

  test("falls back to CLI credentials.enc when CANDLE_KEYRING_PASSPHRASE is set", async () => {
    const dir = await makeTempDir("sdk-cli-enc-")
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        activeProfile: "production",
        profiles: { production: { apiUrl: "https://api.alpha.candle.tv" } },
      }),
    )
    await writeCliEncryptedCredentials(dir, "correct-passphrase", {
      "profile:production:api_key": "cndl_live_from_enc_file",
    })

    const resolved = await resolveCliCredential({
      env: { CANDLE_CONFIG_DIR: dir, CANDLE_KEYRING_PASSPHRASE: "correct-passphrase" },
      readKeychain: async () => null,
    })
    expect(resolved).toEqual({
      apiKey: "cndl_live_from_enc_file",
      apiUrl: "https://api.alpha.candle.tv",
      profile: "production",
      source: "encrypted-file",
    })

    // Without passphrase, does not prompt and returns null
    const withoutPass = await resolveCliCredential({
      env: { CANDLE_CONFIG_DIR: dir },
      readKeychain: async () => null,
    })
    expect(withoutPass).toBeNull()
  })

  test("validates hydrated apiUrl against transport security", async () => {
    const dir = await makeTempDir("sdk-cli-insecure-")
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        activeProfile: "bad",
        profiles: { bad: { apiUrl: "http://api.example.com" } },
      }),
    )
    await expect(
      resolveCliCredential({
        env: { CANDLE_CONFIG_DIR: dir },
        readKeychain: async () => "cndl_live_secret",
      }),
    ).rejects.toThrow(/refusing to send credentials in the clear/i)

    // Private host requires allowInsecureHttp: true
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        activeProfile: "local",
        profiles: { local: { apiUrl: "http://host.docker.internal:3001" } },
      }),
    )
    await expect(
      resolveCliCredential({
        env: { CANDLE_CONFIG_DIR: dir },
        readKeychain: async () => "cndl_live_secret",
      }),
    ).rejects.toThrow(/refusing to send credentials in the clear/i)

    const allowed = await resolveCliCredential({
      env: { CANDLE_CONFIG_DIR: dir },
      allowInsecureHttp: true,
      readKeychain: async () => "cndl_live_secret",
    })
    expect(allowed?.apiUrl).toBe("http://host.docker.internal:3001")
  })
})

describe("device auth helpers", () => {
  test("startDeviceAuth sends singleConsent: true and brand-word-free clientName", async () => {
    let sentBody: Record<string, unknown> | undefined
    const doFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          deviceCode: "dc_123",
          userCode: "ABCD-EFGH",
          verificationUri: "https://candle.tv/dev/agent/device",
          verificationUriComplete: "https://candle.tv/dev/agent/device?code=ABCD-EFGH",
          expiresIn: 600,
          interval: 5,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch

    const started = await startDeviceAuth({
      apiUrl: "https://api.alpha.candle.tv",
      tradePerps: true,
      hostname: "dev-box",
      fetch: doFetch,
      now: () => 1_000,
    })

    expect(sentBody).toEqual({
      clientName: `agent-sdk/${SDK_VERSION}@dev-box`,
      singleConsent: true,
      tradePerps: true,
    })
    expect(findBrandWordMirror(String(sentBody?.clientName))).toBeNull()
    expect(started.userCode).toBe("ABCD-EFGH")
    expect(started.expiresAt).toBe(601_000)
  })

  test("pollDeviceAuth respects slow_down backoff and returns approved key", async () => {
    let nowMs = 10_000
    const sleeps: number[] = []
    let call = 0
    const doFetch = (async () => {
      call++
      if (call === 1) return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 })
      if (call === 2) return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 })
      return new Response(
        JSON.stringify({
          deviceToken: "cndl_dvc_tok",
          tokenPrefix: "dvcpref1",
          apiKey: {
            key: "cndl_live_approved_key",
            keyPrefix: "approved",
            scopes: ["swap:write", "account:read"],
            embeddedWallet: "allowed",
          },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const result = await pollDeviceAuth({
      apiUrl: "https://api.alpha.candle.tv",
      deviceCode: "dc_123",
      interval: 5,
      timeoutMs: 30_000,
      expiresAt: 610_000,
      fetch: doFetch,
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        nowMs += ms
      },
    })

    expect(sleeps).toEqual([5_000, 10_000])
    expect(result).toEqual({
      status: "approved",
      deviceToken: "cndl_dvc_tok",
      tokenPrefix: "dvcpref1",
      apiKey: {
        key: "cndl_live_approved_key",
        keyPrefix: "approved",
        scopes: ["swap:write", "account:read"],
        embeddedWallet: "allowed",
      },
    })
  })

  test("authenticateDevice runs end-to-end single-consent flow and notifies onCode", async () => {
    let nowMs = 0
    let seenCode = ""
    let pollCalls = 0
    const doFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/device/code")) {
        return new Response(
          JSON.stringify({
            deviceCode: "dc_e2e",
            userCode: "WXYZ-2345",
            verificationUri: "https://candle.tv/dev/agent/device",
            verificationUriComplete: "https://candle.tv/dev/agent/device?code=WXYZ-2345",
            expiresIn: 600,
            interval: 5,
          }),
          { status: 200 },
        )
      }
      pollCalls++
      return new Response(
        JSON.stringify({
          deviceToken: "cndl_dvc_e2e",
          tokenPrefix: "dvce2e01",
          apiKey: {
            key: "cndl_live_e2e_key",
            keyPrefix: "e2ekey01",
            scopes: ["swap:write"],
            embeddedWallet: "allowed",
          },
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const approved = await authenticateDevice({
      fetch: doFetch,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms
      },
      onCode: (code) => {
        seenCode = code.userCode
      },
    })
    expect(seenCode).toBe("WXYZ-2345")
    expect(pollCalls).toBe(1)
    expect(approved.apiKey?.key).toBe("cndl_live_e2e_key")
  })
})

describe("CandleClient.fromAuth", () => {
  async function observedKey(client: CandleClient, seen: string[]): Promise<void> {
    await client.listWallets().catch(() => {})
    expect(seen.length).toBeGreaterThan(0)
  }

  test("enforces exact precedence: explicit > file > CANDLE_AGENT_API_KEY > CANDLE_API_KEY > CLI profile", async () => {
    const dir = await makeTempDir("sdk-from-auth-")
    const keyFile = join(dir, "api-key")
    await writeFile(keyFile, "cndl_live_file_key\n", { mode: 0o600 })
    await chmod(keyFile, 0o600)
    await mkdir(join(dir, "cfg"), { recursive: true })
    await writeFile(
      join(dir, "cfg", "config.json"),
      JSON.stringify({ activeProfile: "prod", profiles: { prod: { apiUrl: "https://api.alpha.candle.tv" } } }),
    )

    const captureKey = () => {
      const seen: string[] = []
      const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        seen.push(headers.get("x-api-key") ?? "")
        return new Response(JSON.stringify({ success: true, account: "acc" }), { status: 200 })
      }) as typeof fetch
      return { seen, fetch: fetchFn }
    }

    // 1. Explicit apiKey wins even when env vars exist
    {
      const { seen, fetch: f } = captureKey()
      const client = await CandleClient.fromAuth({
        apiKey: "cndl_live_explicit",
        env: { CANDLE_AGENT_API_KEY: "cndl_live_agent_env", CANDLE_API_KEY: "cndl_live_cli_env" },
        fetch: f,
      })
      await observedKey(client, seen)
      expect(seen[0]).toBe("cndl_live_explicit")
    }

    // 2. CANDLE_API_KEY_FILE wins and conflicts with raw env keys
    {
      const { seen, fetch: f } = captureKey()
      const client = await CandleClient.fromAuth({
        env: { CANDLE_API_KEY_FILE: keyFile },
        fetch: f,
      })
      await observedKey(client, seen)
      expect(seen[0]).toBe("cndl_live_file_key")

      await expect(
        CandleClient.fromAuth({
          env: { CANDLE_API_KEY_FILE: keyFile, CANDLE_API_KEY: "cndl_live_conflict" },
          fetch: f,
        }),
      ).rejects.toThrow(ApiKeyFileError)
    }

    // 3. CANDLE_AGENT_API_KEY beats CANDLE_API_KEY
    {
      const { seen, fetch: f } = captureKey()
      const client = await CandleClient.fromAuth({
        env: { CANDLE_AGENT_API_KEY: "cndl_live_agent_env", CANDLE_API_KEY: "cndl_live_cli_env" },
        fetch: f,
      })
      await observedKey(client, seen)
      expect(seen[0]).toBe("cndl_live_agent_env")
    }

    // 4. CLI profile resolves when no env key is set, skipped when CANDLE_NO_KEYCHAIN=1 or useCliProfile=false
    {
      const { seen, fetch: f } = captureKey()
      const client = await CandleClient.fromAuth({
        env: { CANDLE_CONFIG_DIR: join(dir, "cfg") },
        readKeychain: async () => "cndl_live_cli_profile_key",
        fetch: f,
      })
      await observedKey(client, seen)
      expect(seen[0]).toBe("cndl_live_cli_profile_key")

      await expect(
        CandleClient.fromAuth({
          env: { CANDLE_CONFIG_DIR: join(dir, "cfg"), CANDLE_NO_KEYCHAIN: "1" },
          readKeychain: async () => "cndl_live_cli_profile_key",
          fetch: f,
        }),
      ).rejects.toMatchObject({ code: "NO_CREDENTIALS" })

      await expect(
        CandleClient.fromAuth({
          useCliProfile: false,
          env: { CANDLE_CONFIG_DIR: join(dir, "cfg") },
          readKeychain: async () => "cndl_live_cli_profile_key",
          fetch: f,
        }),
      ).rejects.toMatchObject({ code: "NO_CREDENTIALS" })
    }
  })

  test("fails loud by default when no credentials exist, and allows keyless only when allowKeyless: true", async () => {
    const dir = await makeTempDir("sdk-keyless-")
    await expect(
      CandleClient.fromAuth({
        env: { CANDLE_CONFIG_DIR: dir },
        readKeychain: async () => null,
      }),
    ).rejects.toThrow(CandleAuthError)

    const keyless = await CandleClient.fromAuth({
      env: { CANDLE_CONFIG_DIR: dir },
      readKeychain: async () => null,
      allowKeyless: true,
    })
    expect(keyless).toBeInstanceOf(CandleClient)
  })

  test("interactive: true runs single-consent device auth and returns authenticated CandleClient", async () => {
    const dir = await makeTempDir("sdk-interactive-")
    let nowMs = 0
    const seenAuthHeaders: string[] = []
    const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/device/code")) {
        return new Response(
          JSON.stringify({
            deviceCode: "dc_int",
            userCode: "INTC-1234",
            verificationUri: "https://candle.tv/dev/agent/device",
            verificationUriComplete: "https://candle.tv/dev/agent/device?code=INTC-1234",
            expiresIn: 600,
            interval: 5,
          }),
          { status: 200 },
        )
      }
      if (url.endsWith("/device/token")) {
        return new Response(
          JSON.stringify({
            deviceToken: "cndl_dvc_int",
            tokenPrefix: "dvcint01",
            apiKey: {
              key: "cndl_live_interactive_key",
              keyPrefix: "intkey01",
              scopes: ["swap:write", "account:read"],
              embeddedWallet: "allowed",
            },
          }),
          { status: 200 },
        )
      }
      const headers = new Headers(init?.headers)
      seenAuthHeaders.push(headers.get("x-api-key") ?? "")
      return new Response(JSON.stringify({ success: true, page: [], isDone: true, continueCursor: null }), {
        status: 200,
      })
    }) as typeof fetch

    const client = await CandleClient.fromAuth({
      env: { CANDLE_CONFIG_DIR: dir },
      readKeychain: async () => null,
      interactive: true,
      fetch: doFetch,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms
      },
      onDeviceCode: () => {},
    })
    await client.listWallets()
    expect(seenAuthHeaders).toEqual(["cndl_live_interactive_key"])
  })
})
