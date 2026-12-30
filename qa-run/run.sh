#!/bin/bash
# One Escape on the built-in keyboard. Ends by itself after 10 seconds.
set -euo pipefail
cd "$(dirname "$0")"
[ "$(uname -m)" = arm64 ] || { echo "NOT RUN: this needs a Mac with Apple silicon"; exit 2; }
xattr -dr com.apple.quarantine . 2>/dev/null || true
shasum -a 256 -c SHA256SUMS >/dev/null || { echo "NOT RUN: the files are damaged"; exit 2; }
chmod +x input_guard_live fixture omo-computer-presence-helper
echo "MAC $(sysctl -n hw.model) macOS $(sw_vers -productVersion) COMMIT $(cat SHA)"
OMO_COMPUTER_QA_SESSION=1 ./input_guard_live escape-once ./fixture 10
