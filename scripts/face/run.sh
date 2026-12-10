#!/usr/bin/env bash
# Build the live-face atlas (see README.md). Sets up a private Python env on first use;
# every argument goes to build.py.
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv
  .venv/bin/pip install --quiet --disable-pip-version-check -r requirements.txt
fi
exec .venv/bin/python build.py "$@"
