#!/bin/bash

set -e

# PRODUCTION
 git checkout master
 git pull --ff-only origin master

npm ci
npm run build

BAZZAR_ENV_FILE=/etc/bazzar/backend.env \
pm2 startOrRestart ecosystem.config.js --env production