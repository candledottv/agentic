#!/usr/bin/env bash
# Generates PKGBUILD and .SRCINFO for the Arch Linux AUR package candle-bin from a release's
# SHA256SUMS. Run by release.yaml after packing and before optional AUR push:
#   scripts/release/write-aur-pkgbuild.sh <version> <dist dir with SHA256SUMS> <output dir> <release repository>
#
# Uses the deterministic candle-<version>-linux-<arch>.tar.gz archives (which hold candle,
# candle-fido2, and LICENSE) and sets options=('!strip' '!debug') so makepkg preserves Bun's
# appended single-file executable trailer.
set -euo pipefail

if [ "$#" -ne 4 ]; then
  echo "usage: write-aur-pkgbuild.sh <version> <dist dir with SHA256SUMS> <output dir> <release repository>" >&2
  exit 2
fi

version="$1"
dist="$2"
out_dir="$3"
repository="$4"

printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || { echo "write-aur-pkgbuild.sh: version must be X.Y.Z, got '${version}'" >&2; exit 1; }
printf '%s' "$repository" | grep -Eq '^candledottv/[a-z0-9-]+$' \
  || { echo "write-aur-pkgbuild.sh: the fourth argument must be the release repository (candledottv/<name>), got '${repository}'" >&2; exit 1; }
[ -f "${dist}/SHA256SUMS" ] \
  || { echo "write-aur-pkgbuild.sh: SHA256SUMS not found in ${dist}" >&2; exit 1; }

sum_for() {
  awk -v a="candle-${version}-$1.tar.gz" '$2 == a {print $1}' "${dist}/SHA256SUMS"
}

sha_x64="$(sum_for linux-x64)"
sha_arm64="$(sum_for linux-arm64)"

[ -n "$sha_x64" ] \
  || { echo "write-aur-pkgbuild.sh: no checksum for candle-${version}-linux-x64.tar.gz in ${dist}/SHA256SUMS" >&2; exit 1; }
[ -n "$sha_arm64" ] \
  || { echo "write-aur-pkgbuild.sh: no checksum for candle-${version}-linux-arm64.tar.gz in ${dist}/SHA256SUMS" >&2; exit 1; }

mkdir -p "$out_dir"

x64_archive="candle-${version}-linux-x64.tar.gz"
arm64_archive="candle-${version}-linux-arm64.tar.gz"
base_url="https://github.com/${repository}/releases/download/cli-v${version}"

cat > "${out_dir}/PKGBUILD" <<EOF
# Maintainer: Candle <support@candle.tv>
pkgname=candle-bin
pkgver=${version}
pkgrel=1
pkgdesc='Candle CLI: wallets, API keys and the MCP server from your terminal'
arch=('x86_64' 'aarch64')
url='https://candle.tv'
license=('MIT')
optdepends=('libfido2: hardware security key support for candle-fido2')
provides=('candle')
conflicts=('candle')
options=('!strip' '!debug')
source_x86_64=("candle-\${pkgver}-linux-x64.tar.gz::https://github.com/${repository}/releases/download/cli-v\${pkgver}/candle-\${pkgver}-linux-x64.tar.gz")
source_aarch64=("candle-\${pkgver}-linux-arm64.tar.gz::https://github.com/${repository}/releases/download/cli-v\${pkgver}/candle-\${pkgver}-linux-arm64.tar.gz")
sha256sums_x86_64=('${sha_x64}')
sha256sums_aarch64=('${sha_arm64}')

package() {
  install -Dm755 "\${srcdir}/candle" "\${pkgdir}/usr/bin/candle"
  install -Dm755 "\${srcdir}/candle-fido2" "\${pkgdir}/usr/bin/candle-fido2"
  install -Dm644 "\${srcdir}/LICENSE" "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE"
}
EOF

printf '%s\n' \
  "pkgbase = candle-bin" \
  "	pkgdesc = Candle CLI: wallets, API keys and the MCP server from your terminal" \
  "	pkgver = ${version}" \
  "	pkgrel = 1" \
  "	url = https://candle.tv" \
  "	arch = x86_64" \
  "	arch = aarch64" \
  "	license = MIT" \
  "	optdepends = libfido2: hardware security key support for candle-fido2" \
  "	provides = candle" \
  "	conflicts = candle" \
  "	options = !strip" \
  "	options = !debug" \
  "	source_x86_64 = ${x64_archive}::${base_url}/${x64_archive}" \
  "	sha256sums_x86_64 = ${sha_x64}" \
  "	source_aarch64 = ${arm64_archive}::${base_url}/${arm64_archive}" \
  "	sha256sums_aarch64 = ${sha_arm64}" \
  "" \
  "pkgname = candle-bin" \
  > "${out_dir}/.SRCINFO"

echo "wrote ${out_dir}/PKGBUILD and ${out_dir}/.SRCINFO for candle-bin ${version}"
