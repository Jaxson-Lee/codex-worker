#!/bin/sh
set -eu
target=vscode
if [ "$#" -ne 0 ]; then
  if [ "$#" -ne 2 ] || [ "$1" != --target ]; then
    echo "Usage: sh install.sh [--target vscode|antigravity|cursor|all]" >&2
    exit 2
  fi
  target=$2
fi
case "$target" in
  all) set -- vscode antigravity cursor ;;
  vscode|antigravity|cursor) set -- "$target" ;;
  *) echo "Unknown target: $target" >&2; exit 2 ;;
esac

src=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
for editor do
  directory="$HOME/.$editor/extensions"
  mkdir -p "$directory"
  link="$directory/jaxson-lee.codex-worker-monitor-1.2.0"
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$src" ]; then continue; fi
  if [ -e "$link" ] || [ -L "$link" ]; then
    echo "Destination already exists: $link" >&2
    exit 1
  fi
  ln -s "$src" "$link"
  echo "$link -> $src"
done
