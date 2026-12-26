const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = fs.realpathSync(path.resolve(__dirname, '..'));
const output = path.resolve(root, 'dist');
if (path.dirname(output) !== root || path.basename(output) !== 'dist' ||
    (fs.existsSync(output) && fs.lstatSync(output).isSymbolicLink()) || fs.existsSync(path.join(output, 'uploads'))) {
  throw new Error('Unsafe build output; refusing to remove possible persistent storage');
}
fs.rmSync(output, { recursive: true, force: true });
const result = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc')], { cwd: root, stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status || 1);
for (const name of ['views', 'public']) fs.cpSync(path.join(root, 'src', name), path.join(output, name), {
  recursive: true, filter(source) {
    if (fs.lstatSync(source).isSymbolicLink()) throw new Error('Build assets must not be symlinks');
    return !path.basename(source).startsWith('.');
  },
});
console.log('Compiled JavaScript, EJS and public assets ready');
