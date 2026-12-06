#!/bin/sh
# Builds, signs, installs and self-tests the owner-seat helper. An agent runs it; the owner never
# types anything. The default build is ad-hoc signed and uses the enclave-blob backend: no
# identity, no entitlement, no dialog. Touch ID appears later, only when a key signs.
#
#   scripts/build-owner-seat-helper.sh [--dest DIR] [--list-identities]
#                                      [--identity SHA1 --team-id TEAMID [--profile FILE]]
#
# --dest DIR          install directory (default: $HOME/.config/team-owner-seat)
# --list-identities   prints `security find-identity -v -p codesigning` and exits
# --identity SHA1     signs with that Apple Development / Developer ID identity and the
#                     entitlements (keychain backend). codesign then asks macOS for the private
#                     key: the owner sees the keychain "codesign wants to sign using key…" dialog
#                     and clicks Allow (or Always Allow). With --profile, the helper is wrapped in
#                     a minimal .app bundle carrying the provisioning profile, which restricted
#                     entitlements need; without it the binary may be killed at launch, and the
#                     script falls back to the ad-hoc build.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
dest="$HOME/.config/team-owner-seat"
identity=""; team_id=""; profile=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dest) dest=$2; shift 2 ;;
    --identity) identity=$2; shift 2 ;;
    --team-id) team_id=$2; shift 2 ;;
    --profile) profile=$2; shift 2 ;;
    --list-identities) security find-identity -v -p codesigning; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ "$(uname -s)" = Darwin ] || { echo "macOS only" >&2; exit 1; }
work=$(mktemp -d /private/tmp/owner-seat-build.XXXXXX)
# Installed as TeamCLI: the system Touch ID dialog is titled with the asking program's name.
bin="$work/TeamCLI"
swiftc -O "$here/helpers/owner-seat-keystore.swift" -o "$bin"
mkdir -p "$dest"; chmod 700 "$dest"
if [ -n "$identity" ]; then
  [ -n "$team_id" ] || { echo "--identity needs --team-id" >&2; exit 2; }
  ent="$work/entitlements.plist"
  sed "s/TEAMID/$team_id/g" "$here/helpers/owner-seat-keystore.entitlements" > "$ent"
  if [ -n "$profile" ]; then
    app="$work/TeamCLI.app"
    mkdir -p "$app/Contents/MacOS"
    cp "$bin" "$app/Contents/MacOS/TeamCLI"
    cp "$profile" "$app/Contents/embedded.provisionprofile"
    cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.teamcli.owner-seat-keystore</string>
<key>CFBundleExecutable</key><string>TeamCLI</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleName</key><string>TeamCLI</string>
<key>CFBundleDisplayName</key><string>TeamCLI</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
    codesign --force --options runtime --timestamp=none --entitlements "$ent" --sign "$identity" "$app"
    [ -e "$dest/TeamCLI.app" ] && /usr/bin/trash "$dest/TeamCLI.app"
    cp -R "$app" "$dest/TeamCLI.app"
    ln -sf "$dest/TeamCLI.app/Contents/MacOS/TeamCLI" "$dest/TeamCLI.new"
  else
    codesign --force --options runtime --timestamp=none --entitlements "$ent" --sign "$identity" "$bin"
    cp "$bin" "$dest/TeamCLI.new"
  fi
  if ! "$dest/TeamCLI.new" selftest; then
    echo "the entitled build did not launch (a provisioning profile is likely missing); installing the ad-hoc build" >&2
    /usr/bin/trash "$dest/TeamCLI.new"
    identity=""
  fi
fi
if [ -z "$identity" ]; then
  codesign --force --sign - "$bin"
  cp "$bin" "$dest/TeamCLI.new"
fi
mv -f "$dest/TeamCLI.new" "$dest/TeamCLI"
/usr/bin/trash "$work"
"$dest/TeamCLI" selftest
echo "installed: $dest/TeamCLI"
