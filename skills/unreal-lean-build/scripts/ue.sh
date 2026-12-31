#!/bin/bash
# Runs ue.py with the Python that comes with Unreal Engine 5.9, so nothing else has to be installed.
look_in() { local f; for f in "${1//\\//}"/Engine/Binaries/ThirdParty/Python3/*/Win64/python.exe; do [ -f "$f" ] && python="$f"; done; }
if [ -n "$UE_ROOT" ]; then
  look_in "$UE_ROOT"
else
  # The Epic Games Launcher keeps a list of what it installed. After that, the usual folders.
  list="${ProgramData:-${PROGRAMDATA:-C:/ProgramData}}/Epic/UnrealEngineLauncher/LauncherInstalled.dat"
  root=$(awk -F'"' '/"InstallLocation"/ { place = $4 } /"AppName": *"UE_5\.9"/ { print place; exit }' "${list//\\//}" 2>/dev/null)
  [ -n "$root" ] && look_in "${root//\\\\//}"
  for drive in C D E F G H; do for folder in "" "Program Files/Epic Games/" "Epic Games/"; do
    [ -n "$python" ] || look_in "$drive:/${folder}UE_5.9"
  done; done
fi
[ -n "$python" ] || { echo "ue: Unreal Engine 5.9 not found: set UE_ROOT to the folder that contains Engine/" >&2; exit 1; }
script=ue.py; [ "$1" = selftest ] && script=test.py
exec "$python" -B -X utf8 "${0%/*}/$script" "$@"
