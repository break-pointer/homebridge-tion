#!/bin/bash

source ~/.profile
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

rm -rf ~/.homebridge/experimental/node_modules/homebridge-tion/*
tar -xzvf ~/homebridge-tion-3.0.0.tgz
cp -rf ~/package/* ~/.homebridge/experimental/node_modules/homebridge-tion
rm -rf ~/package
rm -rf ~/homebridge-tion-3.0.0.tgz

# The tarball has no node_modules; install the plugin's runtime dependencies (ws).
cd ~/.homebridge/experimental/node_modules/homebridge-tion
npm install --omit=dev --no-audit --no-fund
cd -

pm2 restart hb-exp