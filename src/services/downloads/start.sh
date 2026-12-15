#!/bin/bash
# Read only panel-generated status lines. No commands, URLs or shell fragments
# are evaluated. Keep stdout on Docker's original log stream throughout boot.
set -eu
trap 'exit 0' TERM INT
echo '[MSM] Starting download checks'
exec 3</msm/progress
drain_progress() {
  while IFS= read -r line <&3; do
    printf '[MSM] %s\n' "$line"
  done
}
while true; do
  drain_progress
  if [[ -f /msm/failed ]]; then drain_progress; echo '[MSM] ERROR: download failed' >&2; exit 1; fi
  if [[ -f /msm/ready ]]; then drain_progress; break; fi
  if (( SECONDS >= 7200 )); then echo '[MSM] ERROR: download timed out' >&2; exit 1; fi
  sleep 1
done
exec 3<&-
if [[ -s /msm/client-files ]]; then
  # Let the helper handle force-includes and existing user exclusions.
  export MODRINTH_EXCLUDE_FILES="${MODRINTH_EXCLUDE_FILES:+${MODRINTH_EXCLUDE_FILES},}$(</msm/client-files)"
fi
if [[ -f /msm/pack/curseforge.zip ]]; then
  if [[ -s /msm/pack/cf-client-mods ]]; then
    export CF_EXCLUDE_MODS="${CF_EXCLUDE_MODS:+${CF_EXCLUDE_MODS},}$(</msm/pack/cf-client-mods)"
  fi
  if [[ -s /msm/pack/cf-excludes ]]; then
    export CF_OVERRIDES_EXCLUSIONS="${CF_OVERRIDES_EXCLUSIONS:+${CF_OVERRIDES_EXCLUSIONS},}$(</msm/pack/cf-excludes)"
  fi
  export CF_MODPACK_ZIP=/msm/pack/curseforge.zip CF_DOWNLOADS_REPO=/msm/pack/downloads
fi
if [[ -f /msm/server.jar ]]; then
  export TYPE=CUSTOM FAMILY=VANILLA CUSTOM_SERVER=/msm/server.jar
fi
if [[ -f /msm/installer.jar ]]; then
  case "$TYPE" in
    NEOFORGE) export NEOFORGE_INSTALLER=/msm/installer.jar ;;
    FORGE) export FORGE_INSTALLER=/msm/installer.jar ;;
  esac
fi
if [[ -f /msm/pack/plan.json && -x /msm/bin/mc-image-helper ]]; then
  export MSM_IMAGE_PATH="$PATH"
  export PATH="/msm/bin:$PATH"
fi
echo '[MSM] Starting itzg installer'
exec /image/scripts/start "$@"
