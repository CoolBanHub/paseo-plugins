#!/bin/sh
# Runs the token usage tap in Node mode, with the provider's command behind it.
#
# usage: launch.sh <node> <tap.cjs> <socket> <provider> <agent id> <command> [args...]
#
# Paseo starts a provider as [...wrap, command, ...args], so the plugin names
# this script, the Node to run the tap with and the tap itself as the wrap,
# and everything after them is the command Paseo was going to run. `exec`
# replaces this shell with the tap, so the signals Paseo sends the process it
# started still reach the tap.
#
# Paseo strips ELECTRON_RUN_AS_NODE from the environment of what it starts,
# and the plugin runs inside an Electron binary: run plainly, that binary opens
# the app instead of running a script. So the variable is set here, for the
# tap alone. When this script is the one that set it, the tap is told so
# (`--drop-electron-run-as-node`), because the command behind must not
# inherit it: it turns other Electron programs into plain Node. When the
# variable was already there, the command Paseo named needs it (Paseo's own
# built-in Claude CLI is the daemon's binary run as Node), and it stays.
#
# Without the tap there is nothing to account, and the command runs as it
# would have without this plugin.
NODE="$1"
TAP="$2"
shift 2
# Past the socket, the provider and the agent id is the command Paseo was going to run.
if [ ! -f "$TAP" ] || [ ! -x "$NODE" ]; then
  shift 3
  exec "$@"
fi
DROP=
if [ -z "${ELECTRON_RUN_AS_NODE+x}" ]; then
  ELECTRON_RUN_AS_NODE=1
  export ELECTRON_RUN_AS_NODE
  DROP=--drop-electron-run-as-node
fi
exec "$NODE" "$TAP" $DROP -- "$@"
