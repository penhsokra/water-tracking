/**
 * http.js
 * Node server for normal hosting (VPS, Render, Docker…): serves the web app
 * (static files) and the sync API used by the Mini App.
 *
 *   GET/PUT /api/state   see handlers.js createStateHandler
 *   GET     /health      -> "ok"
 *
 * On Vercel this file is not used: static files are served by Vercel and the
 * API runs as functions in api/.
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createStateHandler, MAX_BODY_BYTES } from './handlers.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};
/** Only these paths of the project are public (never server/, data/, .env …). */
export const PUBLIC_ROOTS = ['index.html', 'css/', 'js/', 'assets/'];

/** Read a Node request body (with a size limit) into a Web Request. */
async function toWebRequest(req) {
  let size = 0;
  const chunks = [];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Body too large'), { status: 413 });
      chunks.push(chunk);
    }
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
  }
  return new Request(new URL(req.url, 'http://localhost'), {
    method: req.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
}

async function sendWebResponse(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/**
 * @param {{ store: import('./store.js').FileStore, botToken: string, webRoot: string, log?: Console }} deps
 */
export function createHttpServer({ store, botToken, webRoot, log = console }) {
  const root = path.resolve(webRoot);
  const stateHandler = createStateHandler({ store, botToken, log });

  async function handleStatic(req, res, urlPath) {
    const relative = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
    const file = path.resolve(root, relative);
    const allowed = file.startsWith(root + path.sep)
      && PUBLIC_ROOTS.some((p) => relative === p || (p.endsWith('/') && relative.startsWith(p)));
    if (!allowed) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
  }

  return http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    try {
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ok');
      }
      if (pathname === '/api/state') return await sendWebResponse(res, await stateHandler(await toWebRequest(req)));
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Method not allowed' }));
      }
      return await handleStatic(req, res, pathname);
    } catch (error) {
      if (!error.status) log.error('[http]', error);
      res.writeHead(error.status ?? 500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: error.status ? error.message : 'Server error' }));
    }
  });
}
