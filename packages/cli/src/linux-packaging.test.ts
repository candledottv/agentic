/**
 * Tests for Linux native packaging scripts and release.yaml wiring:
 * - build-linux-packages.sh (.deb amd64/arm64 + .rpm x86_64/aarch64 layout, metadata, no-strip)
 * - write-aur-pkgbuild.sh (PKGBUILD + .SRCINFO for candle-bin, checksum validation, makepkg parity)
 * - publish-linux-repo.sh (secret guard + local APT/RPM repo staging)
 * - release.yaml (expected-assets guard, provenance, and guarded AUR/R2 publish steps)
 */
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPO_ROOT = join(import.meta.dir, "..", "..", "..")
const RELEASE_SCRIPTS = join(REPO_ROOT, "distribution", "agentic", "scripts", "release")
const RELEASE_WORKFLOW = join(REPO_ROOT, "distribution", "agentic", ".github", "workflows", "release.yaml")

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
  test("stages /usr/bin/candle, /usr/bin/candle-fido2, LICENSE, libfido2 Recommends, and no-strip RPM spec", () => {
    withTempDir("candle-pkg-", (dir) => {
      const dist = join(dir, "dist")
      const stubs = join(dir, "stubs")
      const capture = join(dir, "capture")
      mkdirSync(dist, { recursive: true })
      mkdirSync(stubs, { recursive: true })
      mkdirSync(capture, { recursive: true })

      for (const name of [
        "candle-linux-x64",
        "candle-fido2-linux-x64",
        "candle-linux-arm64",
        "candle-fido2-linux-arm64",
      ]) {
        const p = join(dist, name)
        writeFileSync(p, `#!/bin/sh\necho ${name}\n`)
        chmodSync(p, 0o755)
      }
      const license = join(dir, "LICENSE")
      writeFileSync(license, "MIT License\n")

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
        env: { ...process.env, PATH: `${stubs}:${process.env.PATH}` },
      })
      expect(res.status, res.stderr).toBe(0)

      for (const pkg of [
        `candle-${VERSION}-amd64.deb`,
        `candle-${VERSION}-arm64.deb`,
        `candle-${VERSION}-x86_64.rpm`,
        `candle-${VERSION}-aarch64.rpm`,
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
      expect(res.stdout).toContain("skipping static APT/RPM repo publish")
    })
  })

  test("--stage-only lays out APT/RPM pools, setup scripts, and candle.repo for pkg.candle.tv", () => {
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

      const res = spawnSync("bash", [PUBLISH_LINUX_REPO, VERSION, dist, "--stage-only", out], {
        encoding: "utf8",
      })
      expect(res.status, res.stderr).toBe(0)

      expect(existsSync(join(out, "apt", "pool", "main", "c", "candle", `candle-${VERSION}-amd64.deb`))).toBe(true)
      expect(existsSync(join(out, "apt", "pool", "main", "c", "candle", `candle-${VERSION}-arm64.deb`))).toBe(true)
      expect(existsSync(join(out, "rpm", "x86_64", `candle-${VERSION}-x86_64.rpm`))).toBe(true)
      expect(existsSync(join(out, "rpm", "aarch64", `candle-${VERSION}-aarch64.rpm`))).toBe(true)

      const aptSetup = readFileSync(join(out, "apt", "setup.sh"), "utf8")
      expect(aptSetup).toContain("https://pkg.candle.tv/apt")
      expect(aptSetup).toContain("candle-archive-keyring.gpg")

      const rpmRepo = readFileSync(join(out, "rpm", "candle.repo"), "utf8")
      expect(rpmRepo).toContain("baseurl=https://pkg.candle.tv/rpm/$basearch")
      expect(rpmRepo).toContain("gpgcheck=1")
      expect(rpmRepo).toContain("repo_gpgcheck=1")
    })
  })
})

describe("release.yaml Linux packaging wiring", () => {
  test("builds .deb/.rpm under the expected-assets guard, attests them, and guards AUR + R2 publish steps", () => {
    const workflow = readFileSync(RELEASE_WORKFLOW, "utf8")
    expect(workflow).toContain("scripts/release/build-linux-packages.sh")
    expect(workflow).toContain(`candle-\${VERSION}-amd64.deb`)
    expect(workflow).toContain(`candle-\${VERSION}-arm64.deb`)
    expect(workflow).toContain(`candle-\${VERSION}-x86_64.rpm`)
    expect(workflow).toContain(`candle-\${VERSION}-aarch64.rpm`)
    expect(workflow).toContain("packages/cli/dist-bin/candle-*.deb")
    expect(workflow).toContain("packages/cli/dist-bin/candle-*.rpm")
    expect(workflow).toContain("scripts/release/write-aur-pkgbuild.sh")
    expect(workflow).toContain("AUR_SSH_PRIVATE_KEY is not set; skipping AUR publish")
    expect(workflow).toContain("scripts/release/publish-linux-repo.sh")
    expect(workflow).toContain("PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is not set; skipping static APT/RPM repo publish")
  })
})
