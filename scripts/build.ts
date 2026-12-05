import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const dist = join(root, 'dist');
const asset = 'archon-provider-acp-linux-x64';
const outfile = join(dist, asset);

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const build = Bun.spawnSync(
  [
    process.execPath,
    'build',
    '--compile',
    '--target=bun-linux-x64',
    join(root, 'src', 'index.ts'),
    '--outfile',
    outfile,
  ],
  { cwd: root, stdout: 'inherit', stderr: 'inherit' }
);
if (build.exitCode !== 0) {
  throw new Error(`bun build failed with exit code ${String(build.exitCode)}`);
}

const digest = createHash('sha256').update(readFileSync(outfile)).digest('hex');
writeFileSync(join(dist, 'checksums.txt'), `${digest}  ${asset}\n`);
process.stdout.write(`built ${asset}\nsha256 ${digest}\n`);
