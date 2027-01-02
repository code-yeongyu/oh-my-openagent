#!/bin/zsh
# Builds everything one side needs and records it: build.sh <clean source tree> <bin dir> [<baseline source tree>]
# With a baseline tree row 12 also gets the old helper, hung the same way, to show that the check can fail.
set -euo pipefail
src=${1:A} kit=${0:A:h}
mkdir -p $2; bin=${2:A} old=${3:+${3:A}}
[[ -z "$(ls -A $bin)" ]] || { echo "$bin is not empty"; exit 1; }
export CARGO_TARGET_DIR=$bin.target
crate=$src/crates/omo-computer-backend-macos native=$src/crates/omo-computer-backend-macos/native
cd $src

cargo build --release --locked -p omo-computer-engine
cp $CARGO_TARGET_DIR/release/omo-computer-engine $bin/
for example in input_guard_live live_session; do
  # The baseline has no live_session: its rows then read "no before".
  if [[ -e $crate/examples/$example.rs || -d $crate/examples/$example ]]; then
    cargo build --release --locked -p omo-computer-backend-macos --example $example
    cp $CARGO_TARGET_DIR/release/examples/$example $bin/
  fi
done

helper() { # <source> <out>: with the frameworks the release build names in script/computer-engine-build.ts
  xcrun clang -fobjc-arc -O2 -mmacosx-version-min=14.0 -framework AppKit -framework QuartzCore -framework Foundation \
    -framework CoreGraphics -framework CoreMedia -framework CoreVideo -framework ScreenCaptureKit -framework CoreImage \
    -framework ImageIO -framework UniformTypeIdentifiers -framework AVFoundation $1 -o $2
}
for name in presence capture; do helper $native/omo-computer-$name-helper.m $bin/omo-computer-$name-helper; done

xcrun swiftc -parse-as-library -o $bin/guard-fixture $src/script/qa/computer/probes/hosted-macos-guard-fixture.swift
xcrun swiftc -parse-as-library -o $bin/qa-windows $kit/native/windows.swift
xcrun clang -fobjc-arc -framework AppKit -framework ApplicationServices -framework Carbon -framework IOKit $kit/native/desk.m -o $bin/desk

if [[ -e $crate/examples/display_presence_helper.m ]]; then
  helper $crate/examples/display_presence_helper.m $bin/qa-presence
  xcrun clang -fobjc-arc -framework AppKit $kit/native/open.m -o $bin/qa-open
fi

hung=$crate/examples/hung_presence_helper.m
if [[ -e $hung ]]; then
  scratch=$(mktemp -d); trap 'rm -rf $scratch' EXIT
  for side in hung ${old:+hung-old}; do
    mkdir -p $scratch/$side/examples $scratch/$side/native $bin/$side
    cp $hung $scratch/$side/examples/
    from=$native; [[ $side == hung-old ]] && from=$old/crates/omo-computer-backend-macos/native
    cp $from/omo-computer-presence-helper.m $scratch/$side/native/
    helper $scratch/$side/examples/hung_presence_helper.m $bin/$side/omo-computer-presence-helper
    cp $bin/omo-computer-engine $bin/omo-computer-capture-helper $bin/$side/
  done

  # The control of row 4: the same guard with a tap that only listens. Built from a copy, so the tree stays clean.
  git -C $src archive HEAD | tar x -C $scratch
  ffi=$scratch/crates/omo-computer-backend-macos/src/guard/os/ffi.rs
  sed -i '' 's/WITHHOLDING: u32 = 0;/WITHHOLDING: u32 = 1;/' $ffi
  grep -q 'WITHHOLDING: u32 = 1;' $ffi
  (cd $scratch && cargo build --release --locked -p omo-computer-backend-macos --example input_guard_live)
  cp $CARGO_TARGET_DIR/release/examples/input_guard_live $bin/input_guard_listen_only
fi

bun $kit/kit.mjs seal $src --bin $bin
