/**
 * Vercel build step: copy only the web app (index.html, css/, js/, assets/)
 * into public/, which vercel.json serves. server/, api/ sources, tests and
 * docs are therefore never downloadable from the site.
 */

import {
  copyFileSync, mkdirSync, readdirSync, rmSync, statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLIC_ROOTS } from '../server/http.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'public');

// Plain recursive copy (fs.cpSync crashes on some Windows paths).
function copy(from, to) {
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) copy(path.join(from, name), path.join(to, name));
  } else {
    copyFileSync(from, to);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const entry of PUBLIC_ROOTS) {
  const name = entry.replace(/\/$/, '');
  copy(path.join(root, name), path.join(out, name));
}
console.log(`Copied ${PUBLIC_ROOTS.join(', ')} to public/`);
