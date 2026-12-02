#!/usr/bin/env bash
# Regenerates tests/fixtures/: one short tagged file per supported format.
# Needs ffmpeg. Audio comes from ffmpeg; tags are written by
# src-tauri/examples/make_fixtures.rs with lofty's concrete tag types.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=tests/fixtures
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT"

src=(-f lavfi -i "sine=frequency=440:duration=1" -ac 1 -ar 44100 -map_metadata -1 -y -loglevel error)
ffmpeg "${src[@]}" -c:a libmp3lame -b:a 64k -id3v2_version 0 -write_id3v1 0 "$OUT/sample.mp3"
ffmpeg "${src[@]}" -c:a flac "$OUT/sample.flac"
ffmpeg "${src[@]}" -c:a aac -b:a 64k "$OUT/sample.m4a"
ffmpeg -f lavfi -i "sine=frequency=440:duration=1" -ac 2 -ar 44100 -map_metadata -1 -y -loglevel error -c:a vorbis -strict -2 "$OUT/sample.ogg"
ffmpeg -f lavfi -i "sine=frequency=440:duration=1" -ac 1 -ar 48000 -map_metadata -1 -y -loglevel error -c:a libopus -b:a 32k "$OUT/sample.opus"
ffmpeg "${src[@]}" -c:a pcm_s16le -t 0.2 "$OUT/sample.wav"
ffmpeg "${src[@]}" -c:a pcm_s16be -t 0.2 "$OUT/sample.aiff"
ffmpeg -f lavfi -i "color=c=red:s=16x16" -frames:v 1 -y -loglevel error "$TMP/cover.jpg"
# Not audio: must land in the error list, never stop an import.
printf 'ID3\003\000\000\000\000\000\020garbage' > "$OUT/corrupt.mp3"

cargo run --quiet --manifest-path src-tauri/Cargo.toml --example make_fixtures -- "$OUT" "$TMP/cover.jpg"
ls -la "$OUT"
