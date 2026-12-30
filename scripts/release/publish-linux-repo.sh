#!/usr/bin/env bash
# Builds and publishes the static APT (.deb), RPM (.rpm), and Arch Linux pacman (.pkg.tar.zst)
# repositories for https://pkg.candle.tv on Cloudflare R2. Run by release.yaml after the GitHub
# Release exists:
#   scripts/release/publish-linux-repo.sh <version> <dist dir> [--stage-only <output dir>]
#
# Guarded cleanly when PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is unset (exits 0 with a notice), so
# releases never fail before R2 and GPG secrets are provisioned. When --stage-only <output dir> is
# passed, stages the packages, setup scripts, and unsigned Arch pacman DBs locally without touching
# R2 or GPG (for tests and local inspection).
#
# Multi-package merge invariant: all Candle products (candle, candle-harness, candle-desktop) share
# the same R2 bucket (apt/, rpm/, arch/). This script adds this release's packages to the live
# indexes instead of rebuilding them, so publishing one product never wipes another.
set -euo pipefail
# Cloudflare R2 rejects AWS runner default regions (e.g. us-west-2) with InvalidRegionName (#4572).
export AWS_REGION=auto AWS_DEFAULT_REGION=auto

if [ "$#" -lt 2 ]; then
  echo "usage: publish-linux-repo.sh <version> <dist dir> [--stage-only <output dir>]" >&2
  exit 2
fi

version="$1"
dist="$2"
shift 2

stage_only=0
stage_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --stage-only)
      [ "$#" -ge 2 ] || { echo "publish-linux-repo.sh: --stage-only requires an output dir" >&2; exit 2; }
      stage_only=1
      stage_dir="$2"
      shift 2
      ;;
    *)
      echo "publish-linux-repo.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' <<<"$version" \
  || { echo "publish-linux-repo.sh: version must be X.Y.Z, got '${version}'" >&2; exit 1; }
[ -d "$dist" ] || { echo "publish-linux-repo.sh: dist dir not found: ${dist}" >&2; exit 1; }

if [ "$stage_only" -eq 0 ]; then
  if [ -z "${PKG_R2_BUCKET:-}" ] || [ -z "${PKG_GPG_PRIVATE_KEY:-}" ]; then
    echo "publish-linux-repo.sh: PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is not set; skipping static APT/RPM/Arch repo publish"
    exit 0
  fi
  if [ -z "${PKG_R2_ENDPOINT:-}" ]; then
    echo "publish-linux-repo.sh: PKG_R2_ENDPOINT is required when PKG_R2_BUCKET is set" >&2
    exit 1
  fi
fi

deb_amd64="${dist}/candle-${version}-amd64.deb"
deb_arm64="${dist}/candle-${version}-arm64.deb"
rpm_x64="${dist}/candle-${version}-x86_64.rpm"
rpm_arm64="${dist}/candle-${version}-aarch64.rpm"
arch_x64="${dist}/candle-${version}-1-x86_64.pkg.tar.zst"
arch_arm64="${dist}/candle-${version}-1-aarch64.pkg.tar.zst"

for pkg in "$deb_amd64" "$deb_arm64" "$rpm_x64" "$rpm_arm64" "$arch_x64" "$arch_arm64"; do
  [ -f "$pkg" ] || { echo "publish-linux-repo.sh: missing package ${pkg}" >&2; exit 1; }
done

pkg_base_url="${PKG_BASE_URL:-https://pkg.candle.tv}"

work="$(mktemp -d)"
gnupg_home=""
lock_key=".locks/linux-repo-publish.lock"
lock_id=""
lock_acquired=0

release_r2_lock() {
  if [ "$lock_acquired" -ne 1 ] || [ -z "$lock_id" ]; then
    return 0
  fi
  local check_file="${work}/lock-release-check.json"
  rm -f "$check_file"
  if aws s3api get-object \
    --endpoint-url "$PKG_R2_ENDPOINT" \
    --bucket "$PKG_R2_BUCKET" \
    --key "$lock_key" \
    "$check_file" >/dev/null 2>&1; then
    if python3 - "$check_file" "$lock_id" <<'PYEOF'
import json
import sys

path, expected = sys.argv[1], sys.argv[2]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    sys.exit(0 if isinstance(data, dict) and data.get("owner") == expected else 1)
except Exception:
    try:
        with open(path, "r", encoding="utf-8") as f:
            sys.exit(0 if expected in f.read() else 1)
    except Exception:
        sys.exit(1)
PYEOF
    then
      aws s3api delete-object \
        --endpoint-url "$PKG_R2_ENDPOINT" \
        --bucket "$PKG_R2_BUCKET" \
        --key "$lock_key" >/dev/null 2>&1 || true
    fi
  fi
  lock_acquired=0
}

acquire_r2_lock() {
  local timeout_s="${PKG_R2_LOCK_TIMEOUT_S:-900}"
  local ttl_s="${PKG_R2_LOCK_TTL_S:-900}"
  local poll_s="${PKG_R2_LOCK_POLL_S:-10}"
  local jitter_max_s="${PKG_R2_LOCK_JITTER_MAX_S:-4}"
  local started_s now_s elapsed_s lock_file existing_file put_err get_meta lock_info lock_owner is_stale sleep_s
  started_s="$(date -u +%s)"
  lock_id="candle-${version}-${GITHUB_RUN_ID:-local}-$$-${started_s}"
  lock_file="${work}/lock-acquire.json"
  existing_file="${work}/lock-existing.json"

  while true; do
    now_s="$(date -u +%s)"
    printf '{"owner":"%s","product":"candle","version":"%s","acquiredAt":%s}\n' \
      "$lock_id" "$version" "$now_s" > "$lock_file"

    if put_err="$(aws s3api put-object \
      --endpoint-url "$PKG_R2_ENDPOINT" \
      --bucket "$PKG_R2_BUCKET" \
      --key "$lock_key" \
      --body "$lock_file" \
      --content-type "application/json" \
      --if-none-match "*" 2>&1)"; then
      lock_acquired=1
      echo "publish-linux-repo.sh: acquired R2 publish lock (${lock_id})"
      return 0
    fi

    rm -f "$existing_file"
    if get_meta="$(aws s3api get-object \
      --endpoint-url "$PKG_R2_ENDPOINT" \
      --bucket "$PKG_R2_BUCKET" \
      --key "$lock_key" \
      "$existing_file" 2>&1)"; then
      lock_info="$(python3 - "$existing_file" "$get_meta" "$now_s" "$ttl_s" <<'PYEOF'
import email.utils
import json
import sys
from datetime import datetime, timezone

path, meta_raw, now_s, ttl_s = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
owner = "unknown"
ts = None
try:
    with open(path, "r", encoding="utf-8") as f:
        body = json.load(f)
    if isinstance(body, dict):
        if isinstance(body.get("owner"), str):
            owner = body["owner"]
        acq = body.get("acquiredAt")
        if isinstance(acq, (int, float)):
            ts = int(acq)
except Exception:
    pass

if ts is None:
    try:
        meta = json.loads(meta_raw)
        lm = meta.get("LastModified") if isinstance(meta, dict) else None
        if isinstance(lm, str):
            try:
                dt = datetime.fromisoformat(lm.replace("Z", "+00:00"))
                ts = int(dt.timestamp())
            except ValueError:
                dt = email.utils.parsedate_to_datetime(lm)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                ts = int(dt.timestamp())
    except Exception:
        pass

stale = "1" if (ts is not None and (now_s - ts) >= ttl_s) else "0"
age = str(now_s - ts) if ts is not None else "unknown"
print(f"{stale}\t{age}\t{owner}")
PYEOF
)"
      is_stale="$(printf '%s' "$lock_info" | cut -f1)"
      lock_age="$(printf '%s' "$lock_info" | cut -f2)"
      lock_owner="$(printf '%s' "$lock_info" | cut -f3-)"
      if [ "$is_stale" = "1" ]; then
        echo "publish-linux-repo.sh: removing stale R2 publish lock held by ${lock_owner} (age ${lock_age}s >= ${ttl_s}s)" >&2
        aws s3api delete-object \
          --endpoint-url "$PKG_R2_ENDPOINT" \
          --bucket "$PKG_R2_BUCKET" \
          --key "$lock_key" >/dev/null 2>&1 || true
        continue
      fi
      echo "publish-linux-repo.sh: waiting for R2 publish lock held by ${lock_owner} (age ${lock_age}s)" >&2
    else
      if grep -Eqi 'PreconditionFailed|412|ConditionalRequestConflict|EntityAlreadyExists' <<<"$put_err"; then
        continue
      fi
      if grep -Eqi 'NoSuchKey|404|Not Found' <<<"$get_meta"; then
        continue
      fi
      echo "publish-linux-repo.sh: failed to acquire R2 publish lock: ${put_err}" >&2
      exit 1
    fi

    elapsed_s=$(( $(date -u +%s) - started_s ))
    if [ "$elapsed_s" -ge "$timeout_s" ]; then
      echo "publish-linux-repo.sh: timed out after ${elapsed_s}s waiting for R2 publish lock (${lock_key})" >&2
      exit 1
    fi

    if [ "$jitter_max_s" -gt 0 ] 2>/dev/null; then
      sleep_s="$(python3 - "$poll_s" "$jitter_max_s" "$RANDOM" <<'PYEOF'
import sys
poll = float(sys.argv[1])
jitter_max = float(sys.argv[2])
rand = int(sys.argv[3])
jitter = (rand % int(jitter_max * 100 + 1)) / 100.0 if jitter_max > 0 else 0.0
print(f"{poll + jitter:.2f}")
PYEOF
)"
    else
      sleep_s="$poll_s"
    fi
    sleep "$sleep_s"
  done
}

cleanup() {
  local exit_code=$?
  release_r2_lock || true
  rm -rf "$work"
  if [ -n "$gnupg_home" ]; then rm -rf "$gnupg_home"; fi
  return "$exit_code"
}
trap cleanup EXIT

# The APT, RPM and pacman repositories are shared by every Candle product. A publish downloads none of the packages
# already there: it reads the live indexes, adds this release's entries to them, checks the result against what the
# bucket holds, and uploads its own packages before the indexes that list them.

# The live object at key $1, written to $2: 0 when read, 1 when there is no such object. Any other failure
# stops the publish.
live_object() {
  local err
  if err="$(aws s3api get-object --endpoint-url "$PKG_R2_ENDPOINT" --bucket "$PKG_R2_BUCKET" --key "$1" "$2" 2>&1 >/dev/null)"; then
    return 0
  fi
  rm -f "$2"
  case "$err" in *NoSuchKey*|*"(404)"*) return 1 ;; esac
  echo "publish-linux-repo.sh: couldn't read the live ${1}; nothing was uploaded: ${err}" >&2
  exit 1
}

# Reads the live indexes into ${work}/live under their keys, and what the bucket holds under each repository. An
# index that doesn't exist yet is empty; any other failed read stops the publish.
fetch_live_indexes() {
  local live="${work}/live" arch href prefix
  for arch in amd64 arm64; do
    mkdir -p "${live}/apt/dists/stable/main/binary-${arch}"
    live_object "apt/dists/stable/main/binary-${arch}/Packages" "${live}/apt/dists/stable/main/binary-${arch}/Packages" || true
  done
  for arch in x86_64 aarch64; do
    mkdir -p "${live}/rpm/${arch}/repodata" "${live}/arch/${arch}"
    if live_object "rpm/${arch}/repodata/repomd.xml" "${live}/rpm/${arch}/repodata/repomd.xml"; then
      while IFS= read -r href; do
        live_object "rpm/${arch}/${href}" "${live}/rpm/${arch}/${href}" || {
          echo "publish-linux-repo.sh: the live rpm/${arch}/repodata/repomd.xml names ${href}, which isn't there; nothing was uploaded" >&2
          exit 1
        }
      done < <(sed -n 's/.*<location href="\(repodata\/[^"]*\)".*/\1/p' "${live}/rpm/${arch}/repodata/repomd.xml")
    fi
    live_object "arch/${arch}/candle.db" "${live}/arch/${arch}/candle.db" || true
    live_object "arch/${arch}/candle.files" "${live}/arch/${arch}/candle.files" || true
  done
  for prefix in apt rpm arch; do
    aws s3api list-objects-v2 --endpoint-url "$PKG_R2_ENDPOINT" --bucket "$PKG_R2_BUCKET" --prefix "${prefix}/" \
      --output json > "${live}/bucket-${prefix}.json"
  done
}

# The live RPM metadata for architecture $1 with this release's packages added, in place of the metadata
# createrepo_c wrote for them alone. A package of the same name, version and release takes the live one's place.
merge_rpm_repodata() {
  local merged="${work}/rpm-merged-$1"
  [ -f "${work}/live/rpm/$1/repodata/repomd.xml" ] || return 0
  rm -rf "$merged"
  mergerepo_c --repo "file://${repo_root}/rpm/$1" --repo "file://${work}/live/rpm/$1" \
    --all --omit-baseurl --noupdateinfo --outputdir "$merged" > /dev/null
  rm -rf "${repo_root}/rpm/$1/repodata"
  mv "${merged}/repodata" "${repo_root}/rpm/$1/repodata"
}

# Uploads what this publish wrote: packages first, then the indexes that list them, each repository's signed index
# last, so a client never reads an index naming a package that isn't there.
upload_repo() {
  local s3="s3://${PKG_R2_BUCKET}"
  aws s3 sync "${repo_root}/apt/" "${s3}/apt/" --endpoint-url "$PKG_R2_ENDPOINT" --exclude "dists/*"
  aws s3 sync "${repo_root}/rpm/" "${s3}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT" --exclude "*/repodata/*"
  aws s3 sync "${repo_root}/arch/" "${s3}/arch/" --endpoint-url "$PKG_R2_ENDPOINT" \
    --exclude "*/candle.db*" --exclude "*/candle.files*"
  aws s3 sync "${repo_root}/apt/dists/" "${s3}/apt/dists/" --endpoint-url "$PKG_R2_ENDPOINT" --exclude "*Release*"
  aws s3 sync "${repo_root}/rpm/" "${s3}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT" \
    --exclude "*" --include "*/repodata/*" --exclude "*/repodata/repomd.xml*"
  aws s3 sync "${repo_root}/apt/dists/" "${s3}/apt/dists/" --endpoint-url "$PKG_R2_ENDPOINT" --exclude "*" --include "*Release*"
  aws s3 sync "${repo_root}/rpm/" "${s3}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT" \
    --exclude "*" --include "*/repodata/repomd.xml*"
  aws s3 sync "${repo_root}/arch/" "${s3}/arch/" --endpoint-url "$PKG_R2_ENDPOINT" \
    --exclude "*" --include "*/candle.db*" --include "*/candle.files*"
}

# apt <live> <repo>: each Packages index this publish wrote for its own packages becomes the live one with them in
# place of any entry of the same file name.
# pacman <live arch dir> <arch dir>: candle.db and candle.files become the live ones with this publish's packages,
# each name keeping its newest version.
# verify <live> <repo>: stops the publish unless every package the indexes about to be uploaded list is uploaded by
# it or is in the bucket at the size they say, and every entry of the live indexes is listed again.
repo_tool() {
  python3 - "$@" <<'REPO_TOOL'
import gzip
import io
import json
import lzma
import os
import shutil
import subprocess
import sys
import tarfile
import xml.etree.ElementTree as ET

RPM = "{http://linux.duke.edu/metadata/common}"
REPO = "{http://linux.duke.edu/metadata/repo}"


def stop(message):
    print(f"publish-linux-repo.sh: {message}", file=sys.stderr)
    sys.exit(1)


def rpmvercmp(a, b):
    if a == b:
        return 0
    ia, ib, na, nb = 0, 0, len(a), len(b)
    while ia < na and ib < nb:
        while ia < na and not a[ia].isalnum():
            ia += 1
        while ib < nb and not b[ib].isalnum():
            ib += 1
        if ia >= na or ib >= nb:
            break
        sa, sb = ia, ib
        isnum = a[ia].isdigit()
        test = str.isdigit if isnum else str.isalpha
        while ia < na and test(a[ia]):
            ia += 1
        while ib < nb and test(b[ib]):
            ib += 1
        sega, segb = a[sa:ia], b[sb:ib]
        if not segb:
            return 1 if isnum else -1
        if isnum and int(sega) != int(segb):
            return 1 if int(sega) > int(segb) else -1
        if not isnum and sega != segb:
            return 1 if sega > segb else -1
    if ia >= na and ib >= nb:
        return 0
    if (ia >= na and not b[ib].isalpha()) or (ia < na and a[ia].isalpha()):
        return -1
    return 1


def vercmp(a, b):
    def evr(v):
        epoch, rest = v.split(":", 1) if ":" in v else ("0", v)
        ver, rel = rest.rsplit("-", 1) if "-" in rest else (rest, None)
        return epoch, ver, rel

    (ea, va, ra), (eb, vb, rb) = evr(a), evr(b)
    return rpmvercmp(ea, eb) or rpmvercmp(va, vb) or (rpmvercmp(ra, rb) if ra is not None and rb is not None else 0)


def stanzas(path):
    if not os.path.isfile(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [s.strip("\n") for s in f.read().split("\n\n") if s.strip()]


def field(stanza, name):
    for line in stanza.splitlines():
        if line.startswith(name + ":"):
            return line.split(":", 1)[1].strip()
    return None


def apt_entries(path):
    return {field(s, "Filename"): int(field(s, "Size") or -1) for s in stanzas(path)}


def apt_index(arch):
    return os.path.join("apt", "dists", "stable", "main", f"binary-{arch}", "Packages")


def merge_apt(live, root):
    for arch in ("amd64", "arm64"):
        mine = stanzas(os.path.join(root, apt_index(arch)))
        names = {field(s, "Filename") for s in mine}
        merged = [s for s in stanzas(os.path.join(live, apt_index(arch))) if field(s, "Filename") not in names] + mine
        with open(os.path.join(root, apt_index(arch)), "w", encoding="utf-8") as f:
            f.write("\n\n".join(merged) + "\n" if merged else "")


def unpack(path):
    with open(path, "rb") as f:
        data = f.read()
    if path.endswith(".zst"):
        return subprocess.run(["zstd", "-dcq"], input=data, capture_output=True, check=True).stdout
    if path.endswith(".gz"):
        return gzip.decompress(data)
    if path.endswith(".xz"):
        return lzma.decompress(data)
    return data


def rpm_entries(repo):
    repomd = os.path.join(repo, "repodata", "repomd.xml")
    if not os.path.isfile(repomd):
        return {}
    for data in ET.parse(repomd).getroot().iter(REPO + "data"):
        if data.get("type") == "primary":
            primary = ET.fromstring(unpack(os.path.join(repo, data.find(REPO + "location").get("href"))))
            return {
                p.find(RPM + "location").get("href"): int(p.find(RPM + "size").get("package"))
                for p in primary.iter(RPM + "package")
            }
    stop(f"{repomd} names no primary metadata; nothing was uploaded")


def db_entries(path):
    entries = {}
    if not os.path.isfile(path):
        return entries
    with tarfile.open(path) as db:
        for member in db.getmembers():
            if member.isfile():
                folder, _, name = member.name.removeprefix("./").partition("/")
                entries.setdefault(folder, {})[name] = db.extractfile(member).read()
    named = {}
    for folder, files in entries.items():
        fields, key = {}, None
        for line in files["desc"].decode().splitlines():
            if line.startswith("%") and line.endswith("%"):
                key = line.strip("%")
            elif line and key and key not in fields:
                fields[key] = line
        named[fields["NAME"]] = {"folder": folder, "files": files, "fields": fields}
    return named


def write_db(path, entries):
    with open(path + ".tmp", "wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tf:
            for entry in sorted(entries, key=lambda e: e["folder"]):
                folder = tarfile.TarInfo(entry["folder"])
                folder.type, folder.mode = tarfile.DIRTYPE, 0o755
                tf.addfile(folder)
                for name in sorted(entry["files"]):
                    member = tarfile.TarInfo(f"{entry['folder']}/{name}")
                    member.size, member.mode = len(entry["files"][name]), 0o644
                    tf.addfile(member, io.BytesIO(entry["files"][name]))
    os.replace(path + ".tmp", path)


def merge_pacman(live, arch_dir):
    for kind in ("db", "files"):
        merged = db_entries(os.path.join(live, f"candle.{kind}"))
        for name, entry in db_entries(os.path.join(arch_dir, f"candle.{kind}.tar.gz")).items():
            was = merged.get(name)
            if was is None or vercmp(entry["fields"]["VERSION"], was["fields"]["VERSION"]) >= 0:
                merged[name] = entry
            elif kind == "db":
                print(f"publish-linux-repo.sh: the live candle.db has {name} {was['fields']['VERSION']}, newer than {entry['fields']['VERSION']}; it stays")
        write_db(os.path.join(arch_dir, f"candle.{kind}.tar.gz"), merged.values())
        shutil.copyfile(os.path.join(arch_dir, f"candle.{kind}.tar.gz"), os.path.join(arch_dir, f"candle.{kind}"))


def verify(live, root):
    held = {}
    for prefix in ("apt", "rpm", "arch"):
        with open(os.path.join(live, f"bucket-{prefix}.json"), encoding="utf-8") as f:
            text = f.read().strip()
        for item in (json.loads(text).get("Contents") or []) if text else []:
            held[item["Key"]] = int(item["Size"])

    absent, unlisted, counts = [], [], {"apt": 0, "rpm": 0, "pacman": 0}

    def there(key, size):
        if os.path.isfile(os.path.join(root, key)):
            return
        if key not in held:
            absent.append(f"not in the bucket: {key}")
        elif size is not None and held[key] != size:
            absent.append(f"wrong size in the bucket: {key} (its index says {size}, the bucket holds {held[key]})")

    for arch in ("amd64", "arm64"):
        now = apt_entries(os.path.join(root, apt_index(arch)))
        counts["apt"] += len(now)
        for name, size in sorted(now.items()):
            there(f"apt/{name}", size)
        unlisted += [f"apt {arch}: {n}" for n in sorted(set(apt_entries(os.path.join(live, apt_index(arch)))) - set(now))]
    for arch in ("x86_64", "aarch64"):
        now = rpm_entries(os.path.join(root, "rpm", arch))
        counts["rpm"] += len(now)
        for name, size in sorted(now.items()):
            there(f"rpm/{arch}/{name}", size)
        unlisted += [f"rpm {arch}: {n}" for n in sorted(set(rpm_entries(os.path.join(live, "rpm", arch))) - set(now))]
        now_db = db_entries(os.path.join(root, "arch", arch, "candle.db"))
        counts["pacman"] += len(now_db)
        for entry in now_db.values():
            there(f"arch/{arch}/{entry['fields']['FILENAME']}", int(entry["fields"]["CSIZE"]))
            there(f"arch/{arch}/{entry['fields']['FILENAME']}.sig", None)
        unlisted += [f"pacman {arch}: {n}" for n in sorted(set(db_entries(os.path.join(live, "arch", arch, "candle.db"))) - set(now_db))]

    if absent or unlisted:
        for line in absent[:20] + [f"not listed again: {p}" for p in unlisted[:20]]:
            print(f"publish-linux-repo.sh: {line}", file=sys.stderr)
        stop(f"{len(absent)} package(s) the indexes list aren't in the bucket as listed, and {len(unlisted)} live entries wouldn't be listed again; nothing was uploaded")
    print(f"every package the indexes list is uploaded now or in the bucket at its listed size, and every live entry is listed again: {counts['apt']} apt, {counts['rpm']} rpm, {counts['pacman']} pacman")


command, args = sys.argv[1], sys.argv[2:]
{"apt": merge_apt, "pacman": merge_pacman, "verify": verify}[command](*args)
REPO_TOOL
}

if [ "$stage_only" -eq 1 ]; then
  repo_root="$stage_dir"
  mkdir -p "$repo_root"
else
  repo_root="${work}/repo"
  mkdir -p "$repo_root"
fi

mkdir -p \
  "${repo_root}/apt/pool/main/c/candle" \
  "${repo_root}/apt/dists/stable/main/binary-amd64" \
  "${repo_root}/apt/dists/stable/main/binary-arm64" \
  "${repo_root}/rpm/x86_64" \
  "${repo_root}/rpm/aarch64" \
  "${repo_root}/arch/x86_64" \
  "${repo_root}/arch/aarch64"

if [ "$stage_only" -eq 0 ]; then
  for tool in aws dpkg-scanpackages apt-ftparchive createrepo_c mergerepo_c rpmsign rpm gpg gzip zstd python3; do
    command -v "$tool" >/dev/null 2>&1 || { echo "publish-linux-repo.sh: ${tool} is required" >&2; exit 1; }
  done
  acquire_r2_lock
  fetch_live_indexes
else
  for tool in zstd python3; do
    command -v "$tool" >/dev/null 2>&1 || { echo "publish-linux-repo.sh: ${tool} is required" >&2; exit 1; }
  done
fi

cp "$deb_amd64" "${repo_root}/apt/pool/main/c/candle/"
cp "$deb_arm64" "${repo_root}/apt/pool/main/c/candle/"
cp "$rpm_x64" "${repo_root}/rpm/x86_64/"
cp "$rpm_arm64" "${repo_root}/rpm/aarch64/"
cp "$arch_x64" "${repo_root}/arch/x86_64/"
cp "$arch_arm64" "${repo_root}/arch/aarch64/"

cat > "${repo_root}/apt/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle APT repository (${pkg_base_url}/apt).
set -euo pipefail
# Cloudflare R2 rejects AWS runner default regions (e.g. us-west-2) with InvalidRegionName (#4572).
export AWS_REGION=auto AWS_DEFAULT_REGION=auto
install -d -m 0755 /usr/share/keyrings
curl -fsSL "${pkg_base_url}/apt/candle-archive-keyring.gpg" -o /usr/share/keyrings/candle-archive-keyring.gpg
chmod 0644 /usr/share/keyrings/candle-archive-keyring.gpg
arch="\$(dpkg --print-architecture)"
cat > /etc/apt/sources.list.d/candle.list <<LIST
deb [arch=\${arch} signed-by=/usr/share/keyrings/candle-archive-keyring.gpg] ${pkg_base_url}/apt stable main
LIST
apt-get update
EOF
chmod 0755 "${repo_root}/apt/setup.sh"

cat > "${repo_root}/rpm/candle.repo" <<EOF
[candle]
name=Candle Repository
baseurl=${pkg_base_url}/rpm/\$basearch
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=${pkg_base_url}/rpm/RPM-GPG-KEY-candle
EOF

cat > "${repo_root}/rpm/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle RPM repository (${pkg_base_url}/rpm).
set -euo pipefail
# Cloudflare R2 rejects AWS runner default regions (e.g. us-west-2) with InvalidRegionName (#4572).
export AWS_REGION=auto AWS_DEFAULT_REGION=auto
curl -fsSL "${pkg_base_url}/rpm/candle.repo" -o /etc/yum.repos.d/candle.repo
chmod 0644 /etc/yum.repos.d/candle.repo
EOF
chmod 0755 "${repo_root}/rpm/setup.sh"

cat > "${repo_root}/arch/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle Arch Linux pacman repository (${pkg_base_url}/arch).
set -euo pipefail
# Cloudflare R2 rejects AWS runner default regions (e.g. us-west-2) with InvalidRegionName (#4572).
export AWS_REGION=auto AWS_DEFAULT_REGION=auto
tmp_key="\$(mktemp)"
trap 'rm -f "\$tmp_key"' EXIT
curl -fsSL "${pkg_base_url}/arch/candle-repo.asc" -o "\$tmp_key"
key_fpr="\$(gpg --show-keys --with-colons "\$tmp_key" | awk -F: '\$1 == "fpr" && !seen {print \$10; seen = 1}')"
[ -n "\$key_fpr" ] || { echo "candle arch setup: failed to read GPG fingerprint from candle-repo.asc" >&2; exit 1; }
pacman-key --add "\$tmp_key"
pacman-key --lsign-key "\$key_fpr"
if ! grep -Eq '^[[:space:]]*\[candle\][[:space:]]*$' /etc/pacman.conf; then
  cat >> /etc/pacman.conf <<'REPO'

[candle]
SigLevel = Required DatabaseOptional
Server = ${pkg_base_url}/arch/\$arch
REPO
fi
pacman -Sy
EOF
chmod 0755 "${repo_root}/arch/setup.sh"

# Builds deterministic pacman sync databases (<db_name>.db.tar.gz, <db_name>.db,
# <db_name>.files.tar.gz, <db_name>.files) from all *.pkg.tar.zst packages in <arch_dir>.
# Runs cleanly on Ubuntu runners without requiring Arch's repo-add binary.
build_pacman_db() {
  local arch_dir="$1" db_name="$2" require_sigs="$3"
  python3 - "$arch_dir" "$db_name" "$require_sigs" <<'PYEOF'
import base64
import glob
import gzip
import hashlib
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile

arch_dir, db_name, require_sigs_arg = sys.argv[1], sys.argv[2], sys.argv[3]
require_sigs = require_sigs_arg == "1"

MULTI_KEYS = {
    "group",
    "license",
    "replaces",
    "conflict",
    "provides",
    "depend",
    "optdepend",
    "makedepend",
    "checkdepend",
}


def rpmvercmp(a: str, b: str) -> int:
    if a == b:
        return 0
    ia, ib = 0, 0
    na, nb = len(a), len(b)
    while ia < na and ib < nb:
        while ia < na and not a[ia].isalnum():
            ia += 1
        while ib < nb and not b[ib].isalnum():
            ib += 1
        if ia >= na or ib >= nb:
            break
        sa, sb = ia, ib
        if a[ia].isdigit():
            while ia < na and a[ia].isdigit():
                ia += 1
            while ib < nb and b[ib].isdigit():
                ib += 1
            isnum = True
        else:
            while ia < na and a[ia].isalpha():
                ia += 1
            while ib < nb and b[ib].isalpha():
                ib += 1
            isnum = False
        sega, segb = a[sa:ia], b[sb:ib]
        if not segb:
            return 1 if isnum else -1
        if isnum:
            va = int(sega)
            vb = int(segb)
            if va != vb:
                return 1 if va > vb else -1
        else:
            if sega != segb:
                return 1 if sega > segb else -1
    if ia >= na and ib >= nb:
        return 0
    if (ia >= na and not b[ib].isalpha()) or (ia < na and a[ia].isalpha()):
        return -1
    return 1


def split_evr(ver: str) -> tuple[str, str, str | None]:
    if ":" in ver:
        epoch, rest = ver.split(":", 1)
    else:
        epoch, rest = "0", ver
    if "-" in rest:
        pkgver, pkgrel = rest.rsplit("-", 1)
    else:
        pkgver, pkgrel = rest, None
    return epoch, pkgver, pkgrel


def vercmp(a: str, b: str) -> int:
    if a == b:
        return 0
    ea, va, ra = split_evr(a)
    eb, vb, rb = split_evr(b)
    r = rpmvercmp(ea, eb)
    if r != 0:
        return r
    r = rpmvercmp(va, vb)
    if r != 0:
        return r
    if ra is not None and rb is not None:
        return rpmvercmp(ra, rb)
    return 0


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def parse_pkginfo(text: str) -> tuple[dict[str, str], dict[str, list[str]]]:
    single: dict[str, str] = {}
    multi: dict[str, list[str]] = {k: [] for k in MULTI_KEYS}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = re.sub(r"\s+", " ", val.strip())
        if key in MULTI_KEYS:
            if val:
                multi[key].append(val)
        else:
            single[key] = val
    return single, multi


def read_package(pkgfile: str) -> dict:
    proc = subprocess.Popen(["zstd", "-dc", pkgfile], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None
    pkginfo_text = None
    files_list: list[str] = []
    try:
        with tarfile.open(fileobj=proc.stdout, mode="r|") as tf:
            for member in tf:
                name = member.name
                while name.startswith("./"):
                    name = name[2:]
                if not name or name == ".":
                    continue
                if name == ".PKGINFO":
                    extracted = tf.extractfile(member)
                    if extracted is not None:
                        pkginfo_text = extracted.read().decode("utf-8")
                    continue
                first_part = name.split("/", 1)[0]
                if first_part.startswith("."):
                    continue
                entry = name.rstrip("/") + ("/" if member.isdir() else "")
                files_list.append(entry)
    finally:
        proc.stdout.close()
        stderr = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
        if proc.stderr:
            proc.stderr.close()
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(f"zstd decompression failed for {pkgfile}: {stderr}")

    if pkginfo_text is None:
        raise RuntimeError(f"missing .PKGINFO in {pkgfile}")

    single, multi = parse_pkginfo(pkginfo_text)
    pkgname = single.get("pkgname", "")
    pkgver = single.get("pkgver", "")
    if not pkgname or not pkgver:
        raise RuntimeError(f"invalid .PKGINFO (missing pkgname or pkgver) in {pkgfile}")

    sig_path = pkgfile + ".sig"
    pgpsig = ""
    if os.path.isfile(sig_path):
        with open(sig_path, "rb") as sf:
            sig_bytes = sf.read()
        if b"BEGIN PGP SIGNATURE" in sig_bytes:
            raise RuntimeError(f"cannot use ASCII-armored signature for pacman package: {sig_path}")
        if len(sig_bytes) == 0 or len(sig_bytes) > 16384:
            raise RuntimeError(f"invalid signature size ({len(sig_bytes)} bytes) for {sig_path}")
        pgpsig = base64.b64encode(sig_bytes).decode("ascii")
    elif require_sigs:
        raise RuntimeError(f"missing detached GPG signature {sig_path}")

    return {
        "filename": os.path.basename(pkgfile),
        "pkgname": pkgname,
        "pkgbase": single.get("pkgbase") or pkgname,
        "pkgver": pkgver,
        "pkgdesc": single.get("pkgdesc", ""),
        "csize": str(os.path.getsize(pkgfile)),
        "isize": single.get("size", "0"),
        "sha256sum": sha256_file(pkgfile),
        "pgpsig": pgpsig,
        "url": single.get("url", ""),
        "arch": single.get("arch", ""),
        "builddate": single.get("builddate", ""),
        "packager": single.get("packager", ""),
        "multi": multi,
        "files": sorted(set(files_list)),
    }


def format_desc(entry: dict) -> bytes:
    parts: list[str] = []

    def add(field: str, values: list[str]) -> None:
        non_empty = [v for v in values if v]
        if non_empty:
            parts.append(f"%{field}%\n" + "\n".join(non_empty) + "\n\n")

    m = entry["multi"]
    add("FILENAME", [entry["filename"]])
    add("NAME", [entry["pkgname"]])
    add("BASE", [entry["pkgbase"]])
    add("VERSION", [entry["pkgver"]])
    add("DESC", [entry["pkgdesc"]])
    add("GROUPS", m["group"])
    add("CSIZE", [entry["csize"]])
    add("ISIZE", [entry["isize"]])
    add("SHA256SUM", [entry["sha256sum"]])
    add("PGPSIG", [entry["pgpsig"]])
    add("URL", [entry["url"]])
    add("LICENSE", m["license"])
    add("ARCH", [entry["arch"]])
    add("BUILDDATE", [entry["builddate"]])
    add("PACKAGER", [entry["packager"]])
    add("REPLACES", m["replaces"])
    add("CONFLICTS", m["conflict"])
    add("PROVIDES", m["provides"])
    add("DEPENDS", m["depend"])
    add("OPTDEPENDS", m["optdepend"])
    add("MAKEDEPENDS", m["makedepend"])
    add("CHECKDEPENDS", m["checkdepend"])
    return "".join(parts).encode("utf-8")


def format_files(entry: dict) -> bytes:
    lines = ["%FILES%"] + entry["files"]
    return ("\n".join(lines) + "\n").encode("utf-8")


def write_db_tar(out_path: str, entries: list[dict], include_files: bool) -> None:
    tmp_path = out_path + ".tmp"
    with open(tmp_path, "wb") as raw_f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_f, mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tf:
                for entry in entries:
                    dirname = f"{entry['pkgname']}-{entry['pkgver']}"
                    dinfo = tarfile.TarInfo(name=dirname)
                    dinfo.type = tarfile.DIRTYPE
                    dinfo.mode = 0o755
                    dinfo.uid = 0
                    dinfo.gid = 0
                    dinfo.uname = ""
                    dinfo.gname = ""
                    dinfo.mtime = 0
                    tf.addfile(dinfo)

                    desc_bytes = format_desc(entry)
                    finfo = tarfile.TarInfo(name=f"{dirname}/desc")
                    finfo.size = len(desc_bytes)
                    finfo.mode = 0o644
                    finfo.uid = 0
                    finfo.gid = 0
                    finfo.uname = ""
                    finfo.gname = ""
                    finfo.mtime = 0
                    tf.addfile(finfo, io.BytesIO(desc_bytes))

                    if include_files:
                        files_bytes = format_files(entry)
                        flinfo = tarfile.TarInfo(name=f"{dirname}/files")
                        flinfo.size = len(files_bytes)
                        flinfo.mode = 0o644
                        flinfo.uid = 0
                        flinfo.gid = 0
                        flinfo.uname = ""
                        flinfo.gname = ""
                        flinfo.mtime = 0
                        tf.addfile(flinfo, io.BytesIO(files_bytes))
    os.replace(tmp_path, out_path)


latest_by_name: dict[str, dict] = {}
for pkgfile in sorted(glob.glob(os.path.join(arch_dir, "*.pkg.tar.zst"))):
    entry = read_package(pkgfile)
    name = entry["pkgname"]
    prev = latest_by_name.get(name)
    if prev is None or vercmp(entry["pkgver"], prev["pkgver"]) >= 0:
        latest_by_name[name] = entry

entries = [latest_by_name[k] for k in sorted(latest_by_name.keys())]

db_tar = os.path.join(arch_dir, f"{db_name}.db.tar.gz")
files_tar = os.path.join(arch_dir, f"{db_name}.files.tar.gz")
write_db_tar(db_tar, entries, include_files=False)
write_db_tar(files_tar, entries, include_files=True)
shutil.copyfile(db_tar, os.path.join(arch_dir, f"{db_name}.db"))
shutil.copyfile(files_tar, os.path.join(arch_dir, f"{db_name}.files"))
PYEOF
}

if [ "$stage_only" -eq 1 ]; then
  for arch_arch in x86_64 aarch64; do
    build_pacman_db "${repo_root}/arch/${arch_arch}" "candle" "0"
  done
  echo "staged APT, RPM, and Arch pacman repository assets for candle ${version} in ${repo_root}"
  exit 0
fi

# Import the GPG release signing key into an isolated ephemeral keyring.
gnupg_home="$(mktemp -d)"
chmod 0700 "$gnupg_home"
export GNUPGHOME="$gnupg_home"

# Configure headless loopback pinentry in gpg.conf/gpg-agent.conf so both direct gpg calls and
# rpmsign (RPM 4.x and RPM 6.0 parametric %__gpg_sign_cmd) work without overriding %__gpg_sign_cmd.
cat > "${gnupg_home}/gpg-agent.conf" <<EOF
allow-loopback-pinentry
EOF
cat > "${gnupg_home}/gpg.conf" <<EOF
batch
yes
pinentry-mode loopback
EOF
if [ -n "${PKG_GPG_PASSPHRASE:-}" ]; then
  passfile="${work}/gpg-passphrase"
  (umask 077 && printf '%s' "$PKG_GPG_PASSPHRASE" > "$passfile")
  printf 'passphrase-file %s\n' "$passfile" >> "${gnupg_home}/gpg.conf"
fi

if [[ "$PKG_GPG_PRIVATE_KEY" == *"BEGIN PGP PRIVATE KEY BLOCK"* ]]; then
  printf '%s\n' "$PKG_GPG_PRIVATE_KEY" | gpg --import
else
  printf '%s' "$PKG_GPG_PRIVATE_KEY" | base64 --decode | gpg --import
fi

key_fpr="$(gpg --list-secret-keys --with-colons | awk -F: '$1 == "fpr" && !seen {print $10; seen = 1}')"
[ -n "$key_fpr" ] || { echo "publish-linux-repo.sh: no secret GPG key imported" >&2; exit 1; }

gpg_sign() {
  gpg --yes --local-user "$key_fpr" "$@"
}

# Export public keys for APT (binary keyring + ASCII armor), RPM (ASCII armor), and Arch (ASCII armor).
gpg --export "$key_fpr" > "${repo_root}/apt/candle-archive-keyring.gpg"
gpg --armor --export "$key_fpr" > "${repo_root}/apt/gpg.key"
cp "${repo_root}/apt/gpg.key" "${repo_root}/rpm/RPM-GPG-KEY-candle"
cp "${repo_root}/apt/gpg.key" "${repo_root}/arch/candle-repo.asc"

# Generate and sign APT metadata.
# Scan all *.deb files without --arch (dpkg-scanpackages --arch matches only *_<arch>.deb by
# filename, missing hyphenated names like candle-<ver>-amd64.deb), then split stanzas by the
# package's actual Architecture control field.
(
  cd "${repo_root}/apt"
  dpkg-scanpackages --multiversion pool/main > "${work}/Packages.all"
  python3 - "${work}/Packages.all" "dists/stable/main" <<'PYEOF'
import os
import sys

all_path, out_root = sys.argv[1], sys.argv[2]
with open(all_path, "r", encoding="utf-8") as f:
    raw = f.read().strip()

stanzas = [s.strip() for s in raw.split("\n\n") if s.strip()] if raw else []
by_arch: dict[str, list[str]] = {"amd64": [], "arm64": []}

for stanza in stanzas:
    pkg_arch = ""
    for line in stanza.splitlines():
        if line.startswith("Architecture:"):
            pkg_arch = line.split(":", 1)[1].strip()
            break
    if pkg_arch == "all":
        by_arch["amd64"].append(stanza)
        by_arch["arm64"].append(stanza)
    elif pkg_arch in by_arch:
        by_arch[pkg_arch].append(stanza)

for arch, entries in by_arch.items():
    if not entries:
        raise RuntimeError(f"no APT packages indexed for architecture {arch}")
    out_file = os.path.join(out_root, f"binary-{arch}", "Packages")
    with open(out_file, "w", encoding="utf-8") as f:
        f.write("\n\n".join(entries) + "\n")
PYEOF
  repo_tool apt "${work}/live" "$repo_root"
  # Release lists only the uncompressed Packages: Cloudflare caches .gz files for hours, so a gzipped copy
  # would go stale against the fresh InRelease and fail apt-get update.
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="Candle" \
    -o APT::FTPArchive::Release::Label="Candle" \
    -o APT::FTPArchive::Release::Suite="stable" \
    -o APT::FTPArchive::Release::Codename="stable" \
    -o APT::FTPArchive::Release::Architectures="amd64 arm64" \
    -o APT::FTPArchive::Release::Components="main" \
    release dists/stable > dists/stable/Release
)
gpg_sign --armor --detach-sign --output "${repo_root}/apt/dists/stable/Release.gpg" "${repo_root}/apt/dists/stable/Release"
gpg_sign --clearsign --output "${repo_root}/apt/dists/stable/InRelease" "${repo_root}/apt/dists/stable/Release"

# RPM 6 signs a v6 package with its OpenPGP header tag alone, which rpm 4.x (EL9, Fedora 42 and older)
# can't read, so dnf there calls the package unsigned. --rpmv4 adds the v4 header signature beside it.
# rpm 4.x's rpmsign signs v4 only and has no such flag.
rpmsign_v4=()
rpmsign_help="$(rpmsign --help 2>&1 || true)"
case "$rpmsign_help" in *--rpmv4*) rpmsign_v4=(--rpmv4) ;; esac

# rpm 4.x reads a header signature from RSAHEADER or DSAHEADER only (RPM 6 writes EdDSA to DSAHEADER).
require_rpm_v4_signature() {
  local sigs
  sigs="$(rpm -qp --nosignature --nodigest --qf '%{RSAHEADER:pgpsig}\n%{DSAHEADER:pgpsig}\n' "$1")"
  grep -Fqi "Key ID ${key_fpr: -16}" <<<"$sigs" \
    || { echo "publish-linux-repo.sh: $(basename "$1") has no header signature by ${key_fpr} that rpm 4.x can read; nothing was uploaded" >&2; exit 1; }
}

# Sign RPM package headers (using RPM's native %__gpg_sign_cmd + $GNUPGHOME/gpg.conf), then
# generate and sign RPM metadata.
for rpm_arch in x86_64 aarch64; do
  rpmsign ${rpmsign_v4[@]+"${rpmsign_v4[@]}"} \
    --define "_gpg_path ${gnupg_home}" \
    --define "_gpg_name ${key_fpr}" \
    --define "_openpgp_sign_id ${key_fpr}" \
    --define "_gpg_digest_algo sha256" \
    --addsign "${repo_root}/rpm/${rpm_arch}/candle-${version}-${rpm_arch}.rpm"
  require_rpm_v4_signature "${repo_root}/rpm/${rpm_arch}/candle-${version}-${rpm_arch}.rpm"
  createrepo_c --update "${repo_root}/rpm/${rpm_arch}"
  merge_rpm_repodata "$rpm_arch"
  gpg_sign --armor --detach-sign --output "${repo_root}/rpm/${rpm_arch}/repodata/repomd.xml.asc" "${repo_root}/rpm/${rpm_arch}/repodata/repomd.xml"
done

# Sign Arch packages (binary detached OpenPGP signatures), then generate and sign pacman DBs.
for arch_arch in x86_64 aarch64; do
  arch_dir="${repo_root}/arch/${arch_arch}"
  new_arch_pkg="${arch_dir}/candle-${version}-1-${arch_arch}.pkg.tar.zst"
  gpg_sign --detach-sign --output "${new_arch_pkg}.sig" "${new_arch_pkg}"
  for pkg in "${arch_dir}"/*.pkg.tar.zst; do
    [ -f "$pkg" ] || continue
    if [ ! -f "${pkg}.sig" ]; then
      gpg_sign --detach-sign --output "${pkg}.sig" "${pkg}"
    fi
  done
  build_pacman_db "$arch_dir" "candle" "1"
  repo_tool pacman "${work}/live/arch/${arch_arch}" "$arch_dir"
  gpg_sign --detach-sign --output "${arch_dir}/candle.db.tar.gz.sig" "${arch_dir}/candle.db.tar.gz"
  cp "${arch_dir}/candle.db.tar.gz.sig" "${arch_dir}/candle.db.sig"
  gpg_sign --detach-sign --output "${arch_dir}/candle.files.tar.gz.sig" "${arch_dir}/candle.files.tar.gz"
  cp "${arch_dir}/candle.files.tar.gz.sig" "${arch_dir}/candle.files.sig"
done

repo_tool verify "${work}/live" "$repo_root"
upload_repo
echo "published static APT, RPM, and Arch pacman repositories for candle ${version} to s3://${PKG_R2_BUCKET}"
