#!/bin/sh
# Build the pinned Whisper engine for the current host. Models are downloaded by the hub.
set -eu

destination=$(cd "$1" && pwd)
revision=d1be6fde11ac6e0407606b4e42fe72d34add8037
digest=645445da884df6dbd52b30f82d7be7c01d1767c938714e477e786b88d529e9f4
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 \
  "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/$revision" -o "$scratch/source.tar.gz"
"${PYTHON:-python}" - "$scratch/source.tar.gz" "$digest" <<'PYTHON'
import hashlib
import sys
from pathlib import Path
if hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest() != sys.argv[2]:
    raise SystemExit('Whisper source integrity check failed')
PYTHON
mkdir "$scratch/source"
tar -xzf "$scratch/source.tar.gz" --strip-components=1 -C "$scratch/source"
cmake -S "$scratch/source" -B "$scratch/build" -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF
cmake --build "$scratch/build" --config Release --target whisper-server --parallel 2
mkdir -p "$destination/whisper"
engine=$(find "$scratch/build/bin" -type f -name "$2" -print -quit)
if [ -z "$engine" ]; then
  echo "Whisper engine $2 is missing. Build on the release target platform." >&2
  exit 1
fi
cp "$engine" "$destination/whisper/$2"
cp "$scratch/source/LICENSE" "$destination/whisper/LICENSE"
