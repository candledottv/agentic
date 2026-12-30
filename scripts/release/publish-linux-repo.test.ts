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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"

const SCRIPT = join(import.meta.dir, "publish-linux-repo.sh")
const VERSION = "0.13.88"
const LOCK_KEY = ".locks/linux-repo-publish.lock"
/** Stands in for mergerepo_c: the repositories' primary packages, the first of each location kept. */
const MERGEREPO_STUB = String.raw`#!/usr/bin/env python3
import gzip, os, re, sys
args = sys.argv[1:]
repos = [args[i + 1].removeprefix("file://") for i, a in enumerate(args) if a == "--repo"]
out = args[args.index("--outputdir") + 1]
seen, blocks = set(), []
for repo in repos:
    repomd = open(os.path.join(repo, "repodata", "repomd.xml")).read()
    href = re.search(r'href="(repodata/[^"]*primary[^"]*)"', repomd).group(1)
    for block in re.findall(r'<package type="rpm">.*?</package>', gzip.decompress(open(os.path.join(repo, href), "rb").read()).decode(), re.S):
        loc = re.search(r'<location href="([^"]+)"', block).group(1)
        if loc in seen or (os.environ.get("MOCK_MERGE_DROPS") and os.environ["MOCK_MERGE_DROPS"] in loc):
            continue
        seen.add(loc)
        blocks.append(block)
os.makedirs(os.path.join(out, "repodata"))
primary = '<metadata xmlns="http://linux.duke.edu/metadata/common">' + "".join(blocks) + "</metadata>"
open(os.path.join(out, "repodata", "merged-primary.xml.gz"), "wb").write(gzip.compress(primary.encode(), mtime=0))
open(os.path.join(out, "repodata", "repomd.xml"), "w").write('<repomd xmlns="http://linux.duke.edu/metadata/repo"><data type="primary"><location href="repodata/merged-primary.xml.gz"/></data></repomd>')
`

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
import fnmatch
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

    if op == "list-objects-v2":
        if os.environ.get("MOCK_FAIL_LIST") == "1":
            sys.stderr.write("An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied\\n")
            sys.exit(254)
        held = []
        for here, _, names in os.walk(bucket_dir):
            for name in names:
                k = os.path.relpath(os.path.join(here, name), bucket_dir)
                if k.startswith(opts["--prefix"]):
                    held.append({"Key": k, "Size": os.path.getsize(os.path.join(here, name))})
        print(json.dumps({"Contents": sorted(held, key=lambda o: o["Key"])} if held else {}))
        sys.exit(0)

    if op == "get-object":
        out_path = positional[0]
        if os.environ.get("MOCK_FAIL_GET_KEY") == key:
            sys.stderr.write("An error occurred (AccessDenied) when calling the GetObject operation: Access Denied\\n")
            sys.exit(254)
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
        to = dst.split("/", 3)[3]
        filters = [(a, args[i + 1]) for i, a in enumerate(args) if a in ("--exclude", "--include")]
        with open(os.environ["MOCK_UPLOADED"], "a", encoding="utf-8") as sent:
            for here, dirs, names in os.walk(src):
                dirs.sort()
                for name in sorted(names):
                    rel = os.path.relpath(os.path.join(here, name), src)
                    keep = True
                    for kind, pattern in filters:
                        if fnmatch.fnmatchcase(rel, pattern):
                            keep = kind == "--include"
                    if keep:
                        os.makedirs(os.path.dirname(os.path.join(bucket_dir, to + rel)), exist_ok=True)
                        shutil.copyfile(os.path.join(here, name), os.path.join(bucket_dir, to + rel))
                        sent.write(to + rel + "\\n")
    sys.exit(0)

sys.exit(0)
`
  const writeStub = (name: string, content: string) => {
    const p = join(bin, name)
    writeFileSync(p, content)
    chmodSync(p, 0o755)
  }

  writeStub("aws", awsScript)
  // Each stub indexes every package in the pool, as the real tools do.
  writeStub(
    "dpkg-scanpackages",
    `#!/usr/bin/env bash
find "\${!#}" -name '*.deb' | LC_ALL=C sort | while read -r f; do
  case "$f" in *amd64.deb) arch=amd64 ;; *arm64.deb) arch=arm64 ;; *) arch=all ;; esac
  printf 'Package: candle\\nVersion: ${VERSION}\\nArchitecture: %s\\nFilename: %s\\nSize: %s\\n\\n' "$arch" "$f" "$(wc -c < "$f" | tr -d ' ')"
done
`,
  )
  writeStub("apt-ftparchive", "#!/usr/bin/env bash\necho 'Origin: Candle'\n")
  writeStub(
    "createrepo_c",
    `#!/usr/bin/env bash
dir="\${!#}"
mkdir -p "\${dir}/repodata"
{
  printf '<metadata xmlns="http://linux.duke.edu/metadata/common">\\n'
  for f in "\${dir}"/*.rpm; do [ -f "$f" ] && printf '<package type="rpm"><location href="%s"/><size package="%s"/></package>\\n' "$(basename "$f")" "$(wc -c < "$f" | tr -d ' ')"; done
  printf '</metadata>\\n'
} | gzip -n > "\${dir}/repodata/primary.xml.gz"
printf '<repomd xmlns="http://linux.duke.edu/metadata/repo">\\n  <data type="primary">\\n    <location href="repodata/primary.xml.gz"/>\\n  </data>\\n</repomd>\\n' > "\${dir}/repodata/repomd.xml"
`,
  )
  writeStub("mergerepo_c", MERGEREPO_STUB)
  // rpmsign as RPM 6 has it (offering --rpmv4) when MOCK_RPMSIGN_RPMV4=1, else as rpm 4.x has it.
  writeStub(
    "rpmsign",
    `#!/usr/bin/env bash
if [ "$1" = --help ]; then
  echo "      --addsign                    sign package(s)"
  if [ "\${MOCK_RPMSIGN_RPMV4:-}" = 1 ]; then echo "      --rpmv4                      request legacy rpm v4 header signatures on v6 packages"; fi
  exit 0
fi
printf '%s\\n' "$*" >> "\${MOCK_RPMSIGN_LOG:-/dev/null}"
`,
  )
  // rpm -qp answers the RSAHEADER and DSAHEADER lines: a v4 EdDSA signature by the stub key, or MOCK_RPM_V4_SIG's.
  writeStub(
    "rpm",
    `#!/usr/bin/env bash
case "\${MOCK_RPM_V4_SIG:-ours}" in
  ours) printf '(none)\\nEdDSA/SHA256, Wed Dec 30 12:00:00 2026, Key ID adbeef1234567890\\n' ;;
  other) printf '(none)\\nEdDSA/SHA256, Wed Dec 30 12:00:00 2026, Key ID 1111222233334444\\n' ;;
  none) printf '(none)\\n(none)\\n' ;;
esac
`,
  )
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
        MOCK_UPLOADED: join(root, "uploaded.txt"),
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
    uploaded(): string[] {
      const sent = join(root, "uploaded.txt")
      return existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n") : []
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

describe("publish-linux-repo.sh signs each rpm so rpm 4.x reads the signature", () => {
  test("an RPM 6 rpmsign is asked for the v4 header signature too; an rpm 4.x one, which has no --rpmv4, is not", () => {
    for (const rpmv4 of ["1", ""]) {
      const fx = makeFixture()
      try {
        const log = join(fx.root, "rpmsign.log")
        const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], {
          env: fx.env({ MOCK_RPMSIGN_RPMV4: rpmv4, MOCK_RPMSIGN_LOG: log }),
          encoding: "utf8",
        })
        expect(res.status).toBe(0)
        const signs = readFileSync(log, "utf8").trim().split("\n")
        expect(signs).toHaveLength(2)
        for (const call of signs) {
          expect(call).toContain("--addsign")
          expect(call.split(" ").includes("--rpmv4")).toBe(rpmv4 === "1")
        }
      } finally {
        fx.cleanup()
      }
    }
  })

  test("an rpm with no v4 header signature by the release key stops the publish before anything is uploaded", () => {
    for (const sig of ["none", "other"]) {
      const fx = makeFixture()
      try {
        const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], {
          env: fx.env({ MOCK_RPMSIGN_RPMV4: "1", MOCK_RPM_V4_SIG: sig }),
          encoding: "utf8",
        })
        expect(res.status).toBe(1)
        expect(res.stderr).toContain(
          "-x86_64.rpm has no header signature by DEADBEEF1234567890 that rpm 4.x can read; nothing was uploaded",
        )
        expect(fx.uploaded()).toEqual([])
        expect(existsSync(fx.lockPath)).toBe(false)
      } finally {
        fx.cleanup()
      }
    }
  })
})

describe("publish-linux-repo.sh adds this release to the live indexes", () => {
  const DEB = "pool/main/c/candle-harness/candle-harness_0.7.11_amd64.deb"
  const RPM = "candle-harness-0.7.11-1.x86_64.rpm"
  const PKG = "candle-harness-0.7.11-1-x86_64.pkg.tar.zst"
  const SIBLING = ["candle", "harness"].join("-")

  /**
   * What the bucket holds of a sibling product, candle-harness 0.7.11's .deb, .rpm and pacman package, with live
   * indexes listing each at its size; and in each pacman database any further entries given.
   */
  function seedLiveRepo(
    bucketDir: string,
    root: string,
    pacman: { arch: "x86_64" | "aarch64"; name: string; version: string }[] = [],
  ): void {
    mkdirSync(join(bucketDir, "apt", "pool", "main", "c", "candle-harness"), { recursive: true })
    writeFileSync(join(bucketDir, "apt", DEB), "harness-deb")
    mkdirSync(join(bucketDir, "apt", "dists", "stable", "main", "binary-amd64"), { recursive: true })
    writeFileSync(
      join(bucketDir, "apt", "dists", "stable", "main", "binary-amd64", "Packages"),
      `Package: ${SIBLING}\nVersion: 0.7.11\nArchitecture: amd64\nFilename: ${DEB}\nSize: 11\n\n`,
    )
    mkdirSync(join(bucketDir, "rpm", "x86_64", "repodata"), { recursive: true })
    writeFileSync(join(bucketDir, "rpm", "x86_64", RPM), "harness-rpm")
    writeFileSync(
      join(bucketDir, "rpm", "x86_64", "repodata", "abc-primary.xml.gz"),
      gzipSync(
        `<metadata xmlns="http://linux.duke.edu/metadata/common"><package type="rpm"><location href="${RPM}"/><size package="11"/></package></metadata>\n`,
      ),
    )
    writeFileSync(
      join(bucketDir, "rpm", "x86_64", "repodata", "repomd.xml"),
      '<repomd xmlns="http://linux.duke.edu/metadata/repo">\n  <data type="primary">\n    <location href="repodata/abc-primary.xml.gz"/>\n  </data>\n</repomd>\n',
    )
    for (const arch of ["x86_64", "aarch64"] as const) {
      const entries = [
        ...(arch === "x86_64" ? [{ arch, name: SIBLING, version: "0.7.11" }] : []),
        ...pacman.filter((p) => p.arch === arch),
      ]
      if (entries.length === 0) continue
      mkdirSync(join(bucketDir, "arch", arch), { recursive: true })
      const db = join(root, `live-db-${arch}`)
      for (const entry of entries) {
        const folder = [entry.name, entry.version, "1"].join("-")
        const file = [folder, arch].join("-") + ".pkg.tar.zst"
        const src = join(root, "pkg-src", folder)
        mkdirSync(src, { recursive: true })
        writeFileSync(
          join(src, ".PKGINFO"),
          "pkgname = " + entry.name + "\npkgver = " + entry.version + "-1\narch = " + arch + "\n",
        )
        const made = spawnSync("bash", [
          "-c",
          'tar -C "$1" -cf - .PKGINFO | zstd -q -o "$2"',
          "_",
          src,
          join(bucketDir, "arch", arch, file),
        ])
        expect(made.status).toBe(0)
        writeFileSync(join(bucketDir, "arch", arch, file + ".sig"), "sig")
        mkdirSync(join(db, folder), { recursive: true })
        writeFileSync(
          join(db, folder, "desc"),
          "%FILENAME%\n" +
            file +
            "\n\n%NAME%\n" +
            entry.name +
            "\n\n%VERSION%\n" +
            entry.version +
            "-1\n\n%CSIZE%\n" +
            String(statSync(join(bucketDir, "arch", arch, file)).size) +
            "\n\n",
        )
      }
      for (const kind of ["candle.db", "candle.files"]) {
        const folders = entries.map((e) => [e.name, e.version, "1"].join("-"))
        expect(spawnSync("tar", ["-czf", join(bucketDir, "arch", arch, kind), "-C", db, ...folders]).status).toBe(0)
      }
    }
  }

  const uploads = (calls: { args: string[] }[]) =>
    calls.filter((c) => c.args[0] === "s3" && c.args[1] === "sync" && String(c.args[3]).startsWith("s3://"))
  const dbFolders = (path: string) =>
    spawnSync("tar", ["-tzf", path], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((l) => l.endsWith("/desc"))
      .map((l) => l.slice(0, -"/desc".length))
  const isIndex = (key: string) => /\/dists\/|\/repodata\/|\/candle\.(db|files)/.test(key)
  const isSignedIndex = (key: string) => /Release|repomd\.xml|\/candle\.(db|files)/.test(key)
  const mine = (...parts: string[]) => ["candle", VERSION, ...parts].join("-")

  test("adds this release to the live indexes without downloading a package, uploading packages before the indexes that list them", () => {
    const fx = makeFixture()
    try {
      seedLiveRepo(fx.bucketDir, fx.root)
      const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env(), encoding: "utf8" })
      expect(res.stderr).not.toContain("nothing was uploaded")
      expect(res.status).toBe(0)
      expect(res.stdout).toContain("every live entry is listed again: 3 apt, 3 rpm, 3 pacman")
      expect(fx.readAwsLog().filter((c) => c.args[1] === "sync" && String(c.args[2]).startsWith("s3://"))).toEqual([])

      const packages = readFileSync(
        join(fx.bucketDir, "apt", "dists", "stable", "main", "binary-amd64", "Packages"),
        "utf8",
      )
      expect(packages).toContain("Filename: " + DEB + "\nSize: 11")
      expect(packages).toContain(mine("amd64.deb"))
      const repomd = readFileSync(join(fx.bucketDir, "rpm", "x86_64", "repodata", "repomd.xml"), "utf8")
      const href = /href="(repodata\/[^"]*primary[^"]*)"/.exec(repomd)?.[1] ?? ""
      const primary = gunzipSync(readFileSync(join(fx.bucketDir, "rpm", "x86_64", href))).toString()
      expect(primary).toContain('<location href="' + RPM + '"/><size package="11"/>')
      expect(primary).toContain(mine("x86_64.rpm"))
      expect(dbFolders(join(fx.bucketDir, "arch", "x86_64", "candle.db"))).toEqual([
        mine("1"),
        [SIBLING, "0.7.11", "1"].join("-"),
      ])

      const uploaded = fx.uploaded()
      expect(uploaded.filter((k) => k.startsWith("apt/dists/") && k.endsWith(".gz"))).toEqual([])
      expect(uploaded).not.toContain("apt/" + DEB)
      expect(uploaded.findIndex(isIndex)).toBeGreaterThan(uploaded.findLastIndex((k) => !isIndex(k)))
      expect(uploaded.findIndex(isSignedIndex)).toBeGreaterThan(
        uploaded.findLastIndex((k) => isIndex(k) && !isSignedIndex(k)),
      )
      expect(existsSync(fx.lockPath)).toBe(false)
    } finally {
      fx.cleanup()
    }
  })

  test("pacman keeps each name's newest version: an older live entry gives way, a newer one stays", () => {
    const fx = makeFixture()
    try {
      seedLiveRepo(fx.bucketDir, fx.root, [
        { arch: "x86_64", name: "candle", version: "0.13.80" },
        { arch: "aarch64", name: "candle", version: "0.13.99" },
      ])
      const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env(), encoding: "utf8" })
      expect(res.stderr).toBe("")
      expect(res.status).toBe(0)
      expect(res.stdout).toContain("the live candle.db has candle 0.13.99-1, newer than " + VERSION + "-1; it stays")
      expect(dbFolders(join(fx.bucketDir, "arch", "x86_64", "candle.db"))).toEqual([
        mine("1"),
        [SIBLING, "0.7.11", "1"].join("-"),
      ])
      expect(dbFolders(join(fx.bucketDir, "arch", "aarch64", "candle.db"))).toEqual(["candle-0.13.99-1"])
      expect(dbFolders(join(fx.bucketDir, "arch", "aarch64", "candle.files"))).toEqual(["candle-0.13.99-1"])
    } finally {
      fx.cleanup()
    }
  })

  test("a live index or a listing of the bucket that can't be read stops the publish before anything is uploaded", () => {
    for (const [extra, said] of [
      [
        { MOCK_FAIL_GET_KEY: "rpm/x86_64/repodata/repomd.xml" },
        "couldn't read the live rpm/x86_64/repodata/repomd.xml; nothing was uploaded",
      ],
      [{ MOCK_FAIL_LIST: "1" }, "ListObjectsV2 operation: Access Denied"],
    ] as const) {
      const fx = makeFixture()
      try {
        seedLiveRepo(fx.bucketDir, fx.root)
        const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env(extra), encoding: "utf8" })
        expect(res.status).not.toBe(0)
        expect(res.stderr).toContain(said)
        expect(uploads(fx.readAwsLog())).toEqual([])
        expect(existsSync(fx.lockPath)).toBe(false)
      } finally {
        fx.cleanup()
      }
    }
  })

  test("a package the indexes list that isn't in the bucket at its listed size stops the publish before anything is uploaded", () => {
    for (const [change, said] of [
      [(b: string) => rmSync(join(b, "apt", DEB)), "not in the bucket: apt/" + DEB],
      [
        (b: string) => writeFileSync(join(b, "rpm", "x86_64", RPM), "rpm"),
        "wrong size in the bucket: rpm/x86_64/" + RPM + " (its index says 11, the bucket holds 3)",
      ],
      [
        (b: string) => rmSync(join(b, "arch", "x86_64", PKG + ".sig")),
        "not in the bucket: arch/x86_64/" + PKG + ".sig",
      ],
    ] as const) {
      const fx = makeFixture()
      try {
        seedLiveRepo(fx.bucketDir, fx.root)
        change(fx.bucketDir)
        const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], { env: fx.env(), encoding: "utf8" })
        expect(res.status).toBe(1)
        expect(res.stderr).toContain(said)
        expect(res.stderr).toContain("nothing was uploaded")
        expect(uploads(fx.readAwsLog())).toEqual([])
        expect(existsSync(fx.lockPath)).toBe(false)
      } finally {
        fx.cleanup()
      }
    }
  })

  test("a merge that leaves out a live entry stops the publish before anything is uploaded", () => {
    const fx = makeFixture()
    try {
      seedLiveRepo(fx.bucketDir, fx.root)
      const res = spawnSync("bash", [SCRIPT, VERSION, fx.dist], {
        env: fx.env({ MOCK_MERGE_DROPS: "harness-0.7.11" }),
        encoding: "utf8",
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain("not listed again: rpm x86_64: " + RPM)
      expect(uploads(fx.readAwsLog())).toEqual([])
    } finally {
      fx.cleanup()
    }
  })
})
