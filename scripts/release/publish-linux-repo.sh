#!/usr/bin/env bash
# Builds and publishes the static APT (.deb) and RPM (.rpm) repositories for https://pkg.candle.tv
# on Cloudflare R2. Run by release.yaml after the GitHub Release exists:
#   scripts/release/publish-linux-repo.sh <version> <dist dir> [--stage-only <output dir>]
#
# Guarded cleanly when PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is unset (exits 0 with a notice), so
# releases never fail before R2 and GPG secrets are provisioned. When --stage-only <output dir> is
# passed, stages the packages and setup scripts locally without touching R2 or GPG (for tests and
# local inspection).
set -euo pipefail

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

printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || { echo "publish-linux-repo.sh: version must be X.Y.Z, got '${version}'" >&2; exit 1; }
[ -d "$dist" ] || { echo "publish-linux-repo.sh: dist dir not found: ${dist}" >&2; exit 1; }

if [ "$stage_only" -eq 0 ]; then
  if [ -z "${PKG_R2_BUCKET:-}" ] || [ -z "${PKG_GPG_PRIVATE_KEY:-}" ]; then
    echo "publish-linux-repo.sh: PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is not set; skipping static APT/RPM repo publish"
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

for pkg in "$deb_amd64" "$deb_arm64" "$rpm_x64" "$rpm_arm64"; do
  [ -f "$pkg" ] || { echo "publish-linux-repo.sh: missing package ${pkg}" >&2; exit 1; }
done

pkg_base_url="${PKG_BASE_URL:-https://pkg.candle.tv}"

work="$(mktemp -d)"
gnupg_home=""
cleanup() {
  rm -rf "$work"
  if [ -n "$gnupg_home" ]; then rm -rf "$gnupg_home"; fi
}
trap cleanup EXIT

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
  "${repo_root}/rpm/aarch64"

if [ "$stage_only" -eq 0 ]; then
  for tool in aws dpkg-scanpackages apt-ftparchive createrepo_c rpmsign gpg gzip; do
    command -v "$tool" >/dev/null 2>&1 || { echo "publish-linux-repo.sh: ${tool} is required" >&2; exit 1; }
  done
  # Pull any previously published packages so older versions remain installable in the pool.
  aws s3 sync "s3://${PKG_R2_BUCKET}/apt/pool/" "${repo_root}/apt/pool/" --endpoint-url "$PKG_R2_ENDPOINT" || true
  aws s3 sync "s3://${PKG_R2_BUCKET}/rpm/" "${repo_root}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT" --exclude "*/repodata/*" || true
fi

cp "$deb_amd64" "${repo_root}/apt/pool/main/c/candle/"
cp "$deb_arm64" "${repo_root}/apt/pool/main/c/candle/"
cp "$rpm_x64" "${repo_root}/rpm/x86_64/"
cp "$rpm_arm64" "${repo_root}/rpm/aarch64/"

cat > "${repo_root}/apt/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle APT repository (${pkg_base_url}/apt).
set -euo pipefail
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
curl -fsSL "${pkg_base_url}/rpm/candle.repo" -o /etc/yum.repos.d/candle.repo
chmod 0644 /etc/yum.repos.d/candle.repo
EOF
chmod 0755 "${repo_root}/rpm/setup.sh"

if [ "$stage_only" -eq 1 ]; then
  echo "staged APT and RPM repository assets for candle ${version} in ${repo_root}"
  exit 0
fi

# Import the GPG release signing key into an isolated ephemeral keyring.
gnupg_home="$(mktemp -d)"
chmod 0700 "$gnupg_home"
export GNUPGHOME="$gnupg_home"

if printf '%s' "$PKG_GPG_PRIVATE_KEY" | grep -q "BEGIN PGP PRIVATE KEY BLOCK"; then
  printf '%s\n' "$PKG_GPG_PRIVATE_KEY" | gpg --batch --import
else
  printf '%s' "$PKG_GPG_PRIVATE_KEY" | base64 --decode | gpg --batch --import
fi

key_fpr="$(gpg --list-secret-keys --with-colons | awk -F: '$1 == "fpr" {print $10; exit}')"
[ -n "$key_fpr" ] || { echo "publish-linux-repo.sh: no secret GPG key imported" >&2; exit 1; }

gpg_sign_args=(--batch --yes --pinentry-mode loopback --local-user "$key_fpr")
if [ -n "${PKG_GPG_PASSPHRASE:-}" ]; then
  gpg_sign_args+=(--passphrase-fd 0)
fi

gpg_sign() {
  if [ -n "${PKG_GPG_PASSPHRASE:-}" ]; then
    printf '%s' "$PKG_GPG_PASSPHRASE" | gpg "${gpg_sign_args[@]}" "$@"
  else
    gpg "${gpg_sign_args[@]}" "$@"
  fi
}

# Export public keys for APT (binary keyring + ASCII armor) and RPM (ASCII armor).
gpg --export "$key_fpr" > "${repo_root}/apt/candle-archive-keyring.gpg"
gpg --armor --export "$key_fpr" > "${repo_root}/apt/gpg.key"
cp "${repo_root}/apt/gpg.key" "${repo_root}/rpm/RPM-GPG-KEY-candle"

# Generate and sign APT metadata.
(
  cd "${repo_root}/apt"
  for arch in amd64 arm64; do
    dpkg-scanpackages --multiversion --arch "$arch" pool/main > "dists/stable/main/binary-${arch}/Packages"
    gzip -9nc "dists/stable/main/binary-${arch}/Packages" > "dists/stable/main/binary-${arch}/Packages.gz"
  done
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

# Sign RPM package headers, then generate and sign RPM metadata.
rpm_gpg_sign_cmd="/usr/bin/gpg --batch --no-verbose --no-armor --pinentry-mode loopback --digest-algo sha256 -u %{?_gpg_name} -sbo %{__signature_filename} %{__plaintext_filename}"
if [ -n "${PKG_GPG_PASSPHRASE:-}" ]; then
  passfile="${work}/gpg-passphrase"
  (umask 077 && printf '%s' "$PKG_GPG_PASSPHRASE" > "$passfile")
  rpm_gpg_sign_cmd="/usr/bin/gpg --batch --no-verbose --no-armor --pinentry-mode loopback --passphrase-file ${passfile} --digest-algo sha256 -u %{?_gpg_name} -sbo %{__signature_filename} %{__plaintext_filename}"
fi
for rpm_arch in x86_64 aarch64; do
  rpmsign \
    --define "_gpg_name ${key_fpr}" \
    --define "__gpg_sign_cmd ${rpm_gpg_sign_cmd}" \
    --addsign "${repo_root}/rpm/${rpm_arch}/candle-${version}-${rpm_arch}.rpm"
  createrepo_c --update "${repo_root}/rpm/${rpm_arch}"
  gpg_sign --armor --detach-sign --output "${repo_root}/rpm/${rpm_arch}/repodata/repomd.xml.asc" "${repo_root}/rpm/${rpm_arch}/repodata/repomd.xml"
done

# Sync static APT and RPM trees to Cloudflare R2.
aws s3 sync "${repo_root}/apt/" "s3://${PKG_R2_BUCKET}/apt/" --endpoint-url "$PKG_R2_ENDPOINT"
aws s3 sync "${repo_root}/rpm/" "s3://${PKG_R2_BUCKET}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT"
echo "published static APT and RPM repositories for candle ${version} to s3://${PKG_R2_BUCKET}"
