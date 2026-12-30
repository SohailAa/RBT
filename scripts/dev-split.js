// Local-only same-origin routing for the standalone web and API processes.
const http = require('node:http');
const { spawn } = require('node:child_process');
const { isApiPath } = require('../apps/web/server');

if (process.env.EBA_PRODUCTION_MODE === '1') throw new Error('Use the HTTPS edge to run EBA in production.');
const webPort = 3001;
const apiPort = 3002;
const gatewayPort = Number(process.env.PORT || 3000);
const children = [
  spawn(process.execPath, ['apps/web/server.js'], { stdio: 'inherit', env: { ...process.env, EBA_BIND_HOST: '127.0.0.1', PORT: String(webPort) } }),
  spawn(process.execPath, ['server.js'], { stdio: 'inherit', env: { ...process.env, EBA_BIND_HOST: '127.0.0.1', PORT: String(apiPort), EBA_API_ONLY: '1' } })
];

const gateway = http.createServer((req, res) => {
  const api = isApiPath(new URL(req.url, 'http://localhost').pathname);
  const headers = { ...req.headers };
  for (const header of ['forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for']) delete headers[header];
  if (!api) {
    delete headers.cookie;
    delete headers.authorization;
  }
  const upstream = http.request({ hostname: '127.0.0.1', port: api ? apiPort : webPort, path: req.url, method: req.method, headers },
    response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
  upstream.on('error', () => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end('{"error":"Service unavailable"}');
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});
gateway.listen(gatewayPort, '127.0.0.1', () => console.log(`EBA split development at http://127.0.0.1:${gatewayPort}`));
function stop(code) {
  gateway.close();
  children.forEach(child => child.kill());
  process.exitCode = code;
}
for (const child of children) child.on('exit', code => { if (process.exitCode === undefined) stop(code ?? 1); });
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
