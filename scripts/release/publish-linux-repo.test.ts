/**
 * Verifies #4572 in `publish-linux-repo.sh` by running the real bash script against a mock `aws`
 * CLI (backed by a temp directory acting as R2) and stubbed packaging/signing binaries:
 *   1. Overrides AWS_REGION / AWS_DEFAULT_REGION (e.g. us-west-2 on AWS runners) to `auto`.
 *   2. Acquires `.locks/linux-repo-publish.lock` with `--if-none-match "*"` and retries while held.
 *   3. Reclaims a stale lock (acquiredAt older than TTL) and completes the publish.
 *   4. Releases the lock on EXIT only when the lock body still belongs to this run, preserving the
 *      script's non-zero exit code when a publish step fails.
 */
import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SCRIPT = join(import.meta.dir, "publish-linux-repo.sh")
const VERSION = "0.13.88"
const LOCK_KEY = ".locks/linux-repo-publish.lock"

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "candle-linux-repo-test-"))
  const dist = join(root, "dist")
  const bin = join(root, "bin")
  const bucketDir = join(root, "r2")
  const logFile = join(root, "aws.log")
  mkdirSync(dist, { recursive: true })
  mkdirSync(bin, { recursive: true })
  mkdirSync(bucketDir, { recursive: true })

  // Create dummy package files matching publish-linux-repo.sh's expected names.
  // Assemble names with join() rather than backtick literals starting with "candle-" so
  // scripts/check-agentic-skills.ts does not treat them as CLI invocations (see bump-tap.test.mjs).
  const pkgName = (...parts: string[]) => ["candle", VERSION, ...parts].join("-")
  for (const name of [pkgName("amd64.deb"), pkgName("arm64.deb"), pkgName("x86_64.rpm"), pkgName("aarch64.rpm")]) {
    writeFileSync(join(dist, name), "stub-package")
  }

  // Build valid minimal zstd-compressed Arch packages with .PKGINFO so build_pacman_db runs cleanly.
  for (const arch of ["x86_64", "aarch64"]) {
    const pkgDir = join(root, `arch-src-${arch}`)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, ".PKGINFO"),
      `pkgname = candle\npkgver = ${VERSION}-1\npkgdesc = Candle CLI\nsize = 1024\narch = ${arch}\n`,
    )
    const archOut = join(dist, pkgName("1", `${arch}.pkg.tar.zst`))
    const tarRes = spawnSync("bash", ["-c", `tar -C "${pkgDir}" -cf - .PKGINFO | zstd -q -o "${archOut}"`], {
      encoding: "utf8",
    })
    if (tarRes.status !== 0) throw new Error(`failed to create arch pkg: ${tarRes.stderr}`)
  }

  // Mock `aws` backed by local filesystem with atomic O_CREAT|O_EXCL for `--if-none-match "*"`.
  const awsScript = `#!/usr/bin/env python3
import json
import os
import shutil
import sys

bucket_dir = os.environ["MOCK_R2_DIR"]
log_file = os.environ["MOCK_AWS_LOG"]
fail_sync_upload = os.environ.get("MOCK_FAIL_UPLOAD", "") == "1"
swap_lock_owner = os.environ.get("MOCK_SWAP_LOCK_ON_UPLOAD", "")

with open(log_file, "a", encoding="utf-8") as lf:
    lf.write(json.dumps({
        "args": sys.argv[1:],
        "AWS_REGION": os.environ.get("AWS_REGION"),
        "AWS_DEFAULT_REGION": os.environ.get("AWS_DEFAULT_REGION"),
    }) + "\\n")

if os.environ.get("AWS_REGION") != "auto" or os.environ.get("AWS_DEFAULT_REGION") != "auto":
    sys.stderr.write(f"InvalidRegionName: got AWS_REGION={os.environ.get('AWS_REGION')} AWS_DEFAULT_REGION={os.environ.get('AWS_DEFAULT_REGION')}\\n")
    sys.exit(254)

args = sys.argv[1:]
if len(args) >= 2 and args[0] == "s3api":
    op = args[1]
    opts = {}
    i = 2
    positional = []
    while i < len(args):
        if args[i].startswith("--"):
            opts[args[i]] = args[i + 1]
            i += 2
        else:
            positional.append(args[i])
            i += 1
    key = opts.get("--key", "")
    obj_path = os.path.join(bucket_dir, key)
    os.makedirs(os.path.dirname(obj_path), exist_ok=True)

    if op == "put-object":
        body_path = opts["--body"]
        with open(body_path, "rb") as bf:
            payload = bf.read()
        if opts.get("--if-none-match") == "*":
            try:
                fd = os.open(obj_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
                with os.fdopen(fd, "wb") as out:
                    out.write(payload)
                print(json.dumps({"ETag": '"mock"'}))
                sys.exit(0)
            except FileExistsError:
                sys.stderr.write("An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold\\n")
                sys.exit(254)
        else:
            with open(obj_path, "wb") as out:
                out.write(payload)
            print(json.dumps({"ETag": '"mock"'}))
            sys.exit(0)

    if op == "get-object":
        out_path = positional[0]
        if not os.path.isfile(obj_path):
            sys.stderr.write("An error occurred (NoSuchKey) when calling the GetObject operation\\n")
            sys.exit(254)
        shutil.copyfile(obj_path, out_path)
        print(json.dumps({"LastModified": "2026-01-01T00:00:00+00:00"}))
        sys.exit(0)

    if op == "delete-object":
        if os.path.isfile(obj_path):
            os.remove(obj_path)
        print("{}")
        sys.exit(0)

if len(args) >= 4 and args[0] == "s3" and args[1] == "sync":
    src, dst = args[2], args[3]
    if dst.startswith("s3://"):
        if swap_lock_owner:
            lock_path = os.path.join(bucket_dir, "${LOCK_KEY}")
            with open(lock_path, "w", encoding="utf-8") as lf:
                json.dump({"owner": swap_lock_owner, "product": "candle-desktop", "version": "0.1.15", "acquiredAt": 9999999999}, lf)
        if fail_sync_upload:
            sys.stderr.write("simulated upload failure\\n")
            sys.exit(17)
    sys.exit(0)

sys.exit(0)
`
  const writeStub = (name: string, content: string) => {
    const p = join(bin, name)
    writeFileSync(p, content)
    chmodSync(p, 0o755)
  }

  writeStub("aws", awsScript)
  writeStub(
    "dpkg-scanpackages",
    `#!/usr/bin/env bash
cat <<'EOF'
Package: candle
Version: ${VERSION}
Architecture: amd64
Filename: pool/main/c/candle/candle-${VERSION}-amd64.deb

Package: candle
Version: ${VERSION}
Architecture: arm64
Filename: pool/main/c/candle/candle-${VERSION}-arm64.deb
EOF
`,
  )
  writeStub("apt-ftparchive", "#!/usr/bin/env bash\necho 'Origin: Candle'\n")
  writeStub(
    "createrepo_c",
    `#!/usr/bin/env bash
dir="\${!#}"
mkdir -p "\${dir}/repodata"
echo '<repomd/>' > "\${dir}/repodata/repomd.xml"
`,
  )
  writeStub("rpmsign", "#!/usr/bin/env bash\nexit 0\n")
  writeStub(
    "gpg",
    `#!/usr/bin/env bash
case "$*" in
  *"--list-secret-keys"*)
    echo "fpr:::::::::DEADBEEF1234567890:"
    ;;
  *"--export"*)
    echo "PUBKEY"
    ;;
  *"--output"*)
    out=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--output" ]; then out="$arg"; fi
      prev="$arg"
    done
    printf 'SIGDATA' > "$out"
    ;;
esac
exit 0
`,
  )

  return {
    root,
    dist,
    bin,
    bucketDir,
    logFile,
    lockPath: join(bucketDir, LOCK_KEY),
    env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
      return {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        AWS_REGION: "us-west-2",
        AWS_DEFAULT_REGION: "us-west-2",
        PKG_R2_BUCKET: "candle-pkg-test",
        PKG_R2_ENDPOINT: "https://r2.example.invalid",
        PKG_GPG_PRIVATE_KEY: "-----BEGIN PGP PRIVATE KEY BLOCK-----\nfake\n-----END PGP PRIVATE KEY BLOCK-----",
        PKG_R2_LOCK_POLL_S: "0.05",
        PKG_R2_LOCK_JITTER_MAX_S: "0",
        PKG_R2_LOCK_TIMEOUT_S: "5",
        PKG_R2_LOCK_TTL_S: "900",
        MOCK_R2_DIR: bucketDir,
        MOCK_AWS_LOG: logFile,
        ...extra,
      }
    },
    readAwsLog() {
      if (!existsSync(logFile)) return [] as { args: string[]; AWS_REGION: string; AWS_DEFAULT_REGION: string }[]
      return readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

describe("publish-linux-repo.sh (#4572)", () => {
  test("overrides AWS_REGION=us-west-2 to auto, acquires R2 lock with --if-none-match *, and releases on exit", () => {
    const fx = makeFixture()
    try {
      const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env(), encoding: "utf8" })
      expect(res.status).toBe(0)
      const calls = fx.readAwsLog()
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) {
        expect(call.AWS_REGION).toBe("auto")
        expect(call.AWS_DEFAULT_REGION).toBe("auto")
      }
      const putCall = calls.find((c) => c.args[0] === "s3api" && c.args[1] === "put-object")
      expect(putCall?.args).toContain("--if-none-match")
      expect(putCall?.args).toContain("*")
      expect(putCall?.args).toContain(LOCK_KEY)
      const delCall = calls.find((c) => c.args[0] === "s3api" && c.args[1] === "delete-object")
      expect(delCall?.args).toContain(LOCK_KEY)
      expect(existsSync(fx.lockPath)).toBe(false)
    } finally {
      fx.cleanup()
    }
  })

  test("waits on active lock contention and acquires once the holder releases", async () => {
    const fx = makeFixture()
    try {
      mkdirSync(join(fx.bucketDir, ".locks"), { recursive: true })
      writeFileSync(
        fx.lockPath,
        JSON.stringify({
          owner: "candle-desktop-0.1.14-run1-999-1",
          product: "candle-desktop",
          version: "0.1.14",
          acquiredAt: Math.floor(Date.now() / 1000),
        }),
      )

      const child = spawn("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env() })
      let stderr = ""
      child.stderr.on("data", (d) => {
        stderr += String(d)
      })
      // Release the competing lock after 200ms so the publisher retries and wins.
      setTimeout(() => {
        rmSync(fx.lockPath, { force: true })
      }, 200)

      const code = await new Promise<number | null>((resolve) => child.on("close", resolve))
      expect(code).toBe(0)
      expect(stderr).toContain("waiting for R2 publish lock held by candle-desktop-0.1.14-run1-999-1")
      expect(existsSync(fx.lockPath)).toBe(false)
    } finally {
      fx.cleanup()
    }
  })

  test("takes over a stale lock whose acquiredAt exceeds TTL and completes publish", () => {
    const fx = makeFixture()
    try {
      mkdirSync(join(fx.bucketDir, ".locks"), { recursive: true })
      writeFileSync(
        fx.lockPath,
        JSON.stringify({
          owner: "candle-harness-0.5.0-stale-1-1",
          product: "candle-harness",
          version: "0.5.0",
          acquiredAt: Math.floor(Date.now() / 1000) - 1200,
        }),
      )

      const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env(), encoding: "utf8" })
      expect(res.status).toBe(0)
      expect(res.stderr).toContain("removing stale R2 publish lock held by candle-harness-0.5.0-stale-1-1")
      expect(existsSync(fx.lockPath)).toBe(false)
    } finally {
      fx.cleanup()
    }
  })

  test("on EXIT, preserves failure exit code and does not delete a lock now owned by another run", () => {
    const fx = makeFixture()
    try {
      // Case 1: upload fails while we still own the lock -> lock IS deleted and exit code 17 is preserved.
      const resOwned = spawnSync("bash", [SCRIPT, VERSION, fx.dist], {
        env: fx.env({ MOCK_FAIL_UPLOAD: "1" }),
        encoding: "utf8",
      })
      expect(resOwned.status).toBe(17)
      expect(existsSync(fx.lockPath)).toBe(false)

      // Case 2: another run took over the lock before EXIT -> our trap must NOT delete their lock.
      const resTaken = spawnSync("bash", [SCRIPT, VERSION, fx.dist], {
        env: fx.env({ MOCK_FAIL_UPLOAD: "1", MOCK_SWAP_LOCK_ON_UPLOAD: "candle-desktop-0.1.15-other" }),
        encoding: "utf8",
      })
      expect(resTaken.status).toBe(17)
      expect(existsSync(fx.lockPath)).toBe(true)
      const remaining = JSON.parse(readFileSync(fx.lockPath, "utf8")) as { owner: string }
      expect(remaining.owner).toBe("candle-desktop-0.1.15-other")
    } finally {
      fx.cleanup()
    }
  })
})
