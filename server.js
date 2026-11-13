const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;

const MIME = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.ico':'image/x-icon' };

// FIX (BUG-20, 9/4): the Claude API proxy below had no rate limiting at all -- a runaway
// client-side loop, a stuck retry, or a misbehaving hub could hammer this endpoint with no
// limit, running up the bill on a single shared Anthropic key. This is a simple in-memory
// sliding-window limiter per client IP: no new dependency, and correct for how this app is
// actually deployed -- package.json runs `node server.js` as one long-lived process (not a
// horizontally-scaled or serverless fleet), so one process's memory is the whole picture. If
// that ever changes, this in-memory map would need to move to something shared (e.g. Redis),
// since each instance would otherwise keep its own separate counters.
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 20;     // per IP, per window -- generous for real staff usage, tight enough to stop a runaway loop
const rateLimitHits = new Map(); // ip -> array of request timestamps (ms) within the current window

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

// 11/13/26 (calibration): the AI proxy only answers requests made from this site's own pages.
// Browsers always send an Origin header on a cross-site POST, so another website (or a page
// someone saved to their computer) can no longer use Thrive's Anthropic key through this
// endpoint. This is not a substitute for sign-in -- a script outside a browser can still fake
// the header -- but it closes the easy path until staff logins are in place.
function sameSiteRequest(req) {
  const host = req.headers.host;
  const src = req.headers.origin || req.headers.referer;
  if (!host || !src) return false;
  try { return new URL(src).host === host; } catch (e) { return false; }
}
const MAX_BODY_BYTES = 400 * 1024; // a full note plus its prompt is well under this

function isRateLimited(ip) {
  const now = Date.now();
  let hits = rateLimitHits.get(ip) || [];
  hits = hits.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimitHits.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateLimitHits.set(ip, hits);
  return false;
}

// Periodic sweep so long-idle IPs don't sit in memory forever. unref() keeps this timer from
// holding the process open on its own.
setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of rateLimitHits) {
    const fresh = hits.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
    if (fresh.length) rateLimitHits.set(ip, fresh);
    else rateLimitHits.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS).unref();

const server = http.createServer(async (req, res) => {
  // API proxy
  if (req.method === 'POST' && req.url === '/functions/claude') {
    const clientIp = getClientIp(req);
    if (isRateLimited(clientIp)) {
      res.writeHead(429, {'Content-Type':'application/json', 'Retry-After': String(RATE_LIMIT_WINDOW_MS / 1000)});
      return res.end(JSON.stringify({error:'Too many requests to the AI proxy from this connection -- please wait a moment and try again.'}));
    }
    if (!sameSiteRequest(req)) {
      res.writeHead(403, {'Content-Type':'application/json'});
      return res.end(JSON.stringify({error:'This service only answers requests from the Thrive Clinical Tools pages.'}));
    }
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      res.writeHead(500, {'Content-Type':'application/json'});
      return res.end(JSON.stringify({error:'API key not configured on server.'}));
    }
    let body = '';
    let tooBig = false;
    req.on('data', chunk => {
      if (tooBig) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        tooBig = true;
        res.writeHead(413, {'Content-Type':'application/json'});
        res.end(JSON.stringify({error:'Request too large.'}));
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (tooBig) return;
      try {
        const parsed = JSON.parse(body);
        // Wrap the system prompt as a cacheable content block. Our system
        // prompts (DAP note, risk scan, linkage, treatment plan) are large
        // and identical across repeated calls, so this lets Anthropic cache
        // them instead of reprocessing the full prompt on every request.
        const cachedSystem = typeof parsed.system === 'string'
          ? [{ type: 'text', text: parsed.system, cache_control: { type: 'ephemeral' } }]
          : parsed.system;
        const r = await fetch('https://api.anthropic.com/v1/messages', {
          method:'POST',
          headers:{'Content-Type':'application/json','x-api-key':apiKey,'anthropic-version':'2023-06-01'},
          body: JSON.stringify({model:'claude-sonnet-4-6',max_tokens:6000,messages:parsed.messages,system:cachedSystem})
        });
        const data = await r.json();
        res.writeHead(r.status, {'Content-Type':'application/json'});
        res.end(JSON.stringify(data));
      } catch(e) {
        res.writeHead(500, {'Content-Type':'application/json'});
        res.end(JSON.stringify({error:'Server error: '+e.message}));
      }
    });
    return;
  }

  // Static files
  // ARCHIVE BLOCK (10/23/26): retired tools (Treatment Plan Builder, SLI 2.0 Assessment)
  // live in Archive/ so the code stays in the repo, but nothing there is served to staff.
  // The URL is decoded and normalized first so tricks like /x/../archive/ or %2e%2e
  // can't get around the check, and the query string is dropped (it used to be treated
  // as part of the filename, so index.html?x=1 returned 404).
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); }
  catch (e) { res.writeHead(400); return res.end('Bad request'); }
  urlPath = path.posix.normalize(urlPath);
  // Case-insensitive on purpose: the folder is "Archive" in GitHub, and Linux treats
  // /Archive and /archive as different paths -- this blocks every capitalization.
  const lowerPath = urlPath.toLowerCase();
  if (lowerPath === '/archive' || lowerPath.startsWith('/archive/')) {
    res.writeHead(404);
    return res.end('Not found');
  }
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(__dirname, urlPath);
  // Never serve anything outside the app folder.
  if (!filePath.startsWith(__dirname + path.sep)) {
    res.writeHead(404);
    return res.end('Not found');
  }
  const ext = path.extname(filePath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    // Basic hardening headers (11/13/26): no MIME sniffing, no framing by other sites, and
    // don't leak full page URLs to other sites.
    res.writeHead(200, {
      'Content-Type': MIME[ext]||'text/plain',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, () => console.log('Thrive Tools running on port ' + PORT));
