#!/bin/bash
# Only adapt the pack command. The image still owns user switching, all CLI
# arguments, loader installation, its own manifests and the game process.
set -eu
export PATH="${MSM_IMAGE_PATH:?}"
if [[ ${1:-} != install-modrinth-modpack ]] || ! command -v python3 >/dev/null; then
  exec mc-image-helper "$@"
fi
exec python3 -ISB /msm/pack.py "$@"
