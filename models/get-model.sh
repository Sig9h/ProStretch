#!/bin/sh
# get-model.sh — fetches SCNet-Tran from its authors' release and converts it into the model files the apps pack.
# It asks before downloading anything. What it does, step by step, is at the top of get-model.mjs.
#   sh models/get-model.sh [--yes] [--no-coreml] [--out=<folder>]
# Needs Node.js 22 or later, git, curl and Python 3.11.
set -e
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Node.js 22 or later is needed: https://nodejs.org/"; exit 1; }
exec node get-model.mjs "$@"
