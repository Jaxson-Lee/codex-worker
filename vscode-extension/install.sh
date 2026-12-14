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
  link="$directory/jaxsonlee1212.codex-worker-monitor"
  if [ -L "$link" ] && [ "$(CDPATH= cd -P "$link" && pwd)" = "$src" ]; then
    :
  elif [ -e "$link" ] || [ -L "$link" ]; then
    echo "Destination already exists: $link" >&2
    exit 1
  else
    ln -s "$src" "$link"
    echo "$link -> $src"
  fi
  for old in "$link"-* "$directory"/jaxson-lee.codex-worker-monitor*; do
    if [ -L "$old" ] && [ "$(CDPATH= cd -P "$old" && pwd)" = "$src" ]; then
      unlink "$old"
    fi
  done
done
