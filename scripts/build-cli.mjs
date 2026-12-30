import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const outDir = path.join(projectRoot, 'dist-cli');

const targets = [
  {
    name: 'Forma CLI',
    entry: path.join(projectRoot, 'src/cli/formaCli.ts'),
    outfile: path.join(outDir, 'forma.mjs'),
  },
  {
    name: 'Forma MCP Server',
    entry: path.join(projectRoot, 'src/cli/mcpServer.ts'),
    outfile: path.join(outDir, 'forma-mcp.mjs'),
  },
];

fs.mkdirSync(outDir, { recursive: true });

for (const target of targets) {
  await esbuild.build({
    entryPoints: [target.entry],
    outfile: target.outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    packages: 'external',
    banner: {
      js: '#!/usr/bin/env node',
    },
    logLevel: 'warning',
  });

  fs.chmodSync(target.outfile, 0o755);
  const { size } = fs.statSync(target.outfile);
  const relOut = path.relative(projectRoot, target.outfile);
  console.log(`Built ${target.name} → ${relOut} (${(size / 1024).toFixed(1)} KB)`);
}
