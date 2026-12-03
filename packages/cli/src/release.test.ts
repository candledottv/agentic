import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  assetUrl,
  BRIDGE_VERSION,
  CURRENT_RELEASE_REPOSITORY,
  compareVersions,
  detectInstall,
  detectSystemPackageManager,
  fetchLatest,
  fetchPinned,
  identityRegex,
  LEGACY_RELEASE_REPOSITORY,
  latestUrl,
  manifestHomeMismatch,
  parseReleaseHomes,
  parseSystemPackageManager,
  platformKey,
  RELEASE_IDENTITY_REGEX,
  RELEASE_ISSUER,
  releaseHomeFor,
  releaseIdentityUri,
  systemPackageReinstallCommand,
  systemPackageUpgradeCommand,
  updateHomeFor,
  versionOfTag,
} from "./release"
import { createRoutedFetch, createTestDeps } from "./test-support"

describe("compareVersions", () => {
  test("orders major, minor and patch numerically", () => {
    expect(compareVersions("1.2.3.4", "1.2.3.9")).toBe(0)
    expect(compareVersions("0.5.0", "0.6.0")).toBe(-1)
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1)
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0)
    expect(compareVersions("1.0.0", "0.99.99")).toBe(1)
  })
})

describe("platformKey", () => {
  test("maps node's platform and arch to the release targets", () => {
    expect(platformKey("darwin", "arm64")).toBe("darwin-arm64")
    expect(platformKey("darwin", "x64")).toBe("darwin-x64")
    expect(platformKey("linux", "x64")).toBe("linux-x64")
    expect(platformKey("linux", "arm64")).toBe("linux-arm64")
    expect(platformKey("win32", "x64")).toBeNull()
  })
})

describe("detectInstall", () => {
  test("a runtime execPath is a script install", () => {
    expect(detectInstall("/usr/local/bin/node", "/usr/local/bin/node")).toBe("script")
    expect(detectInstall("/opt/homebrew/bin/bun", "/opt/homebrew/Cellar/bun/1.2.0/bin/bun")).toBe("script")
  })
  test("a binary under a Cellar is a Homebrew install", () => {
    expect(detectInstall("/opt/homebrew/bin/candle", "/opt/homebrew/Cellar/candle/0.6.0/bin/candle")).toBe("homebrew")
    expect(detectInstall("/usr/local/bin/candle", "/usr/local/Cellar/candle/0.6.0/bin/candle")).toBe("homebrew")
    expect(
      detectInstall(
        "/home/linuxbrew/.linuxbrew/bin/candle",
        "/home/linuxbrew/.linuxbrew/Cellar/candle/0.6.0/bin/candle",
      ),
    ).toBe("homebrew")
  })
  test("a binary in /usr/bin or /bin is a system package manager install", () => {
    expect(detectInstall("/usr/bin/candle", "/usr/bin/candle")).toBe("package-manager")
    expect(detectInstall("/bin/candle", "/usr/bin/candle")).toBe("package-manager")
    expect(detectInstall("/bin/candle", "/bin/candle")).toBe("package-manager")
  })
  test("any other binary is the installer's", () => {
    expect(detectInstall("/Users/a/.local/bin/candle", "/Users/a/.local/bin/candle")).toBe("binary")
    expect(detectInstall("/usr/local/bin/candle", "/usr/local/bin/candle")).toBe("binary")
  })
})

describe("system package manager detection", () => {
  test("parses Debian/Ubuntu, Fedora/RHEL, Arch/Omarchy, and unknown /etc/os-release files", () => {
    expect(parseSystemPackageManager('NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n')).toBe("apt")
    expect(parseSystemPackageManager('NAME="Pop!_OS"\nID=pop\nID_LIKE="ubuntu debian"\n')).toBe("apt")
    expect(parseSystemPackageManager('NAME="Fedora Linux"\nID=fedora\n')).toBe("dnf")
    expect(parseSystemPackageManager('NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\n')).toBe("dnf")
    expect(parseSystemPackageManager('NAME="Arch Linux"\nID=arch\n')).toBe("pacman")
    expect(parseSystemPackageManager('NAME="Omarchy"\nID=omarchy\nID_LIKE=arch\n')).toBe("pacman")
    expect(parseSystemPackageManager('NAME="Alpine Linux"\nID=alpine\n')).toBe("unknown")
    expect(parseSystemPackageManager("")).toBe("unknown")
  })

  test("detectSystemPackageManager reads /etc/os-release and fails open to unknown when absent", async () => {
    expect(await detectSystemPackageManager({ readFile: async () => "ID=debian\n" })).toBe("apt")
    expect(
      await detectSystemPackageManager({
        readFile: async () => {
          throw new Error("ENOENT")
        },
      }),
    ).toBe("unknown")
  })

  test("formats distro-specific upgrade and reinstall commands", () => {
    expect(systemPackageUpgradeCommand("apt")).toContain("sudo apt upgrade candle")
    expect(systemPackageUpgradeCommand("dnf")).toBe("sudo dnf upgrade candle")
    expect(systemPackageUpgradeCommand("pacman")).toBe("sudo pacman -Syu")
    expect(systemPackageUpgradeCommand("unknown")).toBeNull()
    expect(systemPackageReinstallCommand("apt")).toBe("sudo apt install --reinstall candle")
    expect(systemPackageReinstallCommand("dnf")).toBe("sudo dnf reinstall candle")
    expect(systemPackageReinstallCommand("pacman")).toBe("sudo pacman -S candle")
    expect(systemPackageReinstallCommand("unknown")).toContain("system package manager")
  })
})

describe("release identity", () => {
  test("the exact identity for a version, and the regex install.sh carries", () => {
    expect(releaseIdentityUri("0.6.0")).toBe(
      "https://github.com/candledottv/agentic/.github/workflows/release.yaml@refs/tags/cli-v0.6.0",
    )
    expect(new RegExp(RELEASE_IDENTITY_REGEX).test(releaseIdentityUri("0.6.0"))).toBe(true)
    expect(RELEASE_ISSUER).toBe("https://token.actions.githubusercontent.com")
  })
  /**
   * The identity becomes an ANCHORED REGULAR EXPRESSION in release-verify.ts, and this function is
   * what interpolates a version into it. A version read from a downloaded latest.json is attacker
   * influenced, so an unvalidated one is a pattern injection: `"version": "x|"` produced the
   * identity `...cli-vx|`, whose alternation matches every identity there is, and the compiled
   * binary printed `verified:` for a file signed by someone else entirely.
   */
  test("a version that is not three numbers is refused, not interpolated", () => {
    expect(() => releaseIdentityUri("x|")).toThrow("invalid release version: x|")
    for (const bad of ["", ".*", "0.6", "0.6.0-rc1", "1.2.3.4", "0.6.0 ", "$&"]) {
      expect(() => releaseIdentityUri(bad)).toThrow("invalid release version")
    }
    expect(releaseIdentityUri("0.6.0")).toContain("cli-v0.6.0")
    expect(releaseIdentityUri("10.20.30")).toContain("cli-v10.20.30")
  })

  test("install.sh carries the same homes, identity regexes and issuer", () => {
    const script = readFileSync(join(import.meta.dir, "..", "install.sh"), "utf8")
    expect(script).toContain(`IDENTITY_REGEX='${RELEASE_IDENTITY_REGEX}'`)
    expect(script).toContain(`CURRENT_IDENTITY_REGEX='${identityRegex("current")}'`)
    expect(script).toContain(`BRIDGE_VERSION='${BRIDGE_VERSION}'`)
    expect(script).toContain(`LEGACY_REPOSITORY='${LEGACY_RELEASE_REPOSITORY}'`)
    expect(script).toContain(`CURRENT_REPOSITORY='${CURRENT_RELEASE_REPOSITORY}'`)
    expect(script).toContain(`ISSUER='${RELEASE_ISSUER}'`)
  })

  /**
   * BE-275 / BE-279. The gh branch of install.sh once passed `--signer-workflow` together with
   * `--cert-identity`. gh keeps those two, `--cert-identity-regex` and `--signer-repo` in one
   * mutually exclusive flag group, and has since `--signer-workflow` first shipped (2.52.0; 2.50
   * and earlier do not know the flag at all), so no released gh ever accepted the pair: every
   * install on a machine with gh and without cosign died on argument validation before reading a
   * byte. The exact identity already names the workflow file and the tag in one string, so the
   * dropped flag asserted a strict prefix of what `--cert-identity` asserts, and nothing is lost.
   *
   * The installer and the package README (its npm landing page, which teaches the same command
   * by hand) must not grow the flag back. The replay against the real gh lives in
   * install-script.test.ts; this grep is the cheap layer that runs everywhere, including the
   * mirrored release job.
   */
  test("install.sh and the README verify with the exact identity and never name the incompatible signer flag", () => {
    const script = readFileSync(join(import.meta.dir, "..", "install.sh"), "utf8")
    expect(script).not.toContain("--signer-workflow")
    expect(script).not.toContain("--signer-repo")
    // One pin expression, consumed by both branches, so the two verifiers cannot drift apart.
    expect(script).toContain('--cert-identity "$identity_exact"')
    expect(script).toContain('--certificate-identity "$identity_exact"')
    expect(script).not.toContain("identity_regex_pinned")

    const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8")
    expect(readme).not.toContain("--signer-workflow")
    expect(readme).toContain(
      "gh attestation verify candle-darwin-arm64 --repo candledottv/cli \\\n  --cert-identity https://github.com/candledottv/cli/.github/workflows/release.yaml@refs/tags/cli-v",
    )
  })
})

/**
 * The bridge (spec 2026-10-23-candle-github, section 9): versions through BRIDGE_VERSION resolve to
 * agentic, later versions to cli, decided by this binary and never by a downloaded manifest.
 */
describe("release homes", () => {
  const [major, minor, patch] = BRIDGE_VERSION.split(".").map(Number) as [number, number, number]
  const after = `${major}.${minor}.${patch + 1}`

  test("the checked-in homes are the two repositories the spec names", () => {
    expect(LEGACY_RELEASE_REPOSITORY).toBe("candledottv/agentic")
    expect(CURRENT_RELEASE_REPOSITORY).toBe("candledottv/cli")
    expect(isThreeNumbers(BRIDGE_VERSION)).toBe(true)
  })

  test("a version's home: through the bridge agentic, after it cli", () => {
    expect(releaseHomeFor("0.6.0")).toBe("legacy")
    expect(releaseHomeFor(BRIDGE_VERSION)).toBe("legacy")
    expect(releaseHomeFor(after)).toBe("current")
    expect(releaseHomeFor(`${major + 1}.0.0`)).toBe("current")
    expect(releaseIdentityUri(BRIDGE_VERSION)).toBe(
      `https://github.com/candledottv/agentic/.github/workflows/release.yaml@refs/tags/cli-v${BRIDGE_VERSION}`,
    )
    expect(releaseIdentityUri(after)).toBe(
      `https://github.com/candledottv/cli/.github/workflows/release.yaml@refs/tags/cli-v${after}`,
    )
    expect(new RegExp(identityRegex("current")).test(releaseIdentityUri(after))).toBe(true)
    expect(new RegExp(identityRegex("legacy")).test(releaseIdentityUri(after))).toBe(false)
    expect(new RegExp(identityRegex("current")).test(releaseIdentityUri(BRIDGE_VERSION))).toBe(false)
  })

  test("where a binary looks for something newer: below the bridge agentic, from B on cli", () => {
    expect(updateHomeFor("0.11.39")).toBe("legacy")
    expect(updateHomeFor(BRIDGE_VERSION)).toBe("current")
    expect(updateHomeFor(after)).toBe("current")
  })

  test("only cli-v<three numbers> names a version", () => {
    expect(versionOfTag("cli-v0.11.39")).toBe("0.11.39")
    for (const bad of ["0.11.39", "cli-v0.11", "cli-v0.11.39-rc1", "mcp-v0.1.0", "cli-vx|", " cli-v0.1.0"]) {
      expect(versionOfTag(bad)).toBeNull()
    }
  })

  test("a manifest is refused outside its version's home, or when it is not the release pinned", () => {
    const manifest = (version: string, tag = `cli-v${version}`) => ({ version, tag, assets: {} })
    expect(manifestHomeMismatch(manifest(BRIDGE_VERSION), "legacy")).toBeNull()
    expect(manifestHomeMismatch(manifest(after), "current")).toBeNull()
    expect(manifestHomeMismatch(manifest(after), "legacy")).toContain("is released from candledottv/cli")
    expect(manifestHomeMismatch(manifest(BRIDGE_VERSION), "current")).toContain("is released from candledottv/agentic")
    expect(manifestHomeMismatch(manifest("0.6.0", "cli-v0.7.0"), "legacy")).toContain("does not name its version")
    expect(manifestHomeMismatch(manifest("0.6.0"), "legacy", "cli-v0.7.0")).toContain("asked for cli-v0.7.0")
    expect(manifestHomeMismatch(manifest("x|"), "legacy")).toContain("invalid release version")
  })

  test("release-homes.json is parsed strictly", () => {
    const good = { bridgeVersion: "0.12.0", legacy: "candledottv/agentic", current: "candledottv/cli" }
    expect(parseReleaseHomes(good)).toEqual(good)
    for (const bad of [
      { ...good, bridgeVersion: "0.12" },
      { ...good, legacy: "someone/agentic" },
      { ...good, current: "candledottv/agentic" },
      { ...good, current: undefined },
      null,
    ]) {
      expect(() => parseReleaseHomes(bad)).toThrow("release-homes.json")
    }
  })
})

const isThreeNumbers = (value: string) => /^\d+\.\d+\.\d+$/.test(value)

describe("fetchPinned", () => {
  test("reads the tag's own manifest and passes `helpers` through untouched", async () => {
    const manifest = {
      version: "0.11.4",
      tag: "cli-v0.11.4",
      assets: { "linux-x64": { name: "candle-linux-x64", sha256: "ab", size: 1 } },
      helpers: { "linux-x64": { name: "candle-fido2-linux-x64", sha256: "cd", size: 2 } },
    }
    const { fetch, calls } = createRoutedFetch({
      "/releases/download/cli-v0.11.4/latest.json": () => Response.json(manifest),
    })
    const result = await fetchPinned(createTestDeps({ fetch }), "https://example.test", "cli-v0.11.4")
    expect(result).toEqual({ ok: true, manifest })
    expect(calls[0]?.url).toBe("https://example.test/releases/download/cli-v0.11.4/latest.json")
  })
  test("a manifest missing its fields is invalid, naming them", async () => {
    const { fetch } = createRoutedFetch({
      "/releases/download/cli-v0.11.4/latest.json": () => Response.json({ version: "0.11.4" }),
    })
    const result = await fetchPinned(createTestDeps({ fetch }), "https://example.test", "cli-v0.11.4")
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.kind).toBe("invalid")
      expect(result.message).toContain("tag, assets")
    }
  })
})

describe("fetchLatest", () => {
  test("reads the manifest from the latest-release redirect", async () => {
    const manifest = {
      version: "0.6.0",
      tag: "cli-v0.6.0",
      assets: { "linux-x64": { name: "candle-linux-x64", sha256: "ab", size: 1 } },
    }
    const { fetch, calls } = createRoutedFetch({
      "/releases/latest/download/latest.json": () => Response.json(manifest),
    })
    const deps = createTestDeps({ fetch })
    const result = await fetchLatest(deps, "https://example.test")
    expect(result).toEqual({ ok: true, manifest })
    expect(calls[0]?.url).toBe("https://example.test/releases/latest/download/latest.json")
  })
  test("a network failure is a message, not a throw", async () => {
    const deps = createTestDeps({
      fetch: (async () => {
        throw new Error("ECONNREFUSED")
      }) as unknown as typeof globalThis.fetch,
    })
    const result = await fetchLatest(deps, "https://example.test")
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain("ECONNREFUSED")
      expect(result.kind).toBe("unreachable")
    }
  })
  test("a manifest without a version is refused", async () => {
    const { fetch } = createRoutedFetch({ "/releases/latest/download/latest.json": () => Response.json({ tag: "x" }) })
    const result = await fetchLatest(createTestDeps({ fetch }), "https://example.test")
    expect(result.ok).toBe(false)
    // A host that answered with something that is not a manifest is not an unreachable host.
    if (!result.ok) expect(result.kind).toBe("invalid")
  })
  test("asset and latest URLs", () => {
    expect(assetUrl("https://example.test", "cli-v0.6.0", "candle-linux-x64")).toBe(
      "https://example.test/releases/download/cli-v0.6.0/candle-linux-x64",
    )
    expect(latestUrl("https://example.test")).toBe("https://example.test/releases/latest/download/latest.json")
  })
})
