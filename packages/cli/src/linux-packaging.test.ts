/**
 * Tests for Linux native packaging scripts and release.yaml wiring:
 * - build-linux-packages.sh (.deb amd64/arm64 + .rpm x86_64/aarch64 + Arch .pkg.tar.zst layout, metadata, no-strip)
 * - write-aur-pkgbuild.sh (PKGBUILD + .SRCINFO for candle-bin, checksum validation, makepkg parity)
 * - publish-linux-repo.sh (secret guard, local APT/RPM/Arch repo staging, arch/setup.sh, multi-package merge)
 * - release.yaml (expected-assets guard, provenance, R2 repo before AUR, and guarded publish steps)
 */
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

const REPO_ROOT = join(import.meta.dir, "..", "..", "..")
// The monorepo and candledottv/cli carry these under distribution/agentic; candledottv/agentic carries
// them at its root, where this suite is part of the release workflow's own Test step.
const EXPORT_ROOT = join(REPO_ROOT, "distribution", "agentic")
const RELEASE_ROOT = existsSync(join(EXPORT_ROOT, "scripts", "release")) ? EXPORT_ROOT : REPO_ROOT
const RELEASE_SCRIPTS = join(RELEASE_ROOT, "scripts", "release")
const RELEASE_WORKFLOW = join(RELEASE_ROOT, ".github", "workflows", "release.yaml")

const BUILD_LINUX_PACKAGES = join(RELEASE_SCRIPTS, "build-linux-packages.sh")
const WRITE_AUR_PKGBUILD = join(RELEASE_SCRIPTS, "write-aur-pkgbuild.sh")
const PUBLISH_LINUX_REPO = join(RELEASE_SCRIPTS, "publish-linux-repo.sh")

const VERSION = "0.13.62"
const SHA_X64 = "a".repeat(64)
const SHA_ARM64 = "b".repeat(64)

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex")
}

/** Decompresses a .pkg.tar.zst with zstd and runs tar with the given args (e.g. ["-tf", "-"]). */
function tarFromZst(pkgPath: string, tarArgs: string[]): Buffer {
  const decompressed = spawnSync("zstd", ["-dc", pkgPath], { maxBuffer: 64 * 1024 * 1024 })
  expect(decompressed.status, decompressed.stderr?.toString("utf8")).toBe(0)
  const res = spawnSync("tar", [...tarArgs, "-f", "-"], {
    input: decompressed.stdout,
    maxBuffer: 64 * 1024 * 1024,
  })
  expect(res.status, res.stderr?.toString("utf8")).toBe(0)
  return res.stdout
}

/** Builds a minimal valid Arch .pkg.tar.zst package for testing multi-package repo merges. */
function makeArchPackage(opts: {
  outPath: string
  pkgname: string
  pkgver: string
  arch: string
  pkgdesc: string
  files: Record<string, string>
  depends?: string[]
  optdepends?: string[]
}): void {
  withTempDir("candle-arch-fixture-", (stage) => {
    let totalSize = 0
    for (const [relPath, content] of Object.entries(opts.files)) {
      const fullPath = join(stage, relPath)
      mkdirSync(join(fullPath, ".."), { recursive: true })
      writeFileSync(fullPath, content)
      chmodSync(fullPath, relPath.startsWith("usr/bin/") ? 0o755 : 0o644)
      totalSize += Buffer.byteLength(content)
    }
    const pkginfoLines = [
      `pkgname = ${opts.pkgname}`,
      `pkgbase = ${opts.pkgname}`,
      `pkgver = ${opts.pkgver}`,
      `pkgdesc = ${opts.pkgdesc}`,
      "url = https://candle.tv",
      "builddate = 1700000000",
      "packager = Candle <support@candle.tv>",
      `size = ${totalSize}`,
      `arch = ${opts.arch}`,
      "license = MIT",
      ...(opts.depends ?? []).map((d) => `depend = ${d}`),
      ...(opts.optdepends ?? []).map((o) => `optdepend = ${o}`),
    ]
    writeFileSync(join(stage, ".PKGINFO"), `${pkginfoLines.join("\n")}\n`)

    const tarRes = spawnSync("tar", ["-C", stage, "-cf", "-", ".PKGINFO", "usr"], { maxBuffer: 32 * 1024 * 1024 })
    expect(tarRes.status, tarRes.stderr?.toString("utf8")).toBe(0)
    const zstRes = spawnSync("zstd", ["-q", "-1", "-o", opts.outPath], { input: tarRes.stdout })
    expect(zstRes.status, zstRes.stderr?.toString("utf8")).toBe(0)
  })
}

function listTarGz(path: string): string[] {
  const res = spawnSync("tar", ["-tzf", path], { encoding: "utf8" })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

function readTarGzEntry(path: string, entry: string): string {
  const res = spawnSync("tar", ["-xOzf", path, entry], { encoding: "utf8" })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout
}

describe("write-aur-pkgbuild.sh", () => {
  test("generates PKGBUILD and .SRCINFO with x86_64 and aarch64 archives, checksums, and !strip", () => {
    withTempDir("candle-aur-", (dir) => {
      const dist = join(dir, "dist")
      const out = join(dir, "out")
      mkdirSync(dist, { recursive: true })
      writeFileSync(
        join(dist, "SHA256SUMS"),
        `${SHA_X64}  candle-${VERSION}-linux-x64.tar.gz\n${SHA_ARM64}  candle-${VERSION}-linux-arm64.tar.gz\n`,
      )

      const res = spawnSync("bash", [WRITE_AUR_PKGBUILD, VERSION, dist, out, "candledottv/cli"], {
        encoding: "utf8",
      })
      expect(res.status, res.stderr).toBe(0)

      const pkgbuild = readFileSync(join(out, "PKGBUILD"), "utf8")
      expect(pkgbuild).toContain("pkgname=candle-bin")
      expect(pkgbuild).toContain(`pkgver=${VERSION}`)
      expect(pkgbuild).toContain("arch=('x86_64' 'aarch64')")
      expect(pkgbuild).toContain("options=('!strip' '!debug')")
      expect(pkgbuild).toContain("optdepends=('libfido2:")
      expect(pkgbuild).toContain("provides=('candle')")
      expect(pkgbuild).toContain("conflicts=('candle')")
      expect(pkgbuild).toContain(`sha256sums_x86_64=('${SHA_X64}')`)
      expect(pkgbuild).toContain(`sha256sums_aarch64=('${SHA_ARM64}')`)
      expect(pkgbuild).toContain(`https://github.com/candledottv/cli/releases/download/cli-v\${pkgver}/`)
      expect(pkgbuild).toContain(`install -Dm755 "\${srcdir}/candle" "\${pkgdir}/usr/bin/candle"`)
      expect(pkgbuild).toContain(`install -Dm755 "\${srcdir}/candle-fido2" "\${pkgdir}/usr/bin/candle-fido2"`)
      expect(pkgbuild).toContain(
        `install -Dm644 "\${srcdir}/LICENSE" "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE"`,
      )

      const srcinfo = readFileSync(join(out, ".SRCINFO"), "utf8")
      expect(srcinfo).toContain("pkgbase = candle-bin\n")
      expect(srcinfo).toContain(`\tpkgver = ${VERSION}\n`)
      expect(srcinfo).toContain("\toptions = !strip\n")
      expect(srcinfo).toContain(`\tsha256sums_x86_64 = ${SHA_X64}\n`)
      expect(srcinfo).toContain(`\tsha256sums_aarch64 = ${SHA_ARM64}\n`)
      expect(srcinfo).toContain("\npkgname = candle-bin\n")

      // When makepkg is installed (Arch Linux), prove byte-for-byte parity with `makepkg --printsrcinfo`.
      if (Bun.which("makepkg")) {
        const printed = spawnSync("makepkg", ["--printsrcinfo"], { cwd: out, encoding: "utf8" })
        expect(printed.status, printed.stderr).toBe(0)
        expect(srcinfo).toBe(printed.stdout)
      }
    })
  })

  test("fails closed when a Linux tarball checksum or repository is missing or invalid", () => {
    withTempDir("candle-aur-fail-", (dir) => {
      const dist = join(dir, "dist")
      const out = join(dir, "out")
      mkdirSync(dist, { recursive: true })
      writeFileSync(join(dist, "SHA256SUMS"), `${SHA_X64}  candle-${VERSION}-linux-x64.tar.gz\n`)

      const missingArm64 = spawnSync("bash", [WRITE_AUR_PKGBUILD, VERSION, dist, out, "candledottv/cli"], {
        encoding: "utf8",
      })
      expect(missingArm64.status).toBe(1)
      expect(missingArm64.stderr).toContain(`candle-${VERSION}-linux-arm64.tar.gz`)
      expect(existsSync(join(out, "PKGBUILD"))).toBe(false)

      const badRepo = spawnSync("bash", [WRITE_AUR_PKGBUILD, VERSION, dist, out, "evil/cli"], {
        encoding: "utf8",
      })
      expect(badRepo.status).toBe(1)
      expect(existsSync(join(out, "PKGBUILD"))).toBe(false)
    })
  })
})

describe("build-linux-packages.sh", () => {
  test("builds .deb, .rpm, and Arch .pkg.tar.zst with valid .PKGINFO, .MTREE, libfido2 optdepend, and no stripping", () => {
    withTempDir("candle-pkg-", (dir) => {
      const dist = join(dir, "dist")
      const stubs = join(dir, "stubs")
      const capture = join(dir, "capture")
      mkdirSync(dist, { recursive: true })
      mkdirSync(stubs, { recursive: true })
      mkdirSync(capture, { recursive: true })

      const contents: Record<string, string> = {
        "candle-linux-x64": "#!/bin/sh\necho candle-linux-x64\n",
        "candle-fido2-linux-x64": "#!/bin/sh\necho candle-fido2-linux-x64\n",
        "candle-linux-arm64": "#!/bin/sh\necho candle-linux-arm64\n",
        "candle-fido2-linux-arm64": "#!/bin/sh\necho candle-fido2-linux-arm64\n",
      }
      for (const [name, body] of Object.entries(contents)) {
        const p = join(dist, name)
        writeFileSync(p, body)
        chmodSync(p, 0o755)
      }
      const licenseText = "MIT License\n"
      const license = join(dir, "LICENSE")
      writeFileSync(license, licenseText)

      // Stub dpkg-deb and rpmbuild to inspect the exact staged tree, control file, and RPM spec
      // across hosts (including Arch and macOS where dpkg-deb/rpmbuild are absent).
      const dpkgStub = join(stubs, "dpkg-deb")
      writeFileSync(
        dpkgStub,
        `#!/usr/bin/env bash
set -euo pipefail
# args: --root-owner-group --build <stage> <out>
stage="$3"
out="$4"
arch="$(awk '/^Architecture:/ {print $2}' "$stage/DEBIAN/control")"
cp "$stage/DEBIAN/control" "${capture}/control-\${arch}"
test -x "$stage/usr/bin/candle"
test -x "$stage/usr/bin/candle-fido2"
test -f "$stage/usr/share/doc/candle/LICENSE"
printf 'deb-%s\n' "$arch" > "$out"
`,
      )
      chmodSync(dpkgStub, 0o755)

      const rpmStub = join(stubs, "rpmbuild")
      writeFileSync(
        rpmStub,
        `#!/usr/bin/env bash
set -euo pipefail
top=""
arch=""
spec=""
while [ $# -gt 0 ]; do
  case "$1" in
    --define)
      val="$2"
      case "$val" in _topdir\\ *) top="\${val#_topdir }" ;; esac
      shift 2 ;;
    --target) arch="$2"; shift 2 ;;
    -bb) spec="$2"; shift 2 ;;
    *) shift ;;
  esac
done
cp "$spec" "${capture}/spec-\${arch}"
test -x "$top/SOURCES/candle"
test -x "$top/SOURCES/candle-fido2"
test -f "$top/SOURCES/LICENSE"
mkdir -p "$top/RPMS/\${arch}"
printf 'rpm-%s\n' "$arch" > "$top/RPMS/\${arch}/candle-${VERSION}-1.\${arch}.rpm"
`,
      )
      chmodSync(rpmStub, 0o755)

      const res = spawnSync("bash", [BUILD_LINUX_PACKAGES, VERSION, dist, license], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, SOURCE_DATE_EPOCH: "1700000000" },
      })
      expect(res.status, res.stderr).toBe(0)

      for (const pkg of [
        `candle-${VERSION}-amd64.deb`,
        `candle-${VERSION}-arm64.deb`,
        `candle-${VERSION}-x86_64.rpm`,
        `candle-${VERSION}-aarch64.rpm`,
        `candle-${VERSION}-1-x86_64.pkg.tar.zst`,
        `candle-${VERSION}-1-aarch64.pkg.tar.zst`,
      ]) {
        expect(existsSync(join(dist, pkg))).toBe(true)
      }

      for (const arch of ["amd64", "arm64"]) {
        const control = readFileSync(join(capture, `control-${arch}`), "utf8")
        expect(control).toContain("Package: candle\n")
        expect(control).toContain(`Version: ${VERSION}\n`)
        expect(control).toContain(`Architecture: ${arch}\n`)
        expect(control).toContain("Recommends: libfido2-1\n")
      }

      for (const arch of ["x86_64", "aarch64"]) {
        const spec = readFileSync(join(capture, `spec-${arch}`), "utf8")
        expect(spec).toContain("%global debug_package %{nil}")
        expect(spec).toContain("%global __strip /bin/true")
        expect(spec).toContain("%global __os_install_post %{nil}")
        expect(spec).toContain("AutoReqProv:    no")
        expect(spec).toContain("Recommends:     libfido2")
        expect(spec).toContain("%attr(0755, root, root) /usr/bin/candle")
        expect(spec).toContain("%attr(0755, root, root) /usr/bin/candle-fido2")
        expect(spec).toContain("%license /usr/share/licenses/candle/LICENSE")
      }

      for (const [target, arch] of [
        ["linux-x64", "x86_64"],
        ["linux-arm64", "aarch64"],
      ] as const) {
        const pkgPath = join(dist, `candle-${VERSION}-1-${arch}.pkg.tar.zst`)
        const members = tarFromZst(pkgPath, ["-t"])
          .toString("utf8")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)

        // Metadata dotfiles must come before usr/ and carry no leading "./".
        expect(members.slice(0, 2)).toEqual([".PKGINFO", ".MTREE"])
        expect(members).toContain("usr/bin/candle")
        expect(members).toContain("usr/bin/candle-fido2")
        expect(members).toContain("usr/share/licenses/candle/LICENSE")

        const pkginfo = tarFromZst(pkgPath, ["-xO", ".PKGINFO"]).toString("utf8")
        expect(pkginfo).toContain("pkgname = candle\n")
        expect(pkginfo).toContain("pkgbase = candle\n")
        expect(pkginfo).toContain(`pkgver = ${VERSION}-1\n`)
        expect(pkginfo).toContain(`arch = ${arch}\n`)
        expect(pkginfo).toContain("license = MIT\n")
        expect(pkginfo).toContain("optdepend = libfido2: security key support\n")
        expect(pkginfo).toContain("builddate = 1700000000\n")

        const mtreeGz = tarFromZst(pkgPath, ["-xO", ".MTREE"])
        const mtree = gunzipSync(mtreeGz).toString("utf8")
        expect(mtree.startsWith("#mtree\n")).toBe(true)
        expect(mtree).toContain(
          `./.PKGINFO time=1700000000.0 size=${Buffer.byteLength(pkginfo)} sha256digest=${sha256Hex(pkginfo)}`,
        )
        const candleBody = contents[`candle-${target}`] ?? ""
        const fido2Body = contents[`candle-fido2-${target}`] ?? ""
        expect(candleBody.length).toBeGreaterThan(0)
        expect(fido2Body.length).toBeGreaterThan(0)
        expect(mtree).toContain(
          `./usr/bin/candle time=1700000000.0 mode=755 size=${Buffer.byteLength(candleBody)} sha256digest=${sha256Hex(candleBody)}`,
        )
        expect(mtree).toContain(
          `./usr/bin/candle-fido2 time=1700000000.0 mode=755 size=${Buffer.byteLength(fido2Body)} sha256digest=${sha256Hex(fido2Body)}`,
        )
        expect(mtree).toContain(
          `./usr/share/licenses/candle/LICENSE time=1700000000.0 mode=644 size=${Buffer.byteLength(licenseText)} sha256digest=${sha256Hex(licenseText)}`,
        )

        // Binaries must be preserved byte-for-byte (never stripped).
        expect(tarFromZst(pkgPath, ["-xO", "usr/bin/candle"]).toString("utf8")).toBe(candleBody)
        expect(tarFromZst(pkgPath, ["-xO", "usr/bin/candle-fido2"]).toString("utf8")).toBe(fido2Body)

        // When real pacman is available (Arch Linux), verify libalpm reads metadata and file list cleanly.
        if (Bun.which("pacman")) {
          const qip = spawnSync("pacman", ["-Qip", pkgPath], { encoding: "utf8" })
          expect(qip.status, qip.stderr).toBe(0)
          expect(qip.stdout).toContain(`Name            : candle`)
          expect(qip.stdout).toContain(`Version         : ${VERSION}-1`)
          expect(qip.stdout).toContain(`Architecture    : ${arch}`)
          expect(qip.stdout).toContain("libfido2: security key support")

          const qlp = spawnSync("pacman", ["-Qlp", pkgPath], { encoding: "utf8" })
          expect(qlp.status, qlp.stderr).toBe(0)
          expect(qlp.stdout).toContain("candle /usr/bin/candle\n")
          expect(qlp.stdout).toContain("candle /usr/bin/candle-fido2\n")
          expect(qlp.stdout).toContain("candle /usr/share/licenses/candle/LICENSE\n")
        }
      }
    })
  })
})

describe("publish-linux-repo.sh", () => {
  test("skips cleanly with exit 0 when PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is unset", () => {
    withTempDir("candle-repo-skip-", (dir) => {
      const env = { ...process.env }
      delete env.PKG_R2_BUCKET
      delete env.PKG_GPG_PRIVATE_KEY
      delete env.PKG_R2_ENDPOINT
      const res = spawnSync("bash", [PUBLISH_LINUX_REPO, VERSION, dir], { encoding: "utf8", env })
      expect(res.status, res.stderr).toBe(0)
      expect(res.stdout).toContain("skipping static APT/RPM/Arch repo publish")
    })
  })

  test("--stage-only stages APT/RPM/Arch pools, setup scripts, pacman DBs, and preserves pre-existing sibling products", () => {
    withTempDir("candle-repo-stage-", (dir) => {
      const dist = join(dir, "dist")
      const out = join(dir, "repo")
      mkdirSync(dist, { recursive: true })

      for (const pkg of [
        `candle-${VERSION}-amd64.deb`,
        `candle-${VERSION}-arm64.deb`,
        `candle-${VERSION}-x86_64.rpm`,
        `candle-${VERSION}-aarch64.rpm`,
      ]) {
        writeFileSync(join(dist, pkg), pkg)
      }
      for (const arch of ["x86_64", "aarch64"]) {
        makeArchPackage({
          outPath: join(dist, `candle-${VERSION}-1-${arch}.pkg.tar.zst`),
          pkgname: "candle",
          pkgver: `${VERSION}-1`,
          arch,
          pkgdesc: "Candle CLI: wallets, API keys and the MCP server from your terminal",
          files: {
            "usr/bin/candle": `#!/bin/sh\necho candle-${VERSION}-${arch}\n`,
            "usr/bin/candle-fido2": `#!/bin/sh\necho fido2-${VERSION}-${arch}\n`,
            "usr/share/licenses/candle/LICENSE": "MIT\n",
          },
          optdepends: ["libfido2: security key support"],
        })
      }

      // Pre-populate the staged repo with sibling products (candle-harness, candle-desktop) and an
      // older version of candle to verify the multi-package merge invariant.
      mkdirSync(join(out, "apt", "pool", "main", "c", "candle-harness"), { recursive: true })
      mkdirSync(join(out, "apt", "pool", "main", "c", "candle-desktop"), { recursive: true })
      mkdirSync(join(out, "rpm", "x86_64"), { recursive: true })
      mkdirSync(join(out, "rpm", "aarch64"), { recursive: true })
      mkdirSync(join(out, "arch", "x86_64"), { recursive: true })
      mkdirSync(join(out, "arch", "aarch64"), { recursive: true })

      writeFileSync(
        join(out, "apt", "pool", "main", "c", "candle-harness", "candle-harness-0.7.3-amd64.deb"),
        "harness-deb",
      )
      writeFileSync(
        join(out, "apt", "pool", "main", "c", "candle-desktop", "candle-desktop-0.1.5-amd64.deb"),
        "desktop-deb",
      )
      writeFileSync(join(out, "rpm", "x86_64", "candle-harness-0.7.3-x86_64.rpm"), "harness-rpm")
      writeFileSync(join(out, "rpm", "x86_64", "candle-desktop-0.1.5-x86_64.rpm"), "desktop-rpm")
      writeFileSync(join(out, "rpm", "aarch64", "candle-harness-0.7.3-aarch64.rpm"), "harness-arm64-rpm")

      // Older candle version in arch/x86_64 (should remain on disk, but DB must index newer VERSION).
      makeArchPackage({
        outPath: join(out, "arch", "x86_64", "candle-0.13.9-1-x86_64.pkg.tar.zst"),
        pkgname: "candle",
        pkgver: "0.13.9-1",
        arch: "x86_64",
        pkgdesc: "Older Candle CLI",
        files: { "usr/bin/candle": "old\n" },
      })
      // Sibling packages in arch/x86_64 and arch/aarch64 (must both be indexed in candle.db!).
      const harnessX64 = join(out, "arch", "x86_64", "candle-harness-0.7.3-1-x86_64.pkg.tar.zst")
      makeArchPackage({
        outPath: harnessX64,
        pkgname: "candle-harness",
        pkgver: "0.7.3-1",
        arch: "x86_64",
        pkgdesc: "Candle local agent harness",
        files: {
          "usr/bin/candle-harness": "#!/bin/sh\necho harness\n",
          "usr/share/licenses/candle-harness/LICENSE": "MIT\n",
        },
      })
      // Attach a fake binary signature to verify %PGPSIG% base64 encoding.
      const fakeSig = Buffer.from([0x89, 0x01, 0x02, 0x03, 0x04, 0x05])
      writeFileSync(`${harnessX64}.sig`, fakeSig)

      makeArchPackage({
        outPath: join(out, "arch", "x86_64", "candle-desktop-0.1.5-1-x86_64.pkg.tar.zst"),
        pkgname: "candle-desktop",
        pkgver: "0.1.5-1",
        arch: "x86_64",
        pkgdesc: "Candle Desktop",
        files: {
          "usr/bin/candle-desktop": "#!/bin/sh\necho desktop\n",
          "usr/share/applications/candle.desktop": "[Desktop Entry]\nName=Candle\n",
        },
        depends: ["webkit2gtk-4.1", "gtk3", "libayatana-appindicator"],
        optdepends: ["libsecret: OS keychain support"],
      })
      makeArchPackage({
        outPath: join(out, "arch", "aarch64", "candle-harness-0.7.3-1-aarch64.pkg.tar.zst"),
        pkgname: "candle-harness",
        pkgver: "0.7.3-1",
        arch: "aarch64",
        pkgdesc: "Candle local agent harness",
        files: { "usr/bin/candle-harness": "#!/bin/sh\necho harness-arm64\n" },
      })

      const res = spawnSync("bash", [PUBLISH_LINUX_REPO, VERSION, dist, "--stage-only", out], {
        encoding: "utf8",
      })
      expect(res.status, res.stderr).toBe(0)

      // New candle packages staged alongside preserved sibling packages in APT, RPM, and Arch.
      expect(existsSync(join(out, "apt", "pool", "main", "c", "candle", `candle-${VERSION}-amd64.deb`))).toBe(true)
      expect(existsSync(join(out, "apt", "pool", "main", "c", "candle", `candle-${VERSION}-arm64.deb`))).toBe(true)
      expect(
        existsSync(join(out, "apt", "pool", "main", "c", "candle-harness", "candle-harness-0.7.3-amd64.deb")),
      ).toBe(true)
      expect(
        existsSync(join(out, "apt", "pool", "main", "c", "candle-desktop", "candle-desktop-0.1.5-amd64.deb")),
      ).toBe(true)

      expect(existsSync(join(out, "rpm", "x86_64", `candle-${VERSION}-x86_64.rpm`))).toBe(true)
      expect(existsSync(join(out, "rpm", "aarch64", `candle-${VERSION}-aarch64.rpm`))).toBe(true)
      expect(existsSync(join(out, "rpm", "x86_64", "candle-harness-0.7.3-x86_64.rpm"))).toBe(true)
      expect(existsSync(join(out, "rpm", "x86_64", "candle-desktop-0.1.5-x86_64.rpm"))).toBe(true)
      expect(existsSync(join(out, "rpm", "aarch64", "candle-harness-0.7.3-aarch64.rpm"))).toBe(true)

      expect(existsSync(join(out, "arch", "x86_64", `candle-${VERSION}-1-x86_64.pkg.tar.zst`))).toBe(true)
      expect(existsSync(join(out, "arch", "x86_64", "candle-0.13.9-1-x86_64.pkg.tar.zst"))).toBe(true)
      expect(existsSync(join(out, "arch", "x86_64", "candle-harness-0.7.3-1-x86_64.pkg.tar.zst"))).toBe(true)
      expect(existsSync(join(out, "arch", "x86_64", "candle-desktop-0.1.5-1-x86_64.pkg.tar.zst"))).toBe(true)
      expect(existsSync(join(out, "arch", "aarch64", `candle-${VERSION}-1-aarch64.pkg.tar.zst`))).toBe(true)
      expect(existsSync(join(out, "arch", "aarch64", "candle-harness-0.7.3-1-aarch64.pkg.tar.zst"))).toBe(true)

      // Setup scripts and configs.
      const aptSetup = readFileSync(join(out, "apt", "setup.sh"), "utf8")
      expect(aptSetup).toContain("https://pkg.candle.tv/apt")
      expect(aptSetup).toContain("candle-archive-keyring.gpg")

      const rpmRepo = readFileSync(join(out, "rpm", "candle.repo"), "utf8")
      expect(rpmRepo).toContain("baseurl=https://pkg.candle.tv/rpm/$basearch")
      expect(rpmRepo).toContain("gpgcheck=1")
      expect(rpmRepo).toContain("repo_gpgcheck=1")

      const archSetup = readFileSync(join(out, "arch", "setup.sh"), "utf8")
      expect(archSetup).toContain("https://pkg.candle.tv/arch/candle-repo.asc")
      expect(archSetup).toContain("pacman-key --add")
      expect(archSetup).toContain("pacman-key --lsign-key")
      expect(archSetup).toContain("[candle]")
      expect(archSetup).toContain("SigLevel = Required DatabaseOptional")
      expect(archSetup).toContain("Server = https://pkg.candle.tv/arch/$arch")
      expect(archSetup).toContain("pacman -Sy")

      // Combined pacman DBs in x86_64 index all 3 products and pick the latest candle version.
      const x64Db = join(out, "arch", "x86_64", "candle.db.tar.gz")
      const x64DbCopy = join(out, "arch", "x86_64", "candle.db")
      const x64Files = join(out, "arch", "x86_64", "candle.files.tar.gz")
      const x64FilesCopy = join(out, "arch", "x86_64", "candle.files")
      expect(readFileSync(x64DbCopy)).toEqual(readFileSync(x64Db))
      expect(readFileSync(x64FilesCopy)).toEqual(readFileSync(x64Files))

      const x64DbEntries = listTarGz(x64Db)
      expect(x64DbEntries).toContain(`candle-${VERSION}-1/desc`)
      expect(x64DbEntries).not.toContain("candle-0.13.9-1/desc")
      expect(x64DbEntries).toContain("candle-harness-0.7.3-1/desc")
      expect(x64DbEntries).toContain("candle-desktop-0.1.5-1/desc")

      const candleDesc = readTarGzEntry(x64Db, `candle-${VERSION}-1/desc`)
      expect(candleDesc).toContain(`%FILENAME%\ncandle-${VERSION}-1-x86_64.pkg.tar.zst\n`)
      expect(candleDesc).toContain("%NAME%\ncandle\n")
      expect(candleDesc).toContain(`%VERSION%\n${VERSION}-1\n`)
      expect(candleDesc).toContain("%OPTDEPENDS%\nlibfido2: security key support\n")

      const harnessDesc = readTarGzEntry(x64Db, "candle-harness-0.7.3-1/desc")
      expect(harnessDesc).toContain(`%PGPSIG%\n${fakeSig.toString("base64")}\n`)

      const desktopDesc = readTarGzEntry(x64Db, "candle-desktop-0.1.5-1/desc")
      expect(desktopDesc).toContain("%DEPENDS%\nwebkit2gtk-4.1\ngtk3\nlibayatana-appindicator\n")
      expect(desktopDesc).toContain("%OPTDEPENDS%\nlibsecret: OS keychain support\n")

      const candleFiles = readTarGzEntry(x64Files, `candle-${VERSION}-1/files`)
      expect(candleFiles).toContain("%FILES%\n")
      expect(candleFiles).toContain("usr/bin/candle\n")
      expect(candleFiles).toContain("usr/bin/candle-fido2\n")
      expect(candleFiles).not.toContain(".PKGINFO")

      // Combined pacman DB in aarch64 indexes both candle and candle-harness.
      const arm64DbEntries = listTarGz(join(out, "arch", "aarch64", "candle.db.tar.gz"))
      expect(arm64DbEntries).toContain(`candle-${VERSION}-1/desc`)
      expect(arm64DbEntries).toContain("candle-harness-0.7.3-1/desc")
    })
  })
})

describe("release.yaml Linux packaging wiring", () => {
  test("builds .deb/.rpm/.pkg.tar.zst under expected-assets guard, attests them, and publishes R2 repo before AUR", () => {
    const workflow = readFileSync(RELEASE_WORKFLOW, "utf8")
    expect(workflow).toContain("scripts/release/build-linux-packages.sh")
    expect(workflow).toContain(`candle-\${VERSION}-amd64.deb`)
    expect(workflow).toContain(`candle-\${VERSION}-arm64.deb`)
    expect(workflow).toContain(`candle-\${VERSION}-x86_64.rpm`)
    expect(workflow).toContain(`candle-\${VERSION}-aarch64.rpm`)
    expect(workflow).toContain(`candle-\${VERSION}-1-x86_64.pkg.tar.zst`)
    expect(workflow).toContain(`candle-\${VERSION}-1-aarch64.pkg.tar.zst`)
    expect(workflow).toContain("packages/cli/dist-bin/candle-*.deb")
    expect(workflow).toContain("packages/cli/dist-bin/candle-*.rpm")
    expect(workflow).toContain("packages/cli/dist-bin/candle-*.pkg.tar.zst")
    expect(workflow).toContain("sudo apt-get update && sudo apt-get install -y rpm zstd")
    expect(workflow).toContain("scripts/release/write-aur-pkgbuild.sh")
    expect(workflow).toContain("AUR_SSH_PRIVATE_KEY is not set; skipping AUR publish")
    expect(workflow).toContain("scripts/release/publish-linux-repo.sh")
    expect(workflow).toContain(
      "PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is not set; skipping static APT/RPM/Arch repo publish",
    )

    // Static APT/RPM/Arch repo publish must run BEFORE AUR publish so an AUR outage cannot skip pkg.candle.tv.
    const repoStep = workflow.indexOf("Publish static APT, RPM, and Arch pacman repositories")
    const aurStep = workflow.indexOf("Publish AUR package")
    expect(repoStep).toBeGreaterThan(-1)
    expect(aurStep).toBeGreaterThan(-1)
    expect(repoStep).toBeLessThan(aurStep)
  })
})
