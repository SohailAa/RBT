const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { securityHeaders } = require('../../lib/http-headers');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

const privateCache = 'no-store';
const assetLink = /(["'])\/(app\.js|rcm-ui\.js|reauth-doc\.js|story-art\.js|eba-fx\.js|style\.css)(?:\?v=[^"']+)?\1/g;

function isApiPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/') ||
    pathname === '/s' || pathname.startsWith('/s/');
}

function createWebHandler({
  productionMode = false,
  headers = securityHeaders(productionMode),
  publicRoot = path.resolve(__dirname, '../../public')
} = {}) {
  const index = fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8');
  const versions = Object.fromEntries(Array.from(index.matchAll(assetLink), ([, , file]) => [
    file, createHash('sha256').update(fs.readFileSync(path.join(publicRoot, file))).digest('hex').slice(0, 16)
  ]));
  const manifest = JSON.stringify({ assets: Object.fromEntries(Object.entries(versions).map(
    ([file, version]) => [file, `/${file}?v=${version}`]
  )) });
  const page = index.replace(assetLink, (_, quote, file) => `${quote}/${file}?v=${versions[file]}${quote}`);

  return function serveWeb(req, res, url = new URL(req.url, 'http://localhost')) {
    function reply(status, type, body, cache = privateCache) {
      res.writeHead(status, { ...headers, 'Content-Type': type, 'Cache-Control': cache });
      res.end(req.method === 'HEAD' ? undefined : body);
    }

    if (isApiPath(url.pathname)) return reply(404, MIME['.json'], '{"error":"Unknown endpoint"}');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return reply(405, MIME['.txt'], 'Method not allowed');
    }

    let relative = url.pathname.replace(/^\/+/, '') || 'index.html';
    if (relative === 'website' || relative === 'marketing') relative = 'website.html';
    if (relative === 'index.html') return reply(200, MIME['.html'], page);
    if (relative === 'web-manifest.json') return reply(200, MIME['.json'], manifest);
    if (relative === 'web-healthz') return reply(200, MIME['.json'], '{"ok":true}');
    if (/clinic_.*financial_model|^(?:facility-model|financial-model)$/i.test(relative)) {
      return reply(404, MIME['.txt'], 'Not found');
    }
    const candidate = path.resolve(publicRoot, relative);
    const extension = path.extname(candidate).toLowerCase();
    let data;
    try {
      if (candidate.startsWith(publicRoot + path.sep) && MIME[extension]) {
        const realFile = fs.realpathSync(candidate);
        if (realFile.startsWith(publicRoot + path.sep) && fs.statSync(realFile).isFile()) {
          data = fs.readFileSync(realFile);
        }
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
        return reply(500, MIME['.txt'], 'Internal server error');
      }
    }
    if (!data) return reply(404, MIME['.txt'], 'Not found');
    const immutableAsset = (relative.startsWith('story-scenes/') && ['.jpg', '.jpeg', '.png', '.webp'].includes(extension)) ||
      (relative.startsWith('fonts/') && extension === '.woff2');
    return reply(200, MIME[extension], data, immutableAsset ? 'public, max-age=31536000, immutable' : privateCache);
  };
}

module.exports = { createWebHandler, isApiPath };

if (require.main === module) {
  const serve = createWebHandler({ productionMode: process.env.EBA_PRODUCTION_MODE === '1' });
  const port = Number(process.env.PORT || 3000);
  http.createServer((req, res) => serve(req, res)).listen(port, process.env.EBA_BIND_HOST);
}
