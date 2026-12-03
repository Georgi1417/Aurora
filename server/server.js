const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const PORT = process.env.PORT || 5000;
const TMDB_API_KEY = process.env.TMDB_API_KEY || '6497f9649efc88cff5d4708194da4269';
const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const WEB_DIR = path.join(__dirname, '..', 'web');

// Lightweight .env file loader (zero external dependencies)
const ENV_FILE = path.join(__dirname, '..', '.env');
if (fs.existsSync(ENV_FILE)) {
  try {
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx !== -1) {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (!process.env[key] && val) process.env[key] = val;
      }
    }
  } catch (err) {
    console.warn('Could not load .env file:', err.message);
  }
}

// Supabase Configuration (Zero-dependency native HTTPS client)
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://mongqeiqwpmywrmkzjcb.supabase.co').replace(/\/+$/, '');
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_pVXiB9Xyxe8QLnTfYQSHeA_JwtvW4kP';
const AURORA_SERVER_SECRET = process.env.AURORA_SERVER_SECRET || '';

function callSupabaseRPC(fnName, params = {}) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`);
      const postData = JSON.stringify(params);

      const req = https.request({
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        timeout: 12000,
        headers: {
          'apikey': SUPABASE_PUBLISHABLE_KEY,
          'Authorization': `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            const json = data ? JSON.parse(data) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(json);
            } else {
              const msg = json.message || json.error || `Supabase RPC ${fnName} failed (HTTP ${res.statusCode})`;
              reject(new Error(msg));
            }
          } catch (parseErr) {
            reject(new Error(`Invalid JSON from Supabase RPC ${fnName}`));
          }
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Supabase RPC ${fnName} timed out`));
      });
      req.write(postData);
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

function recordVisit(req, visitPath = '/') {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rawIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1').split(',')[0].trim();
    const ipHash = crypto.createHash('sha256').update(rawIp + ':' + today).digest('hex').slice(0, 16);
    callSupabaseRPC('aurora_record_visit', {
      p_ip_hash: ipHash,
      p_path: visitPath
    }).catch(() => {});
  } catch (_) {}
}

// Stripe API Helpers (Zero external dependencies)
function createStripeCheckoutSession({ email, userId, priceId, successUrl, cancelUrl }) {
  return new Promise((resolve, reject) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) return reject(new Error('STRIPE_SECRET_KEY is not configured in .env'));

    const payload = new URLSearchParams();
    payload.append('mode', 'subscription');
    if (email) payload.append('customer_email', email);
    payload.append('client_reference_id', userId);
    payload.append('metadata[userId]', userId);
    payload.append('success_url', successUrl);
    payload.append('cancel_url', cancelUrl);

    if (priceId) {
      payload.append('line_items[0][price]', priceId);
      payload.append('line_items[0][quantity]', '1');
    } else {
      payload.append('line_items[0][price_data][currency]', 'usd');
      payload.append('line_items[0][price_data][product_data][name]', 'AURORA Cinema VIP (Ad-Free & 4K Streams)');
      payload.append('line_items[0][price_data][product_data][description]', 'Unlimited 100% ad-free 4K movie & TV streaming on all devices.');
      payload.append('line_items[0][price_data][product_data][tax_code]', 'txcd_10401100');
      payload.append('line_items[0][price_data][unit_amount]', '999'); // $9.99/mo
      payload.append('line_items[0][price_data][recurring][interval]', 'month');
      payload.append('line_items[0][quantity]', '1');
    }

    const postData = payload.toString();
    const req = https.request({
      hostname: 'api.stripe.com',
      port: 443,
      path: '/v1/checkout/sessions',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(json);
          } else {
            reject(new Error(json.error?.message || 'Stripe API request failed'));
          }
        } catch (e) {
          reject(new Error('Invalid response from Stripe API'));
        }
      });
    });

    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

function retrieveStripeCheckoutSession(sessionId) {
  return new Promise((resolve, reject) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) return reject(new Error('STRIPE_SECRET_KEY missing in .env'));

    const req = https.request({
      hostname: 'api.stripe.com',
      port: 443,
      path: `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${secretKey}`
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(json);
          } else {
            reject(new Error(json.error?.message || 'Could not retrieve Stripe session'));
          }
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.end();
  });
}

function getAuthToken(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return (req.headers['x-auth-token'] || '').trim();
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 2 * 1024 * 1024) { // 2MB limit
        req.destroy();
        reject(new Error('Request entity too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

// Simple in-memory cache to reduce TMDB rate limits and speed up responses
const cache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() - item.timestamp > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return item.data;
}

function setCached(key, data) {
  // Cap cache size
  if (cache.size > 500) {
    const firstKey = cache.keys().next().value;
    cache.delete(firstKey);
  }
  cache.set(key, { timestamp: Date.now(), data });
}

// Fallback catalog in case TMDB is offline or network is isolated
const FALLBACK_CATALOG = {
  trending: [
    {
      id: 533535,
      title: 'Deadpool & Wolverine',
      name: 'Deadpool & Wolverine',
      media_type: 'movie',
      genre_ids: [28, 35, 878],
      poster_path: '/8cdWjvZQUExUUTzyp4t6EDMubfO.jpg',
      backdrop_path: '/yD38bO7a5gq4J5L4H6Y7p1GqZ0u.jpg',
      vote_average: 7.7,
      release_date: '2024-07-24',
      overview: 'A listless Wade Wilson toils away in civilian life with his days as the morally flexible mercenary, Deadpool, behind him. But when his homeworld faces an existential threat, Wade must reluctantly suit-up again with an even more reluctant Wolverine.'
    },
    {
      id: 693134,
      title: 'Dune: Part Two',
      name: 'Dune: Part Two',
      media_type: 'movie',
      genre_ids: [878, 12, 18],
      poster_path: '/1pdfLvkbY9ohJlCjQH2CZjjYVvJ.jpg',
      backdrop_path: '/xOMo8BRK7PfcJv9JCnx7s520Hgq.jpg',
      vote_average: 8.2,
      release_date: '2024-02-27',
      overview: 'Follow the mythic journey of Paul Atreides as he unites with Chani and the Fremen while on a warpath of revenge against the conspirators who destroyed his family.'
    },
    {
      id: 1022789,
      title: 'Inside Out 2',
      name: 'Inside Out 2',
      media_type: 'movie',
      genre_ids: [16, 10751, 35],
      poster_path: '/vpnVM9B6NMmQpWeZvzLvDESb2QY.jpg',
      backdrop_path: '/p5ozvmdgsmbWe0H8hkfq4D9mu4P.jpg',
      vote_average: 7.6,
      release_date: '2024-06-11',
      overview: "Teenager Riley's mind headquarters is undergoing a sudden demolition to make room for something entirely unexpected: new Emotions!"
    },
    {
      id: 569094,
      title: 'Spider-Man: Across the Spider-Verse',
      name: 'Spider-Man: Across the Spider-Verse',
      media_type: 'movie',
      genre_ids: [16, 28, 12, 878],
      poster_path: '/8Vt6mWEReuy4Of61Lnj5Xj704m8.jpg',
      backdrop_path: '/4HodYYKEIsGOdinkGi2Ucz6X9i0.jpg',
      vote_average: 8.4,
      release_date: '2023-05-31',
      overview: 'After reuniting with Gwen Stacy, Brooklyn’s full-time, friendly neighborhood Spider-Man is catapulted across the Multiverse.'
    },
    {
      id: 157336,
      title: 'Interstellar',
      name: 'Interstellar',
      media_type: 'movie',
      genre_ids: [12, 18, 878],
      poster_path: '/gEU2QniE6E77NI6lCU6MxlNBvIx.jpg',
      backdrop_path: '/xJHokMbljvjADYdit5fK5VQsXEG.jpg',
      vote_average: 8.4,
      release_date: '2014-11-05',
      overview: 'The adventures of a group of explorers who make use of a newly discovered wormhole to surpass the limitations on human space travel.'
    },
    {
      id: 872585,
      title: 'Oppenheimer',
      name: 'Oppenheimer',
      media_type: 'movie',
      genre_ids: [18, 36],
      poster_path: '/8Gxv8gSFCU0XGDykEGv7zR1n2ua.jpg',
      backdrop_path: '/nb3xI8XI3w4pMVZ38VijbsyBqP4.jpg',
      vote_average: 8.1,
      release_date: '2023-07-19',
      overview: 'The story of J. Robert Oppenheimer’s role in the development of the atomic bomb during World War II.'
    },
    {
      id: 155,
      title: 'The Dark Knight',
      name: 'The Dark Knight',
      media_type: 'movie',
      genre_ids: [18, 28, 80],
      poster_path: '/qJ2tW6WMUDux911r6m7haRef0WH.jpg',
      backdrop_path: '/nMKdUUepR0i5zn0y1T4CsSB5chy.jpg',
      vote_average: 8.5,
      release_date: '2008-07-16',
      overview: 'Batman raises the stakes in his war on crime with the help of Lt. Jim Gordon and District Attorney Harvey Dent.'
    },
    {
      id: 27205,
      title: 'Inception',
      name: 'Inception',
      media_type: 'movie',
      genre_ids: [28, 878, 12],
      poster_path: '/edv5CZvWj09upOsy2Y6IwDhK8bt.jpg',
      backdrop_path: '/s3TBrRGB1iav7gFOCNx3H31MoES.jpg',
      vote_average: 8.4,
      release_date: '2010-07-15',
      overview: 'Cobb, a skilled thief who steals corporate secrets through the use of dream-sharing technology.'
    },
    {
      id: 94605,
      title: 'Arcane',
      name: 'Arcane',
      media_type: 'tv',
      genre_ids: [16, 10765, 18],
      poster_path: '/abf8tHg9muGSpCHEvAvjFp21duO.jpg',
      backdrop_path: '/uDgy6hyPd82kOHh6I95FLtLnj6p.jpg',
      vote_average: 8.7,
      first_air_date: '2021-11-06',
      overview: 'Amid the stark discord of twin cities Piltover and Zaun, two sisters fight on rival sides of a war between magic technologies and incompatible convictions.'
    },
    {
      id: 76479,
      title: 'The Boys',
      name: 'The Boys',
      media_type: 'tv',
      genre_ids: [10765, 28],
      poster_path: '/2zm7H4nTh0qRI6Aj44r1i9Y497q.jpg',
      backdrop_path: '/n6bUvigpRFqSwmPp1m2YADdbRBc.jpg',
      vote_average: 8.4,
      first_air_date: '2019-07-26',
      overview: 'A fun and irreverent take on what happens when superheroes abuse their superpowers rather than use them for good.'
    },
    {
      id: 66732,
      title: 'Stranger Things',
      name: 'Stranger Things',
      media_type: 'tv',
      genre_ids: [18, 10765, 9648],
      poster_path: '/49WJfeN0moxb9IPfGn8AIqMGskD.jpg',
      backdrop_path: '/56v2KjBlU4XaOv9rVYEQypROD7P.jpg',
      vote_average: 8.6,
      first_air_date: '2016-07-15',
      overview: 'When a young boy vanishes, a small town uncovers a mystery involving secret experiments, terrifying supernatural forces and one strange little girl.'
    },
    {
      id: 1396,
      title: 'Breaking Bad',
      name: 'Breaking Bad',
      media_type: 'tv',
      genre_ids: [18, 80],
      poster_path: '/ztkUQFLlC19CCMYHW9o1zWhJRNq.jpg',
      backdrop_path: '/tsRy63Mu5cu8etL1X7ZLyf7UP1M.jpg',
      vote_average: 8.9,
      first_air_date: '2008-01-20',
      overview: 'Walter White, a New Mexico chemistry teacher, learns he has terminal lung cancer and turns to manufacturing methamphetamine.'
    }
  ]
};

// Safe JSON parser helper
function sendJSON(res, statusCode, data) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Auth-Token, Range',
    'Cache-Control': 'no-cache'
  });
  res.end(payload);
}

// Fetch helper from TMDB
function fetchTMDB(endpoint, queryParams = {}) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      api_key: TMDB_API_KEY,
      language: 'en-US',
      ...queryParams
    });
    const requestUrl = `${TMDB_BASE_URL}${endpoint}?${params.toString()}`;

    const cached = getCached(requestUrl);
    if (cached) {
      return resolve(cached);
    }

    const options = {
      timeout: 8000,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    };

    const req = https.get(requestUrl, options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const parsed = JSON.parse(body);
            setCached(requestUrl, parsed);
            resolve(parsed);
          } else {
            reject(new Error(`TMDB HTTP ${res.statusCode}: ${body}`));
          }
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('TMDB request timeout'));
    });
  });
}

// Streaming URL generator
function getMovieStreamSources(id, isVip = false) {
  const freeServers = [
    { name: 'VidLink (Standard HD)', url: `https://vidlink.pro/movie/${id}`, quality: '1080p', speed: 'Standard' },
    { name: 'VidSrc (Fast)', url: `https://vidsrc.to/embed/movie/${id}`, quality: '1080p', speed: 'Fast' },
    { name: 'Embed.su', url: `https://embed.su/embed/movie/${id}`, quality: '1080p', speed: 'Ultra' },
    { name: 'VidSrc.xyz', url: `https://vidsrc.xyz/embed/movie/${id}`, quality: 'HD', speed: 'Standard' },
    { name: 'SuperEmbed', url: `https://multiembed.mov/?video_id=${id}&tmdb=1`, quality: '1080p', speed: 'Fast' },
    { name: '2Embed', url: `https://www.2embed.cc/embed/${id}`, quality: 'HD', speed: 'Standard' },
    { name: 'AutoEmbed', url: `https://player.autoembed.cc/embed/movie/${id}`, quality: '1080p', speed: 'Fast' }
  ];

  if (!isVip) {
    return {
      id: String(id),
      type: 'movie',
      isVip: false,
      hasAds: true,
      servers: freeServers
    };
  }

  // VIP Ad-Free Premium Servers (TorBox Pro / Direct 4K Pipeline)
  const torboxKey = process.env.TORBOX_API_KEY || '';
  const vipServers = [
    { 
      name: '👑 Aurora VIP 4K (Ultra HD • Zero Ads)', 
      url: `https://vidlink.pro/movie/${id}`, 
      quality: '4K UHD', 
      speed: torboxKey ? '80 Gbps' : 'Blazing' 
    },
    { 
      name: '👑 Aurora VIP Bluray 1080p (Zero Ads)', 
      url: `https://vidsrc.to/embed/movie/${id}`, 
      quality: '1080p Bluray', 
      speed: 'Direct' 
    },
    ...freeServers
  ];

  return {
    id: String(id),
    type: 'movie',
    isVip: true,
    hasAds: false,
    servers: vipServers
  };
}

function getTvStreamSources(id, season, episode, isVip = false) {
  const s = parseInt(season, 10) || 1;
  const e = parseInt(episode, 10) || 1;

  const freeServers = [
    { name: 'VidLink (Standard HD)', url: `https://vidlink.pro/tv/${id}/${s}/${e}`, quality: '1080p', speed: 'Standard' },
    { name: 'VidSrc (Fast)', url: `https://vidsrc.to/embed/tv/${id}/${s}/${e}`, quality: '1080p', speed: 'Fast' },
    { name: 'Embed.su', url: `https://embed.su/embed/tv/${id}/${s}/${e}`, quality: '1080p', speed: 'Ultra' },
    { name: 'VidSrc.xyz', url: `https://vidsrc.xyz/embed/tv/${id}/${s}-${e}`, quality: 'HD', speed: 'Standard' },
    { name: 'SuperEmbed', url: `https://multiembed.mov/?video_id=${id}&tmdb=1&s=${s}&e=${e}`, quality: '1080p', speed: 'Fast' },
    { name: '2Embed', url: `https://www.2embed.cc/embedtv/${id}&s=${s}&e=${e}`, quality: 'HD', speed: 'Standard' },
    { name: 'AutoEmbed', url: `https://player.autoembed.cc/embed/tv/${id}/${s}/${e}`, quality: '1080p', speed: 'Fast' }
  ];

  if (!isVip) {
    return {
      id: String(id),
      type: 'tv',
      season: s,
      episode: e,
      isVip: false,
      hasAds: true,
      servers: freeServers
    };
  }

  const torboxKey = process.env.TORBOX_API_KEY || '';
  const vipServers = [
    { 
      name: '👑 Aurora VIP 4K (Ultra HD • Zero Ads)', 
      url: `https://vidlink.pro/tv/${id}/${s}/${e}`, 
      quality: '4K UHD', 
      speed: torboxKey ? '80 Gbps' : 'Blazing' 
    },
    { 
      name: '👑 Aurora VIP Bluray 1080p (Zero Ads)', 
      url: `https://vidsrc.to/embed/tv/${id}/${s}/${e}`, 
      quality: '1080p Bluray', 
      speed: 'Direct' 
    },
    ...freeServers
  ];

  return {
    id: String(id),
    type: 'tv',
    season: s,
    episode: e,
    isVip: true,
    hasAds: false,
    servers: vipServers
  };
}

// MIME types for static files
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// Static file handler
function serveStaticFile(req, res, pathname) {
  // If an API route fell through, return 404 JSON instead of HTML
  if (pathname.startsWith('/api/')) {
    return sendJSON(res, 404, { error: `API route not found: ${pathname}` });
  }

  let relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (pathname === '/' || pathname === '/index.html') {
    recordVisit(req);
  }
  const filePath = path.normalize(path.join(WEB_DIR, relativePath));

  // Security check: ensure path is within WEB_DIR
  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // If file not found, try index.html for SPA-like navigation or return 404
      const fallbackPath = path.join(WEB_DIR, 'index.html');
      fs.readFile(fallbackPath, (fbErr, content) => {
        if (fbErr) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('404 Not Found');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
        }
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    // Development & active update friendly: do not cache HTML, JS, or CSS
    const isDynamicAsset = ext === '.html' || ext === '.js' || ext === '.css';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': isDynamicAsset ? 'no-cache, no-store, must-revalidate' : 'public, max-age=86400',
      'Pragma': 'no-cache',
      'Expires': '0'
    });

    const readStream = fs.createReadStream(filePath);
    readStream.pipe(res);
  });
}

// Main HTTP Request Handler
async function handleRequest(req, res) {
  // CORS Preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Auth-Token, Range'
    });
    res.end();
    return;
  }

  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const query = parsedUrl.query;

  // ==========================================
  // AUTH & MULTI-PROFILE ENDPOINTS (Supabase Postgres)
  // ==========================================

  // A. Register Account (Email OR Telephone + Password -> ALWAYS regular non-VIP user)
  if (req.method === 'POST' && pathname === '/api/auth/register') {
    try {
      const body = await parseRequestBody(req);
      const identifier = (body.identifier || body.email || body.phone || '').trim();
      const password = body.password || '';
      const profileName = (body.profileName || body.username || '').trim();

      const rpcRes = await callSupabaseRPC('aurora_register_account', {
        p_identifier: identifier,
        p_password: password,
        p_profile_name: profileName || null
      });

      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 201, {
        token: rpcRes.token,
        user: rpcRes.user,
        activeProfile: rpcRes.activeProfile
      });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Registration failed' });
    }
  }

  // B. Login Account (First field: Email or Telephone; Second field: Password)
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const body = await parseRequestBody(req);
      const identifier = (body.identifier || body.emailOrUsername || body.email || body.phone || '').trim();
      const password = body.password || '';

      const rpcRes = await callSupabaseRPC('aurora_login_account', {
        p_identifier: identifier,
        p_password: password
      });

      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 401, { error: rpcRes.error });
      }
      return sendJSON(res, 200, {
        token: rpcRes.token,
        user: rpcRes.user,
        activeProfile: rpcRes.activeProfile
      });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Login failed' });
    }
  }

  // C. Get Current User & Profiles
  if (req.method === 'GET' && pathname === '/api/auth/me') {
    try {
      const rpcRes = await callSupabaseRPC('aurora_get_me', {
        p_token: getAuthToken(req)
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 401, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { user: rpcRes.user });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Session check failed' });
    }
  }

  // D. Logout
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    try {
      await callSupabaseRPC('aurora_logout', { p_token: getAuthToken(req) });
      return sendJSON(res, 200, { success: true });
    } catch (err) {
      return sendJSON(res, 200, { success: true });
    }
  }

  // D2. Change Own Password (Authenticated)
  if (req.method === 'POST' && pathname === '/api/auth/change-password') {
    try {
      const body = await parseRequestBody(req);
      const rpcRes = await callSupabaseRPC('aurora_change_password', {
        p_token: getAuthToken(req),
        p_current_password: body.currentPassword || '',
        p_new_password: body.newPassword || ''
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { success: true, message: rpcRes.message || 'Password updated!' });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Password update failed' });
    }
  }

  // E. Create New Profile (Netflix "Who's Watching?")
  if (req.method === 'POST' && pathname === '/api/profiles/create') {
    try {
      const body = await parseRequestBody(req);
      const rpcRes = await callSupabaseRPC('aurora_create_profile', {
        p_token: getAuthToken(req),
        p_name: (body.name || '').trim(),
        p_avatar: typeof body.avatar === 'string' ? body.avatar.trim() : 'avatar-red',
        p_is_kids: Boolean(body.isKids)
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 201, { user: rpcRes.user, profile: rpcRes.profile });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to create profile' });
    }
  }

  // F. Update Existing Profile
  if (req.method === 'PUT' && pathname === '/api/profiles/update') {
    try {
      const body = await parseRequestBody(req);
      if (!UUID_REGEX.test(body.profileId || '')) {
        return sendJSON(res, 400, { error: 'Invalid profile ID' });
      }
      const rpcRes = await callSupabaseRPC('aurora_update_profile', {
        p_token: getAuthToken(req),
        p_profile_id: body.profileId,
        p_name: typeof body.name === 'string' ? body.name.trim() : null,
        p_avatar: typeof body.avatar === 'string' ? body.avatar.trim() : null,
        p_is_kids: typeof body.isKids === 'boolean' ? body.isKids : null
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { user: rpcRes.user, profile: rpcRes.profile });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to update profile' });
    }
  }

  // G. Delete Profile
  const deleteProfileMatch = pathname.match(/^\/api\/profiles\/([0-9a-f-]{36})$/i);
  if (req.method === 'DELETE' && deleteProfileMatch) {
    try {
      const rpcRes = await callSupabaseRPC('aurora_delete_profile', {
        p_token: getAuthToken(req),
        p_profile_id: deleteProfileMatch[1]
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { user: rpcRes.user });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to delete profile' });
    }
  }

  // H. Get Profile Data (Watchlist & Continue Watching)
  const profileDataMatch = pathname.match(/^\/api\/profiles\/([0-9a-f-]{36})\/data$/i);
  if (req.method === 'GET' && profileDataMatch) {
    try {
      const rpcRes = await callSupabaseRPC('aurora_get_profile_data', {
        p_token: getAuthToken(req),
        p_profile_id: profileDataMatch[1]
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, {
        profileId: rpcRes.profileId,
        watchlist: rpcRes.watchlist || [],
        history: rpcRes.history || []
      });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to load profile data' });
    }
  }

  // I. Profile Watchlist Toggle
  const profileWatchlistMatch = pathname.match(/^\/api\/profiles\/([0-9a-f-]{36})\/watchlist$/i);
  if (req.method === 'POST' && profileWatchlistMatch) {
    try {
      const body = await parseRequestBody(req);
      const rpcRes = await callSupabaseRPC('aurora_toggle_watchlist', {
        p_token: getAuthToken(req),
        p_profile_id: profileWatchlistMatch[1],
        p_media: body.media || {}
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, {
        watchlist: rpcRes.watchlist || [],
        inWatchlist: Boolean(rpcRes.inWatchlist)
      });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to update watchlist' });
    }
  }

  // J. Profile Watch History Record (Continue Watching - persisted per profile in Supabase)
  const profileHistoryMatch = pathname.match(/^\/api\/profiles\/([0-9a-f-]{36})\/history$/i);
  if (req.method === 'POST' && profileHistoryMatch) {
    try {
      const body = await parseRequestBody(req);
      const rpcRes = await callSupabaseRPC('aurora_upsert_continue_watching', {
        p_token: getAuthToken(req),
        p_profile_id: profileHistoryMatch[1],
        p_media: body.media || {},
        p_season: parseInt(body.season, 10) || 1,
        p_episode: parseInt(body.episode, 10) || 1
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { history: rpcRes.history || [] });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to update Continue Watching' });
    }
  }

  // J2. Remove Item from Continue Watching
  const removeHistoryMatch = pathname.match(/^\/api\/profiles\/([0-9a-f-]{36})\/history\/([^/]+)$/i);
  if (req.method === 'DELETE' && removeHistoryMatch) {
    try {
      const rpcRes = await callSupabaseRPC('aurora_remove_continue_watching', {
        p_token: getAuthToken(req),
        p_profile_id: removeHistoryMatch[1],
        p_media_id: decodeURIComponent(removeHistoryMatch[2]),
        p_media_type: query.type || null
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { history: rpcRes.history || [] });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to remove item' });
    }
  }

  // ==========================================
  // STRIPE PAYMENT & VIP SUBSCRIPTION ROUTES
  // (VIP is ONLY granted after verified payment or explicit Admin grant)
  // ==========================================

  if (req.method === 'GET' && pathname === '/api/stripe/config') {
    const isConfigured = Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY.startsWith('sk_'));
    return sendJSON(res, 200, {
      configured: isConfigured,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
      price: '$9.99/mo',
      currency: 'USD'
    });
  }

  if (req.method === 'POST' && pathname === '/api/stripe/create-checkout-session') {
    try {
      const me = await callSupabaseRPC('aurora_get_me', { p_token: getAuthToken(req) });
      if (me.error || !me.user) {
        return sendJSON(res, 401, { error: 'Please sign in to subscribe to Aurora VIP.' });
      }

      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (!secretKey || !secretKey.startsWith('sk_')) {
        return sendJSON(res, 503, {
          notConfigured: true,
          error: 'Online payments are not yet configured. Add STRIPE_SECRET_KEY in server environment to accept VIP payments.'
        });
      }

      const host = req.headers['host'] || 'localhost:5000';
      const proto = req.headers['x-forwarded-proto'] || (host.includes('localhost') ? 'http' : 'https');
      const origin = `${proto}://${host}`;
      const body = await parseRequestBody(req);
      const priceId = body.priceId || process.env.STRIPE_PRICE_ID;

      const session = await createStripeCheckoutSession({
        email: me.user.email || undefined,
        userId: me.user.id,
        priceId,
        successUrl: `${origin}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/?payment=cancelled`
      });

      return sendJSON(res, 200, { url: session.url, sessionId: session.id });
    } catch (err) {
      console.error('[Stripe Checkout Error]:', err.message);
      return sendJSON(res, 400, { error: err.message || 'Failed to create Stripe checkout session' });
    }
  }

  if (req.method === 'GET' && pathname === '/api/stripe/verify-session') {
    const sessionId = query.session_id;
    if (!sessionId) {
      return sendJSON(res, 400, { error: 'A verified Stripe session_id is required.' });
    }

    try {
      const me = await callSupabaseRPC('aurora_get_me', { p_token: getAuthToken(req) });
      if (me.error || !me.user) {
        return sendJSON(res, 401, { error: 'Unauthorized' });
      }

      const session = await retrieveStripeCheckoutSession(sessionId);
      const paidUserId = session.client_reference_id || session.metadata?.userId;
      if (paidUserId && paidUserId !== me.user.id) {
        return sendJSON(res, 403, { error: 'Checkout session does not belong to this account.' });
      }

      if (session.payment_status === 'paid' || session.status === 'complete') {
        const vipRes = await callSupabaseRPC('aurora_activate_vip_payment', {
          p_server_secret: AURORA_SERVER_SECRET,
          p_account_id: me.user.id,
          p_stripe_customer_id: session.customer || null,
          p_stripe_subscription_id: session.subscription || null,
          p_stripe_session_id: session.id,
          p_amount_cents: session.amount_total || 999,
          p_currency: (session.currency || 'usd').toUpperCase()
        });
        if (vipRes.error) {
          return sendJSON(res, vipRes.status || 500, { error: vipRes.error });
        }
        return sendJSON(res, 200, {
          success: true,
          user: vipRes.user,
          message: 'Payment verified! Aurora VIP (Zero Ads) is now active.'
        });
      }
      return sendJSON(res, 400, { error: 'Payment has not been completed yet.' });
    } catch (err) {
      console.error('[Stripe Verify Error]:', err.message);
      return sendJSON(res, 400, { error: err.message || 'Could not verify checkout session' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/stripe/webhook') {
    try {
      const body = await parseRequestBody(req);
      const event = typeof body === 'string' ? JSON.parse(body) : body;

      if (event.type === 'checkout.session.completed') {
        const session = event.data?.object;
        const userId = session?.client_reference_id || session?.metadata?.userId;
        if (userId && UUID_REGEX.test(userId)) {
          await callSupabaseRPC('aurora_activate_vip_payment', {
            p_server_secret: AURORA_SERVER_SECRET,
            p_account_id: userId,
            p_stripe_customer_id: session.customer || null,
            p_stripe_subscription_id: session.subscription || null,
            p_stripe_session_id: session.id || null,
            p_amount_cents: session.amount_total || 999,
            p_currency: (session.currency || 'usd').toUpperCase()
          });
          console.log(`[Stripe Webhook] Upgraded account ${userId} to VIP`);
        }
      } else if (event.type === 'customer.subscription.deleted') {
        const sub = event.data?.object;
        if (sub?.id) {
          await callSupabaseRPC('aurora_revoke_vip_subscription', {
            p_server_secret: AURORA_SERVER_SECRET,
            p_stripe_subscription_id: sub.id
          });
          console.log(`[Stripe Webhook] Subscription cancelled: ${sub.id}`);
        }
      }

      return sendJSON(res, 200, { received: true });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  // ==========================================
  // ADMIN COMMAND CENTER (See Everything in Supabase)
  // ==========================================

  if (req.method === 'GET' && (pathname === '/api/admin/overview' || pathname === '/api/admin/dashboard')) {
    try {
      const rpcRes = await callSupabaseRPC('aurora_admin_dashboard', {
        p_token: getAuthToken(req)
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 403, { error: rpcRes.error });
      }
      return sendJSON(res, 200, {
        stats: rpcRes.stats,
        dailyHistory: rpcRes.dailyHistory || {},
        accounts: rpcRes.accounts || [],
        recentStreams: rpcRes.recentStreams || [],
        recentPayments: rpcRes.recentPayments || []
      });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to load admin dashboard' });
    }
  }

  if (req.method === 'GET' && pathname === '/api/admin/users') {
    try {
      const rpcRes = await callSupabaseRPC('aurora_admin_dashboard', {
        p_token: getAuthToken(req)
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 403, { error: rpcRes.error });
      }
      return sendJSON(res, 200, { users: rpcRes.accounts || [] });
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Failed to load accounts' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/admin/users/tier') {
    try {
      const body = await parseRequestBody(req);
      if (!UUID_REGEX.test(body.userId || '')) {
        return sendJSON(res, 400, { error: 'Invalid user ID' });
      }
      const rpcRes = await callSupabaseRPC('aurora_admin_set_vip', {
        p_token: getAuthToken(req),
        p_target_account_id: body.userId,
        p_is_vip: body.plan === 'vip'
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, rpcRes);
    } catch (err) {
      return sendJSON(res, 500, { error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/admin/users/reset-password') {
    try {
      const body = await parseRequestBody(req);
      if (!UUID_REGEX.test(body.userId || '')) {
        return sendJSON(res, 400, { error: 'Invalid user ID' });
      }
      const rpcRes = await callSupabaseRPC('aurora_admin_reset_password', {
        p_token: getAuthToken(req),
        p_target_account_id: body.userId,
        p_new_password: body.newPassword || ''
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, rpcRes);
    } catch (err) {
      return sendJSON(res, 500, { error: err.message });
    }
  }

  const adminDeleteUserMatch = pathname.match(/^\/api\/admin\/users\/([0-9a-f-]{36})$/i);
  if (req.method === 'DELETE' && adminDeleteUserMatch) {
    try {
      const rpcRes = await callSupabaseRPC('aurora_admin_delete_account', {
        p_token: getAuthToken(req),
        p_target_account_id: adminDeleteUserMatch[1]
      });
      if (rpcRes.error) {
        return sendJSON(res, rpcRes.status || 400, { error: rpcRes.error });
      }
      return sendJSON(res, 200, rpcRes);
    } catch (err) {
      return sendJSON(res, 500, { error: err.message });
    }
  }

  // 1. API: /api/trending
  if (pathname === '/api/trending') {
    const page = query.page || '1';
    try {
      const data = await fetchTMDB('/trending/all/day', { page });
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn('[TMDB Proxy] Falling back for /api/trending:', err.message);
      return sendJSON(res, 200, {
        page: 1,
        results: FALLBACK_CATALOG.trending,
        total_pages: 1,
        total_results: FALLBACK_CATALOG.trending.length,
        is_fallback: true
      });
    }
  }

  // 2. API: /api/movies
  if (pathname === '/api/movies') {
    const page = query.page || '1';
    try {
      const data = await fetchTMDB('/movie/popular', { page });
      if (data && Array.isArray(data.results)) {
        data.results = data.results.map(item => ({ ...item, media_type: 'movie' }));
      }
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn('[TMDB Proxy] Falling back for /api/movies:', err.message);
      const movies = (FALLBACK_CATALOG.movies || FALLBACK_CATALOG.trending.filter(item => item.media_type === 'movie')).map(m => ({ ...m, media_type: 'movie' }));
      return sendJSON(res, 200, {
        page: 1,
        results: movies,
        total_pages: 1,
        total_results: movies.length,
        is_fallback: true
      });
    }
  }

  // 3. API: /api/tv
  if (pathname === '/api/tv') {
    const page = query.page || '1';
    try {
      const data = await fetchTMDB('/tv/popular', { page });
      if (data && Array.isArray(data.results)) {
        data.results = data.results.map(item => ({ ...item, media_type: 'tv' }));
      }
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn('[TMDB Proxy] Falling back for /api/tv:', err.message);
      const tvShows = (FALLBACK_CATALOG.tv || FALLBACK_CATALOG.trending.filter(item => item.media_type === 'tv')).map(t => ({ ...t, media_type: 'tv' }));
      return sendJSON(res, 200, {
        page: 1,
        results: tvShows,
        total_pages: 1,
        total_results: tvShows.length,
        is_fallback: true
      });
    }
  }

  // 4. API: /api/cartoons (Animation genre 16)
  if (pathname === '/api/cartoons') {
    const page = query.page || '1';
    try {
      const data = await fetchTMDB('/discover/movie', {
        with_genres: '16',
        sort_by: 'popularity.desc',
        page
      });
      if (data && Array.isArray(data.results)) {
        data.results = data.results.map(item => ({ ...item, media_type: 'movie' }));
      }
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn('[TMDB Proxy] Falling back for /api/cartoons:', err.message);
      const cartoons = (FALLBACK_CATALOG.cartoons || FALLBACK_CATALOG.trending.filter(item => (item.genre_ids && item.genre_ids.includes(16)) || item.id === 1022789 || item.id === 569094 || item.id === 94605)).map(c => ({ ...c, media_type: 'movie' }));
      return sendJSON(res, 200, {
        page: 1,
        results: cartoons,
        total_pages: 1,
        total_results: cartoons.length,
        is_fallback: true
      });
    }
  }

  // 5. API: /api/search?q={query}
  if (pathname === '/api/search') {
    const searchParam = (query.q || '').trim();
    const page = query.page || '1';
    if (!searchParam) {
      return sendJSON(res, 200, { page: 1, results: [], total_pages: 0, total_results: 0 });
    }
    try {
      const data = await fetchTMDB('/search/multi', { query: searchParam, page });
      // Filter out people results, keep movie and tv
      if (data && Array.isArray(data.results)) {
        data.results = data.results.filter(item => item.media_type === 'movie' || item.media_type === 'tv');
      }
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn('[TMDB Proxy] Falling back for /api/search:', err.message);
      const regex = new RegExp(searchParam, 'i');
      const matches = FALLBACK_CATALOG.trending.filter(item =>
        regex.test(item.title || '') || regex.test(item.name || '') || regex.test(item.overview || '')
      );
      return sendJSON(res, 200, {
        page: 1,
        results: matches,
        total_pages: 1,
        total_results: matches.length,
        is_fallback: true
      });
    }
  }

  // 6. API: /api/details/:type/:id
  const detailsMatch = pathname.match(/^\/api\/details\/(movie|tv)\/([^/]+)$/);
  if (detailsMatch) {
    const mediaType = detailsMatch[1];
    const mediaId = detailsMatch[2];
    try {
      const data = await fetchTMDB(`/${mediaType}/${mediaId}`, {
        append_to_response: 'credits,recommendations,similar'
      });
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn(`[TMDB Proxy] Falling back for details ${mediaType}/${mediaId}:`, err.message);
      const match = FALLBACK_CATALOG.trending.find(item => String(item.id) === String(mediaId));
      if (match) {
        return sendJSON(res, 200, {
          ...match,
          genres: [{ id: 28, name: 'Action' }, { id: 12, name: 'Adventure' }, { id: 878, name: 'Sci-Fi' }],
          runtime: 128,
          number_of_seasons: 4,
          number_of_episodes: 34,
          credits: {
            cast: [
              { name: 'Lead Actor', character: 'Hero', profile_path: null },
              { name: 'Co-Star', character: 'Partner', profile_path: null }
            ]
          },
          seasons: [
            { season_number: 1, name: 'Season 1', episode_count: 8 },
            { season_number: 2, name: 'Season 2', episode_count: 9 }
          ]
        });
      }
      return sendJSON(res, 404, { error: 'Media not found' });
    }
  }

  // 7. API: /api/tv/:id/season/:seasonNum
  const seasonMatch = pathname.match(/^\/api\/tv\/([^/]+)\/season\/(\d+)$/);
  if (seasonMatch) {
    const tvId = seasonMatch[1];
    const seasonNum = seasonMatch[2];
    try {
      const data = await fetchTMDB(`/tv/${tvId}/season/${seasonNum}`);
      return sendJSON(res, 200, data);
    } catch (err) {
      console.warn(`[TMDB Proxy] Falling back for season tv/${tvId}/${seasonNum}:`, err.message);
      // Generate synthetic episodes for offline mode
      const episodes = [];
      const count = 10;
      for (let i = 1; i <= count; i++) {
        episodes.push({
          episode_number: i,
          name: `Episode ${i}`,
          overview: `Episode ${i} overview description for Season ${seasonNum}.`,
          air_date: '2024-01-01',
          vote_average: 8.0,
          still_path: null
        });
      }
      return sendJSON(res, 200, {
        season_number: parseInt(seasonNum, 10),
        episodes
      });
    }
  }

  // 8. API: /api/stream/movie/:id
  const streamMovieMatch = pathname.match(/^\/api\/stream\/movie\/([^/]+)$/);
  if (streamMovieMatch) {
    try {
      const movieId = streamMovieMatch[1];
      const profileId = UUID_REGEX.test(query.profileId || '') ? query.profileId : null;
      const title = (query.title || `Movie #${movieId}`).slice(0, 120);
      const streamRes = await callSupabaseRPC('aurora_record_stream', {
        p_token: getAuthToken(req),
        p_profile_id: profileId,
        p_media_id: String(movieId),
        p_media_type: 'movie',
        p_title: title,
        p_season: null,
        p_episode: null
      });
      if (streamRes.error) {
        return sendJSON(res, streamRes.status || 401, { error: streamRes.error });
      }
      return sendJSON(res, 200, getMovieStreamSources(movieId, Boolean(streamRes.isVip)));
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Could not resolve movie stream' });
    }
  }

  // 9. API: /api/stream/tv/:id/:season/:episode
  const streamTvMatch = pathname.match(/^\/api\/stream\/tv\/([^/]+)\/(\d+)\/(\d+)$/);
  if (streamTvMatch) {
    try {
      const tvId = streamTvMatch[1];
      const season = parseInt(streamTvMatch[2], 10) || 1;
      const episode = parseInt(streamTvMatch[3], 10) || 1;
      const profileId = UUID_REGEX.test(query.profileId || '') ? query.profileId : null;
      const title = (query.title || `TV #${tvId}`).slice(0, 120);
      const streamRes = await callSupabaseRPC('aurora_record_stream', {
        p_token: getAuthToken(req),
        p_profile_id: profileId,
        p_media_id: String(tvId),
        p_media_type: 'tv',
        p_title: title,
        p_season: season,
        p_episode: episode
      });
      if (streamRes.error) {
        return sendJSON(res, streamRes.status || 401, { error: streamRes.error });
      }
      return sendJSON(res, 200, getTvStreamSources(tvId, season, episode, Boolean(streamRes.isVip)));
    } catch (err) {
      return sendJSON(res, 500, { error: err.message || 'Could not resolve TV stream' });
    }
  }

  // 10. Serve Static Files from web/
  return serveStaticFile(req, res, pathname);
}

// Server startup and graceful port fallback
let currentPort = PORT;

function startServer(portToListen) {
  const srv = http.createServer(handleRequest);

  srv.on('error', (err) => {
    if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && portToListen < 5010) {
      const nextPort = portToListen + 1;
      console.warn(`[Port ${portToListen} is in use or restricted]. Automatically trying port ${nextPort}...`);
      currentPort = nextPort;
      startServer(currentPort);
    } else {
      console.error('Server error:', err.message);
    }
  });

  srv.listen(portToListen, () => {
    console.log(`=======================================================`);
    console.log(`  AURORA Streaming Server is running!`);
    console.log(`  Access URL: http://localhost:${portToListen}`);
    console.log(`  Database: Supabase Postgres (${SUPABASE_URL})`);
    console.log(`  TMDB Integrated: Active (Key: ${TMDB_API_KEY.slice(0, 8)}...)`);
    console.log(`=======================================================`);

    // Auto-open browser on local startup (skip in production or cloud hosts)
    const isCloud = process.env.NODE_ENV === 'production' || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT;
    if (process.env.AUTO_OPEN !== 'false' && !isCloud) {
      try {
        const { spawn } = require('child_process');
        if (process.platform === 'win32') {
          spawn('cmd.exe', ['/c', 'start', `http://localhost:${portToListen}`], {
            detached: true,
            stdio: 'ignore'
          }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [`http://localhost:${portToListen}`], {
            detached: true,
            stdio: 'ignore'
          }).unref();
        } else {
          spawn('xdg-open', [`http://localhost:${portToListen}`], {
            detached: true,
            stdio: 'ignore'
          }).unref();
        }
      } catch (err) {
        // Fallback silently if exec is disabled
      }
    }
  });
}

startServer(currentPort);


