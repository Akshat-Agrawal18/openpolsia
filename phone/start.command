#!/bin/sh
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "Please install Node.js from https://nodejs.org, then run this again."; read -r _; exit 1; }
exec node link.mjs
