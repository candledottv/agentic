/**
 * `candle update`'s tests. Every one of them runs through `run` rather than calling `update`
 * directly, so dispatch and the guard exemption are covered too.
 *
 * The Sigstore verifier is injected (`deps.verify`) rather than fed a real bundle: what these
 * tests pin is what update DOES with a verdict -- write beside the real binary, rename over it
 * only on a pass, remove the temp file on every other path -- and the verifier's own behavior has
 * its own suite (release-verify.test.ts, plus the compiled-binary test).
 */

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { Deps } from "../deps"
import { run } from "../index"
import { formatBytes } from "../progress"
import { BRIDGE_VERSION, compareVersions, RELEASE_ISSUER, releaseIdentityUri } from "../release"
import { createCapture, createRoutedFetch, createTestDeps, jsonResponse, type RouteHandler } from "../test-support"
import { CLI_VERSION } from "../version"
import { SIGNATURE_VERIFIED, update } from "./update"

/** A newer release this binary can reach from the home it reads. Below the bridge that is the bridge
 * itself (everything later is released from the other home, which those binaries never read); from
 * the bridge on it is a later version, released from cli (the bridge tests below). */
const NEWER =
  compareVersions(CLI_VERSION, BRIDGE_VERSION) < 0
    ? BRIDGE_VERSION
    : `${CLI_VERSION.split(".")[0]}.${Number(CLI_VERSION.split(".")[1]) + 1}.0`
/** Whether this binary is B itself: the one version whose own release sits in the OTHER home from
 * the one it reads for updates, so no manifest in its update home can name it. */
const IS_BRIDGE = CLI_VERSION === BRIDGE_VERSION
const BINARY = new TextEncoder().encode("#!/bin/sh\necho new\n")
const HELPER_BYTES = new TextEncoder().encode("#!/bin/sh\necho candle-fido2 new\n")
const HELPER_ASSET = "candle-fido2-linux-x64"

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/**
 * The URLs an update reads, keyed by PATH the way `createRoutedFetch` routes them. The `routes`
 * object comes back alongside the fake fetch because the fetch reads it on every call, so a test
 * can rewrite one route after the fact (the checksum case swaps SHA256SUMS). With `helper`, the
 * manifest also declares this platform's security key helper (BE-275 D5), the shape every release
 * from 0.11.0 on has; without it, the manifest is a pre-helper release's (D6).
 */
function fixture(version = NEWER, opts: { helper?: boolean } = {}) {
  const sum = sha256(BINARY)
  const helperSum = sha256(HELPER_BYTES)
  const manifest: {
    version: string
    tag: string
    assets: { "linux-x64": { name: string; sha256: string; size: number } }
    helpers?: Record<string, { name: string; sha256: string; size: number }>
  } = {
    version,
    tag: `cli-v${version}`,
    assets: { "linux-x64": { name: "candle-linux-x64", sha256: sum, size: BINARY.length } },
    ...(opts.helper
      ? { helpers: { "linux-x64": { name: HELPER_ASSET, sha256: helperSum, size: HELPER_BYTES.length } } }
      : {}),
  }
  const sums = `${sum}  candle-linux-x64\n${opts.helper ? `${helperSum}  ${HELPER_ASSET}\n` : ""}`
  const routes: Record<string, RouteHandler | RouteHandler[]> = {
    "/releases/latest/download/latest.json": () => jsonResponse(200, manifest),
    [`/releases/download/cli-v${version}/candle-linux-x64`]: () => new Response(BINARY),
    [`/releases/download/cli-v${version}/SHA256SUMS`]: () => new Response(sums),
    [`/releases/download/cli-v${version}/candle-linux-x64.sigstore.json`]: () => jsonResponse(200, { fixture: true }),
    ...(opts.helper
      ? {
          [`/releases/download/cli-v${version}/${HELPER_ASSET}`]: () => new Response(HELPER_BYTES),
          [`/releases/download/cli-v${version}/${HELPER_ASSET}.sigstore.json`]: () =>
            jsonResponse(200, { fixture: true, helper: true }),
        }
      : {}),
  }
  return { manifest, sum, helperSum, routes, ...createRoutedFetch(routes) }
}

/** A machine whose `candle` is a real binary in a writable bin dir, with every filesystem write
 * recorded instead of performed. */
function binaryDeps(fetch: typeof globalThis.fetch, extra: Partial<Deps> = {}) {
  const writes: { path: string; bytes: Uint8Array }[] = []
  const renames: { from: string; to: string }[] = []
  const unlinks: string[] = []
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({
    fetch,
    stdout,
    stderr,
    execPath: "/home/u/.local/bin/candle",
    platformKey: "linux-x64",
    env: { CANDLE_RELEASE_BASE_URL: "https://example.test" },
    writeBytes: async (path, bytes) => {
      writes.push({ path, bytes })
    },
    rename: async (from, to) => {
      renames.push({ from, to })
    },
    unlink: async (path) => {
      unlinks.push(path)
    },
    ...extra,
  })
  return { deps, stdout, stderr, writes, renames, unlinks }
}

const paths = (calls: { url: string }[]) => calls.map((call) => new URL(call.url).pathname)

describe("update", () => {
  test("--check reports current and latest without writing anything", async () => {
    const f = fixture()
    const { deps, stdout, writes } = binaryDeps(f.fetch)
    const code = await run(["update", "--check"], deps)
    expect(code).toBe(0)
    expect(stdout.text).toContain(`Available  ${NEWER}`)
    expect(stdout.text).toContain(CLI_VERSION)
    expect(writes).toHaveLength(0)
  })

  test("up to date says so and stops", async () => {
    const f = fixture(CLI_VERSION)
    const { deps, stdout, stderr, writes } = binaryDeps(f.fetch)
    if (IS_BRIDGE) {
      // B reads cli, and cli never releases B: a cli manifest naming B is the other home's version.
      expect(await run(["update"], deps)).toBe(1)
      expect(stderr.text).toContain(`${CLI_VERSION} is released from candledottv/agentic, not candledottv/cli`)
    } else {
      expect(await run(["update"], deps)).toBe(0)
      expect(stdout.text).toContain(`candle ${CLI_VERSION} is up to date`)
    }
    expect(writes).toHaveLength(0)
  })

  test("a newer release is downloaded next to the binary, verified, and renamed over it", async () => {
    const f = fixture()
    const seen: { bytes: Uint8Array; bundle: unknown; identityUri: string; issuer: string }[] = []
    const { deps, stdout, writes, renames } = binaryDeps(f.fetch, {
      verify: (bytes, bundle, identityUri, issuer) => {
        seen.push({ bytes, bundle, identityUri, issuer })
        return { ok: true }
      },
    })
    const code = await run(["update"], deps)
    expect(code).toBe(0)
    // What the verifier is asked is the whole point of the command: the exact bytes that were
    // written, against the identity of THAT version's release workflow.
    expect(seen).toHaveLength(1)
    expect(seen[0]?.identityUri).toBe(releaseIdentityUri(NEWER))
    expect(seen[0]?.issuer).toBe(RELEASE_ISSUER)
    expect(Array.from(seen[0]?.bytes ?? [])).toEqual(Array.from(BINARY))
    expect(writes).toHaveLength(1)
    expect(writes[0]?.path.startsWith("/home/u/.local/bin/.candle-update-")).toBe(true)
    expect(Array.from(writes[0]?.bytes ?? [])).toEqual(Array.from(BINARY))
    expect(renames).toEqual([{ from: writes[0]?.path ?? "", to: "/home/u/.local/bin/candle" }])
    expect(stdout.text).toContain(`Updated candle ${CLI_VERSION} -> ${NEWER}`)
  })

  test("the temp path is unguessable, so no planted file can be renamed over the binary", async () => {
    // A path derived from the version alone is one anybody who can write the bin dir can create
    // between the verify and the rename, and the rename moves whatever is at that path, not the
    // bytes that were checked. The real `writeBytes` refuses an existing path on top of this.
    const seen = new Set<string>()
    for (let i = 0; i < 2; i++) {
      const f = fixture()
      const { deps, writes } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
      expect(await run(["update"], deps)).toBe(0)
      const path = writes[0]?.path ?? ""
      expect(path.startsWith("/home/u/.local/bin/.candle-update-")).toBe(true)
      seen.add(path)
    }
    expect(seen.size).toBe(2)
  })

  test("a symlinked bin entry is resolved: the REAL file is what gets replaced", async () => {
    const f = fixture()
    const { deps, stdout, writes, renames } = binaryDeps(f.fetch, {
      verify: () => ({ ok: true }),
      realpath: async () => "/opt/candle/0.5.0/candle",
    })
    expect(await run(["update", "--json"], deps)).toBe(0)
    expect(writes[0]?.path.startsWith("/opt/candle/0.5.0/.candle-update-")).toBe(true)
    expect(renames).toEqual([{ from: writes[0]?.path ?? "", to: "/opt/candle/0.5.0/candle" }])
    expect(JSON.parse(stdout.text).path).toBe("/opt/candle/0.5.0/candle")
  })

  test("a checksum mismatch installs nothing and exits 1", async () => {
    const f = fixture()
    f.routes[`/releases/download/cli-v${NEWER}/SHA256SUMS`] = () =>
      new Response(`${"0".repeat(64)}  candle-linux-x64\n`)
    const { deps, stderr, renames, unlinks } = binaryDeps(f.fetch)
    expect(await run(["update"], deps)).toBe(1)
    expect(stderr.text).toContain("checksum")
    expect(renames).toHaveLength(0)
    expect(unlinks).toHaveLength(1)
  })

  test("a signature failure installs nothing, names the check, exits 1", async () => {
    const f = fixture()
    const { deps, stderr, renames, unlinks } = binaryDeps(f.fetch, {
      verify: () => ({ ok: false, reason: "no matching certificate identity" }),
    })
    expect(await run(["update"], deps)).toBe(1)
    expect(stderr.text).toContain("signature")
    expect(stderr.text).toContain("no matching certificate identity")
    expect(renames).toHaveLength(0)
    expect(unlinks).toHaveLength(1)
  })

  test("a rename that fails is a reported failure, not a throw, and leaves no temp file", async () => {
    const f = fixture()
    const { deps, stdout, stderr, unlinks } = binaryDeps(f.fetch, {
      verify: () => ({ ok: true }),
      rename: async () => {
        throw new Error("EXDEV")
      },
    })
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("UPDATE_NOT_WRITABLE")
    expect(envelope.suggestion).toContain("--bin-dir")
    expect(unlinks).toHaveLength(1)
    expect(stderr.text).toBe("")
  })

  test("a cleanup that fails does not replace the failure being reported", async () => {
    // The temp file is already being abandoned; an unlink that throws must not become the error
    // the operator sees instead of the checksum mismatch that caused it.
    const f = fixture()
    f.routes[`/releases/download/cli-v${NEWER}/SHA256SUMS`] = () =>
      new Response(`${"0".repeat(64)}  candle-linux-x64\n`)
    const { deps, stderr } = binaryDeps(f.fetch, {
      unlink: async () => {
        throw new Error("EPERM")
      },
    })
    expect(await run(["update"], deps)).toBe(1)
    expect(stderr.text).toContain("checksum")
    expect(stderr.text).not.toContain("EPERM")
  })

  test("a manifest whose version is not a version is refused before anything is downloaded", async () => {
    // The one input here an attacker supplies. `releaseIdentityUri` throws on it (release.ts
    // explains what `{"version": "x|"}` used to do), and update must answer that with a failure,
    // not an uncaught throw -- and not with "up to date" either, which is what a lenient
    // `compareVersions` makes of a version that parses as 0.0.0.
    const routes: Record<string, RouteHandler | RouteHandler[]> = {
      "/releases/latest/download/latest.json": () =>
        jsonResponse(200, {
          version: "x|",
          tag: "cli-vx|",
          assets: { "linux-x64": { name: "c", sha256: "", size: 0 } },
        }),
    }
    const { fetch, calls } = createRoutedFetch(routes)
    const { deps, stderr, writes, renames } = binaryDeps(fetch)
    expect(await run(["update"], deps)).toBe(1)
    expect(stderr.text).toContain("invalid release version: x|")
    expect(writes).toHaveLength(0)
    expect(renames).toHaveLength(0)
    expect(calls).toHaveLength(1)
  })

  test("a manifest that is readable but not a manifest is MANIFEST_INVALID, not UPDATE_UNREACHABLE", async () => {
    // The host answered. Reporting that as unreachable would send someone to check their network
    // for a release that is actually malformed.
    const { fetch } = createRoutedFetch({ "/releases/latest/download/latest.json": () => jsonResponse(200, {}) })
    const { deps, stdout } = binaryDeps(fetch)
    expect(await run(["update", "--json"], deps)).toBe(1)
    expect(JSON.parse(stdout.text).code).toBe("MANIFEST_INVALID")
  })

  test("under a Homebrew Cellar it defers to brew", async () => {
    const f = fixture()
    const { deps, stdout } = binaryDeps(f.fetch, {
      execPath: "/opt/homebrew/bin/candle",
      realpath: async () => "/opt/homebrew/Cellar/candle/0.5.0/bin/candle",
    })
    expect(await run(["update"], deps)).toBe(0)
    expect(stdout.text).toContain("brew upgrade candledottv/tap/candle\n")
    expect(f.calls).toHaveLength(0)
  })

  test("in /usr/bin it defers to the Linux system package manager without touching the network or disk", async () => {
    for (const [osRelease, expectedCmd, expectedPm] of [
      ["ID=ubuntu\nID_LIKE=debian\n", "sudo apt upgrade candle", "apt"],
      ["ID=fedora\n", "sudo dnf upgrade candle", "dnf"],
      ["ID=arch\n", "sudo pacman -Syu", "pacman"],
    ] as const) {
      const f = fixture()
      const { deps, stdout, writes, renames } = binaryDeps(f.fetch, {
        execPath: "/usr/bin/candle",
        realpath: async () => "/usr/bin/candle",
        readFile: async () => osRelease,
      })
      expect(await run(["update"], deps)).toBe(0)
      expect(stdout.text).toContain(expectedCmd)
      expect(f.calls).toHaveLength(0)
      expect(writes).toHaveLength(0)
      expect(renames).toHaveLength(0)

      const jsonRun = binaryDeps(f.fetch, {
        execPath: "/usr/bin/candle",
        realpath: async () => "/usr/bin/candle",
        readFile: async () => osRelease,
      })
      expect(await run(["update", "--json"], jsonRun.deps)).toBe(0)
      expect(JSON.parse(jsonRun.stdout.text)).toEqual({
        current: CLI_VERSION,
        latest: null,
        updated: false,
        path: "/usr/bin/candle",
        method: "package-manager",
        packageManager: expectedPm,
      })
      expect(f.calls).toHaveLength(0)
    }

    // Unknown distro still defers cleanly and omits packageManager in --json.
    const f = fixture()
    const unknown = binaryDeps(f.fetch, {
      execPath: "/usr/bin/candle",
      realpath: async () => "/usr/bin/candle",
      readFile: async () => {
        throw new Error("ENOENT")
      },
    })
    expect(await run(["update"], unknown.deps)).toBe(0)
    expect(unknown.stdout.text).toContain("sudo apt upgrade candle")
    expect(unknown.stdout.text).toContain("sudo dnf upgrade candle")
    expect(unknown.stdout.text).toContain("sudo pacman -Syu")
    expect(f.calls).toHaveLength(0)

    const unknownJson = binaryDeps(f.fetch, {
      execPath: "/usr/bin/candle",
      realpath: async () => "/usr/bin/candle",
      readFile: async () => {
        throw new Error("ENOENT")
      },
    })
    expect(await run(["update", "--json"], unknownJson.deps)).toBe(0)
    expect(JSON.parse(unknownJson.stdout.text)).toEqual({
      current: CLI_VERSION,
      latest: null,
      updated: false,
      path: "/usr/bin/candle",
      method: "package-manager",
    })
  })

  test("as a script it points at npm, without asking the release host anything", async () => {
    const f = fixture()
    const { deps, stdout } = binaryDeps(f.fetch, { execPath: "/usr/local/bin/node" })
    expect(await run(["update"], deps)).toBe(0)
    expect(stdout.text).toContain("npm i -g @candledottv/cli@latest")
    expect(f.calls).toHaveLength(0)
  })

  test("an unwritable bin dir is UPDATE_NOT_WRITABLE", async () => {
    const f = fixture()
    const { deps, stderr } = binaryDeps(f.fetch, {
      writeBytes: async () => {
        throw new Error("EACCES")
      },
    })
    expect(await run(["update"], deps)).toBe(1)
    expect(stderr.text).toContain("Cannot write /home/u/.local/bin")
    expect(stderr.text).toContain("--bin-dir")
  })

  test("a platform with no release binary at all is UPDATE_UNSUPPORTED_PLATFORM", async () => {
    const f = fixture()
    const { deps, stdout } = binaryDeps(f.fetch, { platformKey: null })
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("UPDATE_UNSUPPORTED_PLATFORM")
    expect(envelope.suggestion).toContain("npm i -g @candledottv/cli@latest")
  })

  test("a release with no asset for this platform is UPDATE_UNSUPPORTED_PLATFORM, naming both", async () => {
    const f = fixture()
    const { deps, stdout } = binaryDeps(f.fetch, { platformKey: "darwin-arm64" })
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("UPDATE_UNSUPPORTED_PLATFORM")
    expect(envelope.message).toContain(`cli-v${NEWER}`)
    expect(envelope.message).toContain("darwin-arm64")
  })

  test("a manifest naming a different asset for this platform is refused before any download", async () => {
    // The manifest is the one input on this path an attacker supplies, and its asset name decides
    // which file gets downloaded, checked and renamed over the running binary. Every asset in a
    // release is signed by the same workflow under the same identity, install.sh included, so a
    // manifest naming install.sh here would satisfy the checksum AND the signature and still
    // leave a shell script where the binary was. `update` derives the name from the platform and
    // lets the manifest do nothing but agree with it.
    const f = fixture()
    f.manifest.assets["linux-x64"] = { name: "install.sh", sha256: f.sum, size: BINARY.length }
    const { deps, stdout, writes, renames } = binaryDeps(f.fetch)
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("MANIFEST_INVALID")
    // Both names: the one it was offered and the one it will accept.
    expect(envelope.message).toContain("install.sh")
    expect(envelope.message).toContain("candle-linux-x64")
    expect(writes).toHaveLength(0)
    expect(renames).toHaveLength(0)
    // latest.json and nothing else: the refusal lands before the asset, SHA256SUMS or the bundle
    // is requested, so the file the manifest named is never fetched at all.
    expect(f.calls).toHaveLength(1)
  })

  test("--to pins a release, warning on a downgrade", async () => {
    const f = fixture("0.0.1")
    f.routes["/releases/download/cli-v0.0.1/latest.json"] = () => jsonResponse(200, f.manifest)
    // The unpinned URL answers something NEWER whose assets are registered nowhere, so a run that
    // read latest.json instead of the pinned tag's own manifest could not reach a rename.
    f.routes["/releases/latest/download/latest.json"] = () =>
      jsonResponse(200, { version: NEWER, tag: `cli-v${NEWER}`, assets: {} })
    const { deps, stderr, renames } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update", "--to", "cli-v0.0.1"], deps)).toBe(0)
    expect(stderr.text).toContain("downgrade")
    expect(renames).toHaveLength(1)
    expect(paths(f.calls)).toContain("/releases/download/cli-v0.0.1/latest.json")
    expect(paths(f.calls)).not.toContain("/releases/latest/download/latest.json")
  })

  test("a pinned manifest with no assets is MANIFEST_INVALID, naming the missing field", async () => {
    const f = fixture("0.0.1")
    f.routes["/releases/download/cli-v0.0.1/latest.json"] = () =>
      jsonResponse(200, { version: "0.0.1", tag: "cli-v0.0.1" })
    const { deps, stdout } = binaryDeps(f.fetch)
    expect(await run(["update", "--to", "cli-v0.0.1", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("MANIFEST_INVALID")
    expect(envelope.message).toContain("assets")
  })

  test("--json carries current, latest, updated and path, and failures are envelopes", async () => {
    const f = fixture()
    const { deps, stdout } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update", "--json"], deps)).toBe(0)
    // `helper` is null for a release that declares none for this platform (BE-275 D6): the key is
    // always present, so a reader can tell "no helper in this release" from an older payload.
    expect(JSON.parse(stdout.text)).toEqual({
      current: CLI_VERSION,
      latest: NEWER,
      updated: true,
      path: "/home/u/.local/bin/candle",
      helper: null,
    })
    const down = binaryDeps((async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof globalThis.fetch)
    expect(await run(["update", "--json"], down.deps)).toBe(1)
    expect(JSON.parse(down.stdout.text).code).toBe("UPDATE_UNREACHABLE")
    expect(down.stderr.text).toBe("")
  })
})

/**
 * T18 (BE-241, D9): the two copy changes on the progress output. The staged output itself is not
 * new -- it shipped in 0.8.4 (`8019923d`, PR #878), and Andrew's 0.8.3 binary was the one
 * performing the 0.8.3 to 0.11.0 update, which is why BE-235 read it as silent. What is new is that
 * the first line carries the download size, and the signature line says what kind of signature.
 */
describe("T18: D9's two lines", () => {
  test("the first line carries the asset's size, straight off the manifest", async () => {
    const f = fixture()
    const { deps, stderr } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update"], deps)).toBe(0)
    expect(stderr.text).toContain(
      `Updating candle\n\n  Current   ${CLI_VERSION}\n  Target    ${NEWER}\n  Download  ${formatBytes(f.manifest.assets["linux-x64"].size)}`,
    )
  })

  test("a multi-megabyte asset reads in MB, so a slow link is legible from the first second", async () => {
    const f = fixture()
    // The manifest's `size` is what the line reports; the fetched bytes stay small so the test is
    // fast, which also proves the line is not measuring the download.
    f.manifest.assets["linux-x64"] = { name: "candle-linux-x64", sha256: f.sum, size: 13_002_342 }
    const { deps, stderr } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update"], deps)).toBe(0)
    expect(stderr.text).toContain(
      `Updating candle\n\n  Current   ${CLI_VERSION}\n  Target    ${NEWER}\n  Download  12.4 MB`,
    )
  })

  test("the signature step names the scheme and the pin", async () => {
    const f = fixture()
    const { deps, stderr } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update"], deps)).toBe(0)
    expect(stderr.text).toContain(SIGNATURE_VERIFIED)
    expect(stderr.text).toContain("signature verified (Sigstore, keyless; signer pinned to the release workflow)")
    // Still its own stage, separate from the checksum: BE-235 read them as folded together, and
    // this is the assertion that says otherwise.
    expect(stderr.text).toContain("checksum verified")
    expect(stderr.text.indexOf("verifying signature")).toBeGreaterThan(stderr.text.indexOf("checksum verified"))
  })

  test("--json prints neither: progress is human commentary and stdout is the payload", async () => {
    const f = fixture()
    const { deps, stdout, stderr } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update", "--json"], deps)).toBe(0)
    expect(stderr.text).toBe("")
    expect(stdout.text).not.toContain("Updating candle")
    expect(stdout.text).not.toContain("Sigstore")
    expect(stdout.text.trimEnd().split("\n")).toHaveLength(1)
    // Exactly one JSON value, and it is update's own payload rather than progress commentary.
    const body = JSON.parse(stdout.text) as Record<string, unknown>
    expect(body.updated).toBe(true)
    expect(body.latest).toBe(NEWER)
    expect(body.current).toBe(CLI_VERSION)
  })
})

/**
 * BE-275 D5 to D7 (spec `2026-09-22-cli-install-and-update-integrity-design.md`, tests 6 to 9):
 * `update` installs two files, not one. The security key helper goes through the same download
 * and the same two checks as the binary, nothing is renamed until both verify, and a helper that
 * fails anything installs nothing, binary included. There is no "is it missing" branch: the
 * helper is fetched whenever the manifest declares one, which is what repairs a machine that only
 * ever ran an older `update` and so never had one.
 */
describe("BE-275: update installs the security key helper", () => {
  const HELPER_PATH = "/home/u/.local/bin/candle-fido2"

  test("6: a release that declares the helper installs it beside the binary, verified the same way, after the binary", async () => {
    const f = fixture(NEWER, { helper: true })
    const seen: { bytes: Uint8Array; bundle: unknown; identityUri: string }[] = []
    const { deps, stdout, stderr, writes, renames, unlinks } = binaryDeps(f.fetch, {
      verify: (bytes, bundle, identityUri) => {
        seen.push({ bytes, bundle, identityUri })
        return { ok: true }
      },
    })
    expect(await run(["update"], deps)).toBe(0)
    // Both assets, each against its own bundle and the SAME identity: the release workflow at
    // that exact version, resolved once.
    expect(seen).toHaveLength(2)
    expect(Array.from(seen[0]?.bytes ?? [])).toEqual(Array.from(BINARY))
    expect(Array.from(seen[1]?.bytes ?? [])).toEqual(Array.from(HELPER_BYTES))
    expect(seen[1]?.bundle).toEqual({ fixture: true, helper: true })
    expect(seen[1]?.identityUri).toBe(seen[0]?.identityUri)
    expect(seen[0]?.identityUri).toContain(`cli-v${NEWER}`)
    // Two temp files beside the real binary, then two renames in order: binary first, helper
    // second (D5's window argument), and nothing discarded.
    expect(writes).toHaveLength(2)
    expect(writes.every((w) => w.path.startsWith("/home/u/.local/bin/.candle-update-"))).toBe(true)
    expect(renames).toEqual([
      { from: writes[0]?.path ?? "", to: "/home/u/.local/bin/candle" },
      { from: writes[1]?.path ?? "", to: HELPER_PATH },
    ])
    expect(unlinks).toHaveLength(0)
    expect(stdout.text).toContain(`Updated candle ${CLI_VERSION} -> ${NEWER}`)
    expect(stdout.text).toContain(`Helper        candle-fido2 ${NEWER}\n  Installed to  ${HELPER_PATH}`)
    // The size line sums both assets (D5): a line naming half of what then transfers reads as a
    // hang. And the helper gets its own progress stages.
    expect(stderr.text).toContain(
      `Updating candle\n\n  Current   ${CLI_VERSION}\n  Target    ${NEWER}\n  Download  ${formatBytes(BINARY.length + HELPER_BYTES.length)}`,
    )
    expect(stderr.text).toContain(`downloading ${HELPER_ASSET}`)
    expect(stderr.text).toContain(`${HELPER_ASSET} checksum verified`)
    expect(stderr.text).toContain(`${HELPER_ASSET} ${SIGNATURE_VERIFIED}`)
  })

  test("6: --json reports the helper beside the binary", async () => {
    const f = fixture(NEWER, { helper: true })
    const { deps, stdout, stderr } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update", "--json"], deps)).toBe(0)
    expect(JSON.parse(stdout.text)).toEqual({
      current: CLI_VERSION,
      latest: NEWER,
      updated: true,
      path: "/home/u/.local/bin/candle",
      helper: { name: "candle-fido2", updated: true },
    })
    expect(stderr.text).toBe("")
  })

  test("7: a helper whose checksum fails installs NOTHING, binary included; both temp files are discarded", async () => {
    const f = fixture(NEWER, { helper: true })
    f.routes[`/releases/download/cli-v${NEWER}/SHA256SUMS`] = () =>
      new Response(`${f.sum}  candle-linux-x64\n${"0".repeat(64)}  ${HELPER_ASSET}\n`)
    const { deps, stdout, renames, unlinks, writes } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("UPDATE_VERIFY_FAILED")
    expect(envelope.message).toContain(HELPER_ASSET)
    expect(envelope.message).toContain("checksum")
    expect(envelope.message).toContain("nothing installed")
    // The binary had already verified and been staged. It is discarded with the helper: a partial
    // install is worse than none, and this matches install.sh exactly.
    expect(writes).toHaveLength(2)
    expect(renames).toHaveLength(0)
    expect(unlinks.sort()).toEqual(writes.map((w) => w.path).sort())
  })

  test("7: a helper whose signature fails installs nothing either, and the message names the helper", async () => {
    const f = fixture(NEWER, { helper: true })
    const { deps, stderr, renames, unlinks } = binaryDeps(f.fetch, {
      // The binary's bundle verifies; the helper's does not.
      verify: (_bytes, bundle) =>
        (bundle as { helper?: boolean }).helper
          ? { ok: false, reason: "no matching certificate identity" }
          : { ok: true },
    })
    expect(await run(["update"], deps)).toBe(1)
    expect(stderr.text).toContain(`signature verification failed for ${HELPER_ASSET}`)
    expect(stderr.text).toContain("no matching certificate identity")
    expect(renames).toHaveLength(0)
    expect(unlinks).toHaveLength(2)
  })

  test("7: a declared helper that cannot be downloaded installs nothing", async () => {
    const f = fixture(NEWER, { helper: true })
    delete f.routes[`/releases/download/cli-v${NEWER}/${HELPER_ASSET}`]
    const { deps, stdout, renames, unlinks } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("UPDATE_UNREACHABLE")
    expect(envelope.message).toContain(HELPER_ASSET)
    expect(renames).toHaveLength(0)
    expect(unlinks).toHaveLength(1)
  })

  test("8: a manifest with no helper for this platform updates the binary alone, requests no helper, and says nothing", async () => {
    const f = fixture() // no `helpers` key: a release from before the helper shipped (D6)
    const { deps, stdout, stderr, renames } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update"], deps)).toBe(0)
    expect(renames).toEqual([
      { from: expect.stringContaining("/home/u/.local/bin/.candle-update-"), to: "/home/u/.local/bin/candle" },
    ])
    expect(paths(f.calls).some((path) => path.includes("candle-fido2"))).toBe(false)
    // Silent: no warning, no note, no row. install.sh prints a Note here; update does not copy it,
    // because on an unsupported platform it would print on every update (D6). doctor carries it.
    expect(stdout.text).not.toContain("candle-fido2")
    expect(stdout.text).not.toContain("helper")
    expect(stderr.text).not.toContain("candle-fido2")
    expect(stderr.text).not.toContain("helper")
  })

  test("9: a machine with no helper gets one on the next update, with no reinstall, no flag and no existence check", async () => {
    // Nothing here says whether a helper is already beside the binary, and update never asks: the
    // test deps' readBytes and readFile THROW if called, and realpath answers the path unchanged.
    // The helper lands because the manifest declares it, and for no other reason (D7).
    const f = fixture(NEWER, { helper: true })
    const { deps, renames } = binaryDeps(f.fetch, { verify: () => ({ ok: true }) })
    expect(await run(["update"], deps)).toBe(0)
    expect(renames.map((r) => r.to)).toEqual(["/home/u/.local/bin/candle", HELPER_PATH])
  })

  test("a manifest naming a different file as the helper is refused before any download", async () => {
    // Same rule and same reasoning as the binary: every asset in a release is signed under the same
    // identity, so a manifest naming install.sh here would pass both checks and leave a shell
    // script beside the binary as the helper.
    const f = fixture(NEWER, { helper: true })
    f.manifest.helpers = { "linux-x64": { name: "install.sh", sha256: f.helperSum, size: HELPER_BYTES.length } }
    const { deps, stdout, writes, renames } = binaryDeps(f.fetch)
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("MANIFEST_INVALID")
    expect(envelope.message).toContain("install.sh")
    expect(envelope.message).toContain(HELPER_ASSET)
    expect(writes).toHaveLength(0)
    expect(renames).toHaveLength(0)
    expect(f.calls).toHaveLength(1)
  })

  test("a helper rename that fails after the binary moved reports the exact state", async () => {
    const f = fixture(NEWER, { helper: true })
    let renamesSeen = 0
    const { deps, stdout, unlinks } = binaryDeps(f.fetch, {
      verify: () => ({ ok: true }),
      rename: async () => {
        renamesSeen++
        if (renamesSeen === 2) throw new Error("EACCES")
      },
    })
    expect(await run(["update", "--json"], deps)).toBe(1)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.code).toBe("UPDATE_NOT_WRITABLE")
    // The operator is told which file is where, rather than left to infer it.
    expect(envelope.message).toContain(`candle ${NEWER} was installed to /home/u/.local/bin/candle`)
    expect(envelope.message).toContain(HELPER_PATH)
    expect(unlinks).toHaveLength(1)
  })
})

describe("macOS: the code signature is checked before anything is renamed", () => {
  type Run = Awaited<ReturnType<Deps["spawnHelper"]>>
  const valid: Run = { stdout: "", stderr: "", exitCode: 0, signal: null }
  const NAMES = { binary: "candle-darwin-arm64", helper: "candle-fido2-darwin-arm64" }

  /** The helper fixture served as a darwin-arm64 release, with `codesign` answered per staged file. */
  function mac(codesign: (path: string, index: number) => Run = () => valid) {
    const f = fixture(NEWER, { helper: true })
    const base = `/releases/download/cli-v${NEWER}`
    const manifest = {
      version: NEWER,
      tag: `cli-v${NEWER}`,
      assets: { "darwin-arm64": { name: NAMES.binary, sha256: f.sum, size: BINARY.length } },
      helpers: { "darwin-arm64": { name: NAMES.helper, sha256: f.helperSum, size: HELPER_BYTES.length } },
    }
    const { fetch } = createRoutedFetch({
      "/releases/latest/download/latest.json": () => jsonResponse(200, manifest),
      [`${base}/SHA256SUMS`]: () => new Response(`${f.sum}  ${NAMES.binary}\n${f.helperSum}  ${NAMES.helper}\n`),
      [`${base}/${NAMES.binary}`]: () => new Response(BINARY),
      [`${base}/${NAMES.binary}.sigstore.json`]: () => jsonResponse(200, { fixture: true }),
      [`${base}/${NAMES.helper}`]: () => new Response(HELPER_BYTES),
      [`${base}/${NAMES.helper}.sigstore.json`]: () => jsonResponse(200, { fixture: true, helper: true }),
    })
    const spawned: { command: string; args: string[] }[] = []
    const machine = binaryDeps(fetch, {
      platform: "darwin",
      platformKey: "darwin-arm64",
      verify: () => ({ ok: true }),
      spawnHelper: async (command, _line, { args = [] }) => {
        // Nothing may have moved by the time a signature is being checked.
        expect(machine.renames).toHaveLength(0)
        spawned.push({ command, args })
        return codesign(args.at(-1) ?? "", spawned.length - 1)
      },
    })
    return { ...machine, spawned }
  }
  const invalid = (path: string): Run => ({
    stdout: "",
    stderr: `${path}: invalid signature (code or signature have been modified)\nIn architecture: arm64\n`,
    exitCode: 1,
    signal: null,
  })

  test("both staged files are checked with codesign --verify --strict, then installed", async () => {
    const m = mac()
    expect(await run(["update"], m.deps)).toBe(0)
    expect(m.spawned).toEqual(
      m.writes.map((w) => ({ command: "/usr/bin/codesign", args: ["--verify", "--strict", w.path] })),
    )
    expect(m.renames).toHaveLength(2)
    expect(m.stderr.text).toContain("macOS code signature verified")
    expect(m.stderr.text).toContain(`${NAMES.helper} macOS code signature verified`)
  })

  test("a binary macOS would kill is refused, and the working install stays", async () => {
    const m = mac(invalid)
    expect(await run(["update", "--json"], m.deps)).toBe(1)
    const envelope = JSON.parse(m.stdout.text)
    expect(envelope.code).toBe("UPDATE_VERIFY_FAILED")
    expect(envelope.message).toBe(
      `${NAMES.binary} ${NEWER} has an invalid macOS code signature, so macOS would stop it at launch (codesign exit 1: invalid signature (code or signature have been modified)); nothing installed.`,
    )
    expect(envelope.suggestion).toContain("The installed candle is unchanged")
    expect(m.renames).toHaveLength(0)
    expect(m.unlinks).toEqual(m.writes.map((w) => w.path))
  })

  test("a helper that fails takes the binary down with it: neither is renamed", async () => {
    const m = mac((path, index) => (index === 0 ? valid : invalid(path)))
    expect(await run(["update"], m.deps)).toBe(1)
    expect(m.stderr.text).toContain(`${NAMES.helper} ${NEWER} has an invalid macOS code signature`)
    expect(m.writes).toHaveLength(2)
    expect(m.renames).toHaveLength(0)
    expect(m.unlinks.sort()).toEqual(m.writes.map((w) => w.path).sort())
  })

  test("a check that could not finish is a refusal, not a pass", async () => {
    for (const result of [
      { stdout: "", stderr: "", exitCode: null, signal: null, spawnError: "spawn /usr/bin/codesign ENOENT" },
      { stdout: "", stderr: "", exitCode: null, signal: "SIGTERM" },
    ] satisfies Run[]) {
      const m = mac(() => result)
      expect(await run(["update", "--json"], m.deps)).toBe(1)
      const envelope = JSON.parse(m.stdout.text)
      expect(envelope.code).toBe("UPDATE_VERIFY_FAILED")
      expect(envelope.message).toContain(result.spawnError ?? "codesign exit SIGTERM")
      expect(m.renames).toHaveLength(0)
    }
  })
})

/**
 * The bridge (spec 2026-10-23-candle-github, section 9). Versions through BRIDGE_VERSION are
 * released from agentic, later ones from cli, and which home a binary reads and which identity a
 * signature must carry follow from the version alone. These run with NO base-URL override, so the
 * path a request takes names the home it went to.
 *
 * `update` is called directly here rather than through `run`, because the version under test is
 * the point: the same code running as B, as a release after it, and as one before it.
 */
describe("the release bridge", () => {
  const [major, minor] = BRIDGE_VERSION.split(".").map(Number)
  const AFTER = `${major}.${(minor ?? 0) + 1}.0`
  const BEFORE = "0.11.10"
  const AGENTIC = "/candledottv/agentic"
  const CLI = "/candledottv/cli"

  // `--json` is a global flag that dispatch strips, so these pass it as `ctx.json` (jsonCtx).

  /** One release's routes under one home's path. */
  function releaseAt(home: string, version: string, manifestOverride: Record<string, unknown> = {}) {
    const sum = sha256(BINARY)
    const manifest = {
      version,
      tag: `cli-v${version}`,
      assets: { "linux-x64": { name: "candle-linux-x64", sha256: sum, size: BINARY.length } },
      ...manifestOverride,
    }
    const tag = `cli-v${version}`
    return {
      latest: { [`${home}/releases/latest/download/latest.json`]: () => jsonResponse(200, manifest) },
      pinned: { [`${home}/releases/download/${tag}/latest.json`]: () => jsonResponse(200, manifest) },
      assets: {
        [`${home}/releases/download/${tag}/candle-linux-x64`]: () => new Response(BINARY),
        [`${home}/releases/download/${tag}/SHA256SUMS`]: () => new Response(`${sum}  candle-linux-x64\n`),
        [`${home}/releases/download/${tag}/candle-linux-x64.sigstore.json`]: () => jsonResponse(200, { fixture: true }),
      } as Record<string, RouteHandler>,
    }
  }

  function bridgeDeps(routes: Record<string, RouteHandler>) {
    const routed = createRoutedFetch(routes)
    const identities: string[] = []
    const made = binaryDeps(routed.fetch, {
      env: {},
      verify: (_bytes, _bundle, identityUri) => {
        identities.push(identityUri)
        return { ok: true }
      },
    })
    const ctx = { deps: made.deps, json: false, apiUrl: "https://api.example.test", verifyAccount: true }
    return { ...made, ...routed, identities, ctx, jsonCtx: { ...ctx, json: true } }
  }

  test("B reads the new home, reaches N, and checks N against cli's identity", async () => {
    const n = releaseAt(CLI, AFTER)
    const t = bridgeDeps({ ...n.latest, ...n.assets })
    expect(await update([], t.ctx, BRIDGE_VERSION)).toBe(0)
    expect(t.stdout.text).toContain(`Updated candle ${BRIDGE_VERSION} -> ${AFTER}`)
    expect(t.identities).toEqual([
      `https://github.com/candledottv/cli/.github/workflows/release.yaml@refs/tags/cli-v${AFTER}`,
    ])
    expect(paths(t.calls).every((path) => path.startsWith(`${CLI}/`))).toBe(true)
    expect(t.renames).toHaveLength(1)
  })

  test("a binary before B still reads agentic and reaches B under agentic's identity", async () => {
    const b = releaseAt(AGENTIC, BRIDGE_VERSION)
    const t = bridgeDeps({ ...b.latest, ...b.assets })
    expect(await update([], t.ctx, BEFORE)).toBe(0)
    expect(t.identities).toEqual([
      `https://github.com/candledottv/agentic/.github/workflows/release.yaml@refs/tags/cli-v${BRIDGE_VERSION}`,
    ])
    expect(paths(t.calls).every((path) => path.startsWith(`${AGENTIC}/`))).toBe(true)
  })

  test("B before N exists says so, leaves itself installed, and never falls back to agentic", async () => {
    const t = bridgeDeps({ [`${CLI}/releases/latest/download/latest.json`]: () => new Response("", { status: 404 }) })
    expect(await update([], t.ctx, BRIDGE_VERSION)).toBe(0)
    expect(t.stdout.text).toContain(`candle ${BRIDGE_VERSION} is the final release from candledottv/agentic`)
    expect(t.stdout.text).toContain("Nothing was changed")
    expect(t.writes).toHaveLength(0)
    expect(t.renames).toHaveLength(0)
    expect(t.unmatched).toHaveLength(0)
    expect(paths(t.calls)).toEqual([`${CLI}/releases/latest/download/latest.json`])

    const j = bridgeDeps({ [`${CLI}/releases/latest/download/latest.json`]: () => new Response("", { status: 404 }) })
    expect(await update(["--check"], j.jsonCtx, BRIDGE_VERSION)).toBe(0)
    expect(JSON.parse(j.stdout.text)).toEqual({
      current: BRIDGE_VERSION,
      latest: null,
      updated: false,
      path: "/home/u/.local/bin/candle",
      pending: "candledottv/cli",
    })
  })

  test("only B treats a missing new home as the expected gap; a network failure is still a failure", async () => {
    const offline = bridgeDeps({})
    expect(await update([], offline.jsonCtx, BRIDGE_VERSION)).toBe(1)
    expect(JSON.parse(offline.stdout.text).code).toBe("UPDATE_UNREACHABLE")
    expect(paths(offline.calls)).toEqual([`${CLI}/releases/latest/download/latest.json`])

    const later = bridgeDeps({
      [`${CLI}/releases/latest/download/latest.json`]: () => new Response("", { status: 404 }),
    })
    expect(await update([], later.jsonCtx, AFTER)).toBe(1)
    expect(JSON.parse(later.stdout.text).code).toBe("UPDATE_UNREACHABLE")
  })

  test("a home serving the other home's version is refused before anything downloads", async () => {
    // cli claiming a legacy version: a manifest cannot move a version to the other signer.
    const legacyInCli = releaseAt(CLI, BRIDGE_VERSION)
    const a = bridgeDeps({ ...legacyInCli.latest, ...legacyInCli.assets })
    expect(await update([], a.jsonCtx, BRIDGE_VERSION)).toBe(1)
    expect(JSON.parse(a.stdout.text).code).toBe("MANIFEST_INVALID")
    expect(JSON.parse(a.stdout.text).message).toContain(
      `${BRIDGE_VERSION} is released from candledottv/agentic, not candledottv/cli`,
    )
    expect(a.calls).toHaveLength(1)
    // ...and agentic claiming a later one, which a pre-B binary would otherwise check against the
    // cli identity it never meant to trust from there.
    const laterInAgentic = releaseAt(AGENTIC, AFTER)
    const b = bridgeDeps({ ...laterInAgentic.latest, ...laterInAgentic.assets })
    expect(await update([], b.jsonCtx, BEFORE)).toBe(1)
    expect(JSON.parse(b.stdout.text).code).toBe("MANIFEST_INVALID")
    expect(b.calls).toHaveLength(1)
    expect(b.writes).toHaveLength(0)
  })

  test("a manifest whose tag does not name its version is refused", async () => {
    const r = releaseAt(CLI, AFTER, { tag: "cli-v9.9.9" })
    const t = bridgeDeps({ ...r.latest, ...r.assets })
    expect(await update([], t.jsonCtx, BRIDGE_VERSION)).toBe(1)
    expect(JSON.parse(t.stdout.text).code).toBe("MANIFEST_INVALID")
    expect(t.writes).toHaveLength(0)
  })

  test("--to resolves a historical tag to agentic and a later one to cli, by version", async () => {
    const old = releaseAt(AGENTIC, BEFORE)
    const fromN = bridgeDeps({ ...old.pinned, ...old.assets })
    expect(await update(["--to", `cli-v${BEFORE}`], fromN.ctx, AFTER)).toBe(0)
    expect(fromN.stderr.text).toContain(`${BEFORE} is a downgrade from ${AFTER}`)
    expect(fromN.identities).toEqual([
      `https://github.com/candledottv/agentic/.github/workflows/release.yaml@refs/tags/cli-v${BEFORE}`,
    ])
    expect(paths(fromN.calls).every((path) => path.startsWith(`${AGENTIC}/`))).toBe(true)

    const next = releaseAt(CLI, AFTER)
    const fromOld = bridgeDeps({ ...next.pinned, ...next.assets })
    expect(await update(["--to", `cli-v${AFTER}`], fromOld.ctx, BEFORE)).toBe(0)
    expect(fromOld.identities).toEqual([
      `https://github.com/candledottv/cli/.github/workflows/release.yaml@refs/tags/cli-v${AFTER}`,
    ])
    expect(paths(fromOld.calls).every((path) => path.startsWith(`${CLI}/`))).toBe(true)
  })

  test("--to takes only cli-v<three numbers>, and the manifest must describe the pinned tag", async () => {
    for (const bad of ["0.11.10", "cli-v0.11", "cli-v0.11.10-rc1", "v0.11.10", "cli-vx|"]) {
      const t = bridgeDeps({})
      expect(await update(["--to", bad], t.ctx, BRIDGE_VERSION)).toBe(2)
      expect(t.calls).toHaveLength(0)
    }
    const swapped = releaseAt(AGENTIC, BEFORE)
    const t = bridgeDeps({
      [`${AGENTIC}/releases/download/cli-v0.11.11/latest.json`]: () =>
        jsonResponse(200, { version: BEFORE, tag: `cli-v${BEFORE}`, assets: {} }),
      ...swapped.assets,
    })
    expect(await update(["--to", "cli-v0.11.11"], t.jsonCtx, BRIDGE_VERSION)).toBe(1)
    expect(JSON.parse(t.stdout.text).code).toBe("MANIFEST_INVALID")
    expect(t.writes).toHaveLength(0)
  })
})
