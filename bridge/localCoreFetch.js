// Bootstrap must not depend on the network preference it is fetching.
const http = require('node:http');
const https = require('node:https');

function localCoreFetch(input, options = {}) {
  const url = new URL(input);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return Promise.reject(new Error('Core configuration requires a loopback endpoint'));
  }
  const transport = url.protocol === 'https:' ? https : http;
  if (!['http:', 'https:'].includes(url.protocol)) return Promise.reject(new Error('Invalid Core protocol'));
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { method: options.method || 'GET', headers: options.headers,
      agent: false, signal: options.signal }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(
        [204, 205, 304].includes(res.statusCode) ? null : Buffer.concat(chunks),
        { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
module.exports = { localCoreFetch };
