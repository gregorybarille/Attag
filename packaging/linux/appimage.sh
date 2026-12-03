#!/bin/sh
# Builds the AppImage. Tauri's own step works on a real x86_64 host; under
# emulation (Docker on Apple Silicon) the linuxdeploy tools, themselves
# AppImages, cannot start: their ELF header carries AppImage magic bytes the
# emulator refuses, and nested extract-and-run fails. Then each tool is
# extracted once and linuxdeploy is run by hand on the AppDir Tauri prepared.
set -eu
ROOT="$PWD"
B=src-tauri/target/release/bundle/appimage
if npm run tauri build -- --bundles appimage && ls "$B"/*.AppImage >/dev/null 2>&1; then
  exit 0
fi
echo "Tauri's AppImage step failed; running linuxdeploy from extracted tools."
unset APPIMAGE_EXTRACT_AND_RUN
T="$PWD/$B/tools"
cd "$T"
for f in *.AppImage; do
  [ -d "$f.d" ] && continue
  printf '\0\0\0' | dd of="$f" bs=1 seek=8 conv=notrunc 2>/dev/null
  ./"$f" --appimage-extract >/dev/null
  mv squashfs-root "$f.d"
  printf '#!/bin/sh\nexec "%s/%s.d/AppRun" "$@"\n' "$T" "$f" > "$f"
  chmod +x "$f"
done
cd ..
VERSION=$(node -p "require('$ROOT/src-tauri/tauri.conf.json').version")
PATH="$T:$PATH" LDAI_OUTPUT="Attag_${VERSION}_amd64.AppImage" \
  "$T"/linuxdeploy-*-x86_64.AppImage --appdir Attag.AppDir --plugin gtk --output appimage
ls -l ./*.AppImage
