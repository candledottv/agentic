#!/usr/bin/env bash
# Builds Debian (.deb), RPM (.rpm), and Arch Linux (.pkg.tar.zst) packages for the Linux CLI
# release targets from compiled binaries and LICENSE already in <dist dir>. Run by release.yaml
# during packing:
#   scripts/release/build-linux-packages.sh <version> <dist dir> <license path>
#
# Outputs written into <dist dir> (all prefixed with candle- so release.yaml's expected-assets
# guard, SHA256SUMS, provenance attestation, and release upload cover them):
#   candle-<version>-amd64.deb
#   candle-<version>-arm64.deb
#   candle-<version>-x86_64.rpm
#   candle-<version>-aarch64.rpm
#   candle-<version>-1-x86_64.pkg.tar.zst
#   candle-<version>-1-aarch64.pkg.tar.zst
#
# All three formats install candle and candle-fido2 into /usr/bin (mode 0755), LICENSE under the
# standard distro doc/license directory, and declare libfido2 as a recommended/optional dependency.
# No binary stripping is performed because Bun single-file executables carry their payload in an
# appended ELF trailer that strip would destroy.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: build-linux-packages.sh <version> <dist dir> <license path>" >&2
  exit 2
fi

version="$1"
dist="$2"
license_path="$3"

printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || { echo "build-linux-packages.sh: version must be X.Y.Z, got '${version}'" >&2; exit 1; }
[ -d "$dist" ] || { echo "build-linux-packages.sh: dist dir not found: ${dist}" >&2; exit 1; }
[ -f "$license_path" ] || { echo "build-linux-packages.sh: LICENSE not found: ${license_path}" >&2; exit 1; }

command -v dpkg-deb >/dev/null 2>&1 || { echo "build-linux-packages.sh: dpkg-deb is required" >&2; exit 1; }
command -v rpmbuild >/dev/null 2>&1 || { echo "build-linux-packages.sh: rpmbuild is required" >&2; exit 1; }
command -v zstd >/dev/null 2>&1 || { echo "build-linux-packages.sh: zstd is required" >&2; exit 1; }
command -v gzip >/dev/null 2>&1 || { echo "build-linux-packages.sh: gzip is required" >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "build-linux-packages.sh: tar is required" >&2; exit 1; }

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "build-linux-packages.sh: sha256sum or shasum is required" >&2
    exit 1
  fi
}

for target in linux-x64 linux-arm64; do
  [ -f "${dist}/candle-${target}" ] || { echo "build-linux-packages.sh: missing ${dist}/candle-${target}" >&2; exit 1; }
  [ -f "${dist}/candle-fido2-${target}" ] || { echo "build-linux-packages.sh: missing ${dist}/candle-fido2-${target}" >&2; exit 1; }
done

work="$(mktemp -d)"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

build_deb() {
  local target="$1" deb_arch="$2"
  local stage="${work}/deb-${deb_arch}"
  local out="${dist}/candle-${version}-${deb_arch}.deb"
  local installed_size

  mkdir -p "${stage}/DEBIAN" "${stage}/usr/bin" "${stage}/usr/share/doc/candle"
  install -m 0755 "${dist}/candle-${target}" "${stage}/usr/bin/candle"
  install -m 0755 "${dist}/candle-fido2-${target}" "${stage}/usr/bin/candle-fido2"
  install -m 0644 "$license_path" "${stage}/usr/share/doc/candle/LICENSE"

  installed_size="$(du -sk "${stage}/usr" | awk '{print $1}')"
  cat > "${stage}/DEBIAN/control" <<EOF
Package: candle
Version: ${version}
Section: utils
Priority: optional
Architecture: ${deb_arch}
Maintainer: Candle <support@candle.tv>
Homepage: https://candle.tv
Recommends: libfido2-1
Installed-Size: ${installed_size}
Description: Candle CLI: wallets, API keys and the MCP server from your terminal
 Manage Candle API keys, vaults, wallets, trading, and the bundled MCP server
 from your terminal.
EOF

  dpkg-deb --root-owner-group --build "$stage" "$out" >/dev/null
  echo "built ${out}"
}

build_rpm() {
  local target="$1" rpm_arch="$2"
  local top="${work}/rpm-${rpm_arch}"
  local out="${dist}/candle-${version}-${rpm_arch}.rpm"

  mkdir -p "${top}/BUILD" "${top}/RPMS" "${top}/SOURCES" "${top}/SPECS" "${top}/SRPMS"
  install -m 0755 "${dist}/candle-${target}" "${top}/SOURCES/candle"
  install -m 0755 "${dist}/candle-fido2-${target}" "${top}/SOURCES/candle-fido2"
  install -m 0644 "$license_path" "${top}/SOURCES/LICENSE"

  cat > "${top}/SPECS/candle.spec" <<EOF
%global debug_package %{nil}
%global __strip /bin/true
%global __os_install_post %{nil}

Name:           candle
Version:        ${version}
Release:        1
Summary:        Candle CLI: wallets, API keys and the MCP server from your terminal
License:        MIT
URL:            https://candle.tv
AutoReqProv:    no
Recommends:     libfido2

%description
Manage Candle API keys, vaults, wallets, trading, and the bundled MCP server
from your terminal.

%install
mkdir -p %{buildroot}/usr/bin
mkdir -p %{buildroot}/usr/share/licenses/candle
install -m 0755 "%{_sourcedir}/candle" %{buildroot}/usr/bin/candle
install -m 0755 "%{_sourcedir}/candle-fido2" %{buildroot}/usr/bin/candle-fido2
install -m 0644 "%{_sourcedir}/LICENSE" %{buildroot}/usr/share/licenses/candle/LICENSE

%files
%attr(0755, root, root) /usr/bin/candle
%attr(0755, root, root) /usr/bin/candle-fido2
%license /usr/share/licenses/candle/LICENSE
EOF

  rpmbuild --quiet --define "_topdir ${top}" --target "$rpm_arch" -bb "${top}/SPECS/candle.spec"
  local built="${top}/RPMS/${rpm_arch}/candle-${version}-1.${rpm_arch}.rpm"
  [ -f "$built" ] || { echo "build-linux-packages.sh: rpmbuild did not produce ${built}" >&2; exit 1; }
  cp "$built" "$out"
  echo "built ${out}"
}

build_arch() {
  local target="$1" arch_arch="$2"
  local stage="${work}/arch-${arch_arch}"
  local out="${dist}/candle-${version}-1-${arch_arch}.pkg.tar.zst"
  local builddate="${SOURCE_DATE_EPOCH:-$(date +%s)}"
  local installed_size pkginfo_size pkginfo_sha candle_size candle_sha fido2_size fido2_sha license_size license_sha

  mkdir -p "${stage}/usr/bin" "${stage}/usr/share/licenses/candle"
  install -m 0755 "${dist}/candle-${target}" "${stage}/usr/bin/candle"
  install -m 0755 "${dist}/candle-fido2-${target}" "${stage}/usr/bin/candle-fido2"
  install -m 0644 "$license_path" "${stage}/usr/share/licenses/candle/LICENSE"

  candle_size="$(wc -c < "${stage}/usr/bin/candle" | tr -d ' ')"
  fido2_size="$(wc -c < "${stage}/usr/bin/candle-fido2" | tr -d ' ')"
  license_size="$(wc -c < "${stage}/usr/share/licenses/candle/LICENSE" | tr -d ' ')"
  installed_size="$((candle_size + fido2_size + license_size))"

  cat > "${stage}/.PKGINFO" <<EOF
# Generated by build-linux-packages.sh
pkgname = candle
pkgbase = candle
xdata = pkgtype=pkg
pkgver = ${version}-1
pkgdesc = Candle CLI: wallets, API keys and the MCP server from your terminal
url = https://candle.tv
builddate = ${builddate}
packager = Candle <support@candle.tv>
size = ${installed_size}
arch = ${arch_arch}
license = MIT
optdepend = libfido2: security key support
EOF
  chmod 0644 "${stage}/.PKGINFO"

  pkginfo_size="$(wc -c < "${stage}/.PKGINFO" | tr -d ' ')"
  pkginfo_sha="$(sha256_file "${stage}/.PKGINFO")"
  candle_sha="$(sha256_file "${stage}/usr/bin/candle")"
  fido2_sha="$(sha256_file "${stage}/usr/bin/candle-fido2")"
  license_sha="$(sha256_file "${stage}/usr/share/licenses/candle/LICENSE")"

  cat <<EOF | gzip -c -f -n > "${stage}/.MTREE"
#mtree
/set type=file uid=0 gid=0 mode=644
./.PKGINFO time=${builddate}.0 size=${pkginfo_size} sha256digest=${pkginfo_sha}
./usr time=${builddate}.0 mode=755 type=dir
./usr/bin time=${builddate}.0 mode=755 type=dir
./usr/bin/candle time=${builddate}.0 mode=755 size=${candle_size} sha256digest=${candle_sha}
./usr/bin/candle-fido2 time=${builddate}.0 mode=755 size=${fido2_size} sha256digest=${fido2_sha}
./usr/share time=${builddate}.0 mode=755 type=dir
./usr/share/licenses time=${builddate}.0 mode=755 type=dir
./usr/share/licenses/candle time=${builddate}.0 mode=755 type=dir
./usr/share/licenses/candle/LICENSE time=${builddate}.0 mode=644 size=${license_size} sha256digest=${license_sha}
EOF
  chmod 0644 "${stage}/.MTREE"

  # Pack metadata dotfiles first, then usr/, with root ownership and no leading "./".
  if tar --version 2>/dev/null | grep -q "GNU tar"; then
    tar --sort=name --mtime="@${builddate}" --owner=0 --group=0 --numeric-owner \
      -C "$stage" -cf - .PKGINFO .MTREE usr \
      | zstd -q -19 -T0 -o "$out"
  else
    tar --uid 0 --gid 0 --uname root --gname root \
      -C "$stage" -cf - .PKGINFO .MTREE usr \
      | zstd -q -19 -T0 -o "$out"
  fi
  echo "built ${out}"
}

build_deb linux-x64 amd64
build_deb linux-arm64 arm64
build_rpm linux-x64 x86_64
build_rpm linux-arm64 aarch64
build_arch linux-x64 x86_64
build_arch linux-arm64 aarch64
