const path = require('node:path');
module.exports = {
  apps: [{
    name: 'bazzar',
    cwd: __dirname, 
    script: './dist/server.js',
    interpreter: 'node',
    instances: 1, exec_mode: 'fork', 
    autorestart: true, watch: false,
    wait_ready: true, 
    listen_timeout: 45000, kill_timeout: 25000,
    node_args: process.env.BAZZAR_ENV_FILE ? ['--env-file=' + path.resolve(process.env.BAZZAR_ENV_FILE)] : [],
    env_production: { NODE_ENV: 'production', PORT: '3001', TRUST_PROXY: 'loopback' },
  }],
};
