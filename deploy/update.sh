#!/bin/bash

source ~/.profile
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

rm -rf ~/.homebridge/experimental/node_modules/homebridge-tion/*
tar -xzvf ~/homebridge-tion-3.0.1.tgz
cp -rf ~/package/* ~/.homebridge/experimental/node_modules/homebridge-tion
rm -rf ~/package
rm -rf ~/homebridge-tion-3.0.1.tgz

# The tarball has no node_modules; install the plugin's runtime dependencies (ws).
# Use the Node 22 npm (the default PATH npm is Node 16) and skip the dev-tree peer
# resolution, which conflicts over the old ts-transformer-imports/TypeScript pair.
NPM_BIN="$HOME/.nvm/versions/node/v22.23.5/bin/npm"
[ -x "$NPM_BIN" ] || NPM_BIN=npm
cd ~/.homebridge/experimental/node_modules/homebridge-tion
"$NPM_BIN" install --omit=dev --legacy-peer-deps --no-audit --no-fund
cd -

pm2 restart hb-exp
