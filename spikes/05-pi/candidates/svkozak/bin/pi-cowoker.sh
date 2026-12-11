#!/bin/sh
exec "$(dirname "$0")/../node_modules/.bin/pi" --no-approve --no-extensions --no-skills --no-prompt-templates --no-context-files "$@"
