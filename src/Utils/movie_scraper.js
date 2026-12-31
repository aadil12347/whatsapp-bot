const axios = require('axios');
const cheerio = require('cheerio');
const https = require('https');
const yts = require('yt-search');
const { getDomain, getHostPriority } = require('./domain_manager');

const TMDB_API_KEY = process.env.TMDB_API_KEY || 'fc6d85b3839330e3458701b975195487';

const browserHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 32,
    maxFreeSockets: 16,
    ciphers: [
        'TLS_AES_128_GCM_SHA256',
        'TLS_AES_256_GCM_SHA384',
        'TLS_CHACHA20_POLY1305_SHA256',
        'ECDHE-ECDSA-AES128-GCM-SHA256',
        'ECDHE-RSA-AES128-GCM-SHA256',
        'ECDHE-ECDSA-AES256-GCM-SHA384',
        'ECDHE-RSA-AES256-GCM-SHA384'
    ].join(':'),
    honorCipherOrder: true,
    minVersion: 'TLSv1.2'
});

// Common User-Agent list for rotation on retries
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0'
];

// Common browser headers to bypass Cloudflare/V-Cloud 403 blocks
const HEADERS = {
    'User-Agent': USER_AGENTS[0],
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Ch-Ua': '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1'
};

// NOTE: Old public community proxies (cdn.pixeldrain.eu.cc, pixeldrain.isuru.eu.org) are dead/hanging.
// Use direct PixelDrain API endpoint (supports HTTP Range 206 resume & streaming),
// or override via PIXELDRAIN_PROXY_URL env var if you host your own Cloudflare Worker.
function applyPixeldrainWorkerProxy(url) {
    if (!url || typeof url !== 'string') return url;
    const match = url.match(/(?:pixeldrain\.[a-z]+|pd\d\.sriflix\.online|cdn\.pixeldrain\.eu\.cc|pixeldrain\.isuru\.eu\.org)\/(?:u\/|api\/file\/|file\/)?([a-zA-Z0-9_-]+)/i);
    if (match && match[1]) {
        const id = match[1];
        if (id.toLowerCase() !== 'u' && id.toLowerCase() !== 'api' && id.toLowerCase() !== 'file') {
            const customProxy = (process.env.PIXELDRAIN_PROXY_URL || '').trim().replace(/\/+$/, '');
            if (customProxy) {
                return `${customProxy}/${id}`;
            }
            return `https://pixeldrain.dev/api/file/${id}?download`;
        }
    }
    return url;
}

function isDirectMediaUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const lower = url.toLowerCase();
    if (lower.includes('.r2.dev') ||
        lower.includes('.r2.cloudflarestorage.com') ||
        lower.includes('x-amz-signature=') ||
        lower.includes('googleusercontent.com') ||
        lower.includes('storage.googleapis.com') ||
        lower.includes('backblazeb2.com') ||
        /s3[\.\-][^/]*amazonaws\.com/.test(lower) ||
        /pixeldrain\.[a-z]+\/api\/file\//.test(lower) ||
        /gofile\.io\/download\//.test(lower)) {
        return true;
    }
    try {
        const p = new URL(url).pathname.toLowerCase();
        if (/\.(mp4|mkv|zip|rar|7z|avi|mov|webm|m4v)$/.test(p)) return true;
    } catch (_) {}
    return false;
}

function isPresignedCloudUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /X-Amz-Signature=/i.test(url) ||
           /cloudflarestorage\.com/i.test(url) ||
           /\.r2\.dev/i.test(url) ||
           /s3[\.\-].*amazonaws\.com/i.test(url) ||
           /storage\.googleapis\.com/i.test(url) ||
           /googleusercontent\.com/i.test(url) ||
           /\.backblazeb2\.com/i.test(url);
}

function normalizeHubcloudUrl(url) {
    if (!url || typeof url !== 'string') return url;
    return url.replace(/gpdl\d*\.(hubcloud\.[a-z]+)/i, '$1');
}

function isChallengeHtml(body) {
    if (!body || body.length < 200) return true;
    const lower = body.slice(0, 8000).toLowerCase();
    return lower.includes('just a moment...') ||
           lower.includes('cf-browser-verification') ||
           lower.includes('challenge-platform') ||
           lower.includes('access denied') && lower.includes('cloudflare') ||
           lower.includes('attention required! | cloudflare');
}

function classifyServerType(text, href) {
    const t = `${text || ''} ${href || ''}`.toLowerCase();
    if (t.includes('fslv2') || t.includes('fsl v2') || t.includes('fsl-v2') || t.includes('/box/') && t.includes('r2.cloudflarestorage')) {
        return { type: 'FSLv2', key: 'fslv2' };
    }
    if ((t.includes('fsl') || t.includes('fastserver') || t.includes('r2.dev') || t.includes('r2.cloudflarestorage')) &&
        !t.includes('fslv2') && !t.includes('fsl v2') && !t.includes('fsl-v2')) {
        return { type: 'FSL', key: 'fsl' };
    }
    if (t.includes('10gbps') || t.includes('10 gbps') || t.includes('g-direct') || t.includes('gdirect') || t.includes('gpdl')) {
        return { type: '10Gbps', key: '10gbps' };
    }
    if (t.includes('pixeldrain') || t.includes('pixelserver') || t.includes('sriflix')) {
        return { type: 'Pixeldrain', key: 'pixeldrain' };
    }
    if (t.includes('gofile.io')) {
        return { type: 'Gofile', key: 'gofile' };
    }
    return { type: 'Direct', key: 'direct' };
}

function extractDownloadButtonsFromHtml(html, baseUrl) {
    const $ = cheerio.load(html || '');
    const pxlScriptMatch = (html || '').match(/var\s+pxl\s*=\s*['"]([^'"]+)['"]/i);
    const pxlOverrideUrl = (pxlScriptMatch && pxlScriptMatch[1]) ? applyPixeldrainWorkerProxy(pxlScriptMatch[1]) : null;

    const results = [];
    const seen = new Set();

    $('h2 a.btn, div.card-body a.btn, a.btn, a[href]').each((_, el) => {
        let href = $(el).attr('href');
        const id = ($(el).attr('id') || '').toLowerCase();
        const text = $(el).text().trim().replace(/\s+/g, ' ');
        if (!href) return;

        const lowerText = text.toLowerCase();
        const lowerHref = href.toLowerCase();

        // Skip navigation, ads, telegram, login, step-1 generate button, and non-download links
        if (id === 'tgbtn' ||
            id === 'download' ||
            lowerText.includes('generate direct download link') ||
            lowerHref.startsWith('#') ||
            lowerHref.startsWith('javascript:') ||
            lowerHref.includes('/tg/') ||
            lowerHref.includes('telegram') ||
            lowerHref.includes('t.me') ||
            lowerHref.includes('/admin') ||
            lowerHref.includes('/login') ||
            lowerHref.includes('one.one.one.one') ||
            lowerHref.includes('hubcloud.fans') ||
            lowerHref.includes('transfer.it') ||
            lowerText.includes('telegram') ||
            lowerText.includes('create an account') ||
            lowerText.includes('login') ||
            lowerText.includes('admin') ||
            lowerText.includes('copy share link') ||
            lowerText.includes('downoad') ||
            lowerText.includes('idm') ||
            lowerText.includes('ida') ||
            lowerText.includes('vpn') ||
            isAdLink(href, text)) {
            return;
        }

        const isDownloadBtn = id === 's3' || id === 'fsl' || id === 'pxl-1' || id.startsWith('pxl') ||
            $(el).hasClass('btn') ||
            lowerText.includes('download') ||
            lowerText.includes('fsl') ||
            lowerText.includes('10gbps') ||
            lowerText.includes('10 gbps') ||
            lowerText.includes('pixelserver') ||
            lowerText.includes('pixeldrain') ||
            lowerText.includes('g-direct') ||
            lowerText.includes('gofile') ||
            isDirectMediaUrl(href);

        if (!isDownloadBtn) return;

        if (!href.startsWith('http')) {
            try {
                const parsed = new URL(baseUrl);
                href = `${parsed.protocol}//${parsed.host}${href.startsWith('/') ? '' : '/'}${href}`;
            } catch (_) {
                return;
            }
        }

        href = normalizeHubcloudUrl(href);
        if (href.includes('pixeldrain') || href.includes('sriflix')) {
            href = applyPixeldrainWorkerProxy(href);
        }

        if (isAdLink(href, text) || seen.has(href)) return;
        seen.add(href);

        const { type, key } = classifyServerType(text, href);
        results.push({
            text: text || `${type} Server`,
            href,
            type,
            key
        });
    });

    if (pxlOverrideUrl && !seen.has(pxlOverrideUrl)) {
        seen.add(pxlOverrideUrl);
        results.push({
            text: 'PixelServer Direct',
            href: pxlOverrideUrl,
            type: 'Pixeldrain',
            key: 'pixeldrain'
        });
    }

    const hostPriority = getHostPriority();
    results.sort((a, b) => {
        const idxA = hostPriority.indexOf(a.key);
        const idxB = hostPriority.indexOf(b.key);
        const rankA = idxA !== -1 ? idxA : (a.key === 'direct' ? 500 : 999);
        const rankB = idxB !== -1 ? idxB : (b.key === 'direct' ? 500 : 999);
        return rankA - rankB;
    });

    return results;
}

async function readProbeErrorSnippet(stream, maxBytes = 1500) {
    if (!stream || typeof stream.on !== 'function') return '';
    return new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            try { stream.destroy(); } catch (_) {}
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (!raw) return resolve('');
            // Extract concise XML <Code>/<Message> or JSON value/message
            const xmlCode = raw.match(/<Code>([^<]+)<\/Code>/i)?.[1];
            const xmlMsg = raw.match(/<Message>([^<]+)<\/Message>/i)?.[1];
            if (xmlCode || xmlMsg) {
                return resolve([xmlCode, xmlMsg].filter(Boolean).join(': ').slice(0, 180));
            }
            try {
                const parsed = JSON.parse(raw);
                const msg = [parsed.value, parsed.message, parsed.error].filter(Boolean).join(': ');
                if (msg) return resolve(String(msg).slice(0, 180));
            } catch (_) {}
            const title = raw.match(/<title>([^<]+)<\/title>/i)?.[1];
            if (title) return resolve(title.trim().slice(0, 180));
            return resolve(raw.replace(/\s+/g, ' ').slice(0, 180));
        };
        const t = setTimeout(finish, 2000);
        stream.on('data', (chunk) => {
            const need = maxBytes - total;
            if (need <= 0) { clearTimeout(t); return finish(); }
            chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
            total += Math.min(chunk.length, need);
            if (total >= maxBytes) { clearTimeout(t); finish(); }
        });
        stream.on('end', () => { clearTimeout(t); finish(); });
        stream.on('error', () => { clearTimeout(t); finish(); });
        stream.on('close', () => { clearTimeout(t); finish(); });
    });
}

async function probeDownloadCandidate(url, timeoutMs = 8000, extraHeaders = {}) {
    const startMs = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let stream = null;
    try {
        const parsed = new URL(url);
        const hostLower = parsed.hostname.toLowerCase();
        const isPixeldrain = hostLower.includes('pixeldrain');
        const headers = {
            'User-Agent': USER_AGENTS[0],
            'Accept': '*/*',
            'Range': 'bytes=0-65535',
            ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {})
        };
        // Never send spoofed Referer to presigned cloud URLs (causes 400/403)
        // or PixelDrain (triggers 403 hotlink_detected!)
        if (!headers['Referer'] && !isPresignedCloudUrl(url) && !isPixeldrain) {
            headers['Referer'] = parsed.origin + '/';
        }
        if (isPixeldrain && process.env.PIXELDRAIN_API_KEY) {
            headers['Authorization'] = 'Basic ' + Buffer.from(':' + process.env.PIXELDRAIN_API_KEY.trim()).toString('base64');
        }
        // Use responseType: 'stream' so servers that ignore Range (e.g. some 10Gbps mirrors)
        // never buffer a full 1-2 GB video into RAM!
        const res = await axios.get(url, {
            headers,
            responseType: 'stream',
            httpsAgent: browserHttpsAgent,
            signal: ac.signal,
            timeout: timeoutMs,
            maxRedirects: 10,
            validateStatus: () => true
        });
        stream = res.data;
        const status = res.status;
        if (status !== 200 && status !== 206) {
            const snippet = (status === 401 || status === 403 || status === 429 || status === 400)
                ? await readProbeErrorSnippet(stream)
                : '';
            try { stream.destroy(); } catch (_) {}
            return {
                ok: false,
                status,
                reason: snippet ? `HTTP ${status} (${snippet})` : `HTTP ${status}`,
                url
            };
        }
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        // Read up to 64 KB then immediately destroy stream
        const buf = await new Promise((resolve) => {
            const chunks = [];
            let total = 0;
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                try { stream.destroy(); } catch (_) {}
                resolve(Buffer.concat(chunks));
            };
            stream.on('data', (chunk) => {
                const need = 65536 - total;
                if (need <= 0) return finish();
                chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
                total += Math.min(chunk.length, need);
                if (total >= 65536) finish();
            });
            stream.on('end', finish);
            stream.on('error', finish);
            stream.on('close', finish);
        });
        const dtSec = Math.max(0.05, (Date.now() - startMs) / 1000);
        const sample = buf.slice(0, 1024).toString('utf8').toLowerCase();
        if (ct.includes('text/html') || sample.includes('<!doctype') || sample.includes('<html') || sample.includes('just a moment...') || sample.includes('access denied')) {
            return { ok: false, status, reason: 'Returned HTML page instead of media', url };
        }
        let totalBytes = 0;
        const cr = res.headers['content-range'];
        if (cr) {
            const m = String(cr).match(/\/(\d+)\s*$/);
            if (m) totalBytes = parseInt(m[1], 10);
        } else if (status === 200 && res.headers['content-length']) {
            totalBytes = parseInt(res.headers['content-length'], 10) || 0;
        }
        const finalUrl = res.request?.res?.responseUrl || url;
        return {
            ok: true,
            status,
            url: finalUrl,
            totalBytes,
            contentType: ct,
            contentDisposition: res.headers['content-disposition'] || '',
            acceptRanges: String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes') || status === 206,
            sampleBytes: buf.length,
            elapsedSec: dtSec,
            speedMBs: (buf.length / (1024 * 1024)) / dtSec
        };
    } catch (err) {
        try { if (stream) stream.destroy(); } catch (_) {}
        return { ok: false, status: 0, reason: err.message || 'Probe failed', url };
    } finally {
        clearTimeout(timer);
    }
}

function isAdLink(url, text = '') {
    if (!url || typeof url !== 'string') return true;
    const lowerUrl = url.toLowerCase();
    const lowerText = text.toLowerCase();

    const adKeywords = [
        'adexchangerapid', 'visit.php', 'popunder', 'monetag', 'hilltopads',
        'adsterra', 'propellerads', 'exoclick', 'juicyads', 'doubleclick',
        'adserv', 'adnet', 'click.php', 'redirect.php', 'ad/visit',
        'coffeecupgadgets.com', 'clks', 'ad_id='
    ];

    if (adKeywords.some(kw => lowerUrl.includes(kw))) {
        return true;
    }

    if (/\b(?:ad|ads)\b/i.test(lowerUrl) && (lowerUrl.includes('visit') || lowerUrl.includes('click') || lowerUrl.includes('redirect') || lowerUrl.includes('al='))) {
        return true;
    }

    return false;
}

// User-provided proxy list for round-robin rotation
const PROXY_POOL_RAW = [
    "198.105.121.200:6462:nsdjrpwt:odeh1yu3tv50",
    "45.38.107.97:6014:kboirlds:mluj3qcar4fp",
    "198.105.121.200:6462:kboirlds:mluj3qcar4fp",
    "38.154.185.97:6370:kboirlds:mluj3qcar4fp",
    "191.96.254.138:6185:kboirlds:mluj3qcar4fp",
    "45.38.107.97:6014:uscqaqmr:jm8g4dse9g8p",
    "38.154.185.97:6370:uscqaqmr:jm8g4dse9g8p",
    "191.96.254.138:6185:uscqaqmr:jm8g4dse9g8p"
];

function parseProxy(proxyStr) {
    if (!proxyStr || typeof proxyStr !== 'string') return null;
    try {
        const parts = proxyStr.trim().split(':');
        if (parts.length === 4) {
            const [ip, port, user, pass] = parts;
            return {
                protocol: 'http',
                host: ip,
                port: parseInt(port, 10),
                auth: { username: user, password: pass }
            };
        }
        const u = new URL(proxyStr.startsWith('http') ? proxyStr : `http://${proxyStr}`);
        const config = {
            protocol: u.protocol.replace(':', ''),
            host: u.hostname,
            port: parseInt(u.port, 10) || 80
        };
        if (u.username) {
            config.auth = {
                username: decodeURIComponent(u.username),
                password: decodeURIComponent(u.password || '')
            };
        }
        return config;
    } catch (e) {
        return null;
    }
}

let proxyIndex = 0;

function getNextRotatingProxy() {
    if (PROXY_POOL_RAW.length === 0) return null;
    const raw = PROXY_POOL_RAW[proxyIndex % PROXY_POOL_RAW.length];
    proxyIndex++;
    return parseProxy(raw);
}

/**
 * Fetch HTML content from URL with TLS fingerprinting bypass, dynamic headers,
 * rotating proxy support, domain mirror substitution, and web proxy fallbacks.
 */
async function fetchHtmlWithRetry(url, parentUrl = null, customProxy = null) {
    if (!url || typeof url !== 'string') throw new Error('Invalid URL provided to fetchHtmlWithRetry');
    let currentUrl = url;

    // Substitute outdated HDHub4u domains to active mirror
    if (currentUrl.includes('hdhub4u.')) {
        currentUrl = currentUrl.replace(/https?:\/\/[^\/]*hdhub4u\.[a-z0-9]+/i, 'https://hdhub4u.tv');
    }

    let parsedUrl;
    try { parsedUrl = new URL(currentUrl); } catch (e) {}

    const buildHeaders = (targetUrl, referer, attemptIdx = 0) => {
        let targetOrigin = '';
        try { targetOrigin = new URL(targetUrl).origin; } catch (e) {}
        let refOrigin = '';
        try { if (referer) refOrigin = new URL(referer).origin; } catch (e) {}

        const isSameSite = refOrigin && refOrigin === targetOrigin;

        return {
            'User-Agent': USER_AGENTS[attemptIdx % USER_AGENTS.length],
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Sec-Ch-Ua': '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"',
            'Sec-Ch-Ua-Mobile': '?0',
            'Sec-Ch-Ua-Platform': '"Windows"',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': isSameSite ? 'same-origin' : 'cross-site',
            'Sec-Fetch-User': '?1',
            'Upgrade-Insecure-Requests': '1',
            ...(referer ? { 'Referer': referer, 'Origin': refOrigin || targetOrigin } : { 'Referer': targetOrigin + '/' })
        };
    };

    // Strategy 1 (Primary): Fast direct browser-header GET (0.2-1s vs 65s in FlareSolverr)
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const reqHeaders = buildHeaders(currentUrl, parentUrl, attempt);
            const res = await axios.get(currentUrl, {
                headers: reqHeaders,
                httpsAgent: browserHttpsAgent,
                timeout: 10000,
                maxRedirects: 5,
                validateStatus: (status) => status >= 200 && status < 400
            });
            if (res.data) {
                const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
                if (!isChallengeHtml(body)) {
                    return body;
                }
            }
        } catch (err) {
            // Fall through to FlareSolverr if blocked by Cloudflare/403/503/timeout
        }
    }

    // Strategy 2 (Fallback): FlareSolverr Cloudflare Bypass Service when direct GET is challenged/blocked
    const flareUrl = process.env.FLARESOLVERR_URL || 'http://localhost:8191/v1';
    try {
        console.log(`[MovieScraper] Direct fetch blocked/challenged — trying FlareSolverr fallback: ${currentUrl}`);
        const fsRes = await axios.post(flareUrl, {
            cmd: 'request.get',
            url: currentUrl,
            maxTimeout: 45000
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 50000
        });
        if (fsRes.data && fsRes.data.status === 'ok' && fsRes.data.solution && fsRes.data.solution.response) {
            const body = fsRes.data.solution.response;
            if (!isChallengeHtml(body)) {
                console.log(`[MovieScraper] FlareSolverr fallback succeeded for ${currentUrl}`);
                return body;
            }
        }
    } catch (fsErr) {
        console.warn(`[MovieScraper] FlareSolverr fallback failed/unavailable: ${fsErr.message || 'unreachable'}`);
        try {
            await axios.post(flareUrl, { cmd: 'sessions.destroy', session: 'default' }, { timeout: 2000 });
        } catch (_) {}
    }

    throw new Error(`Failed to fetch page HTML for ${url}`);
}

/**
 * Follow redirect chain using HEAD/GET requests to resolve final URL.
 * Used for 10Gbps server links that go through multiple redirects to googleusercontent.
 */
async function resolveFinalUrl(startUrl) {
    let currentUrl = startUrl;
    try {
        const res = await axios.get(startUrl, {
            headers: HEADERS,
            httpsAgent: browserHttpsAgent,
            timeout: 10000,
            maxRedirects: 10,
            validateStatus: (status) => status >= 200 && status < 400
        });

        const finalUrl = res.request?.res?.responseUrl || res.config?.url || startUrl;
        console.log('[MovieScraper] 10Gbps final redirect landing URL:', finalUrl);

        if (finalUrl.includes('link=')) {
            const linkMatch = finalUrl.match(/link=([^&]+)/);
            if (linkMatch && linkMatch[1]) {
                const decoded = decodeURIComponent(linkMatch[1]);
                console.log('[MovieScraper] 10Gbps extracted direct link from URL param:', decoded);
                return decoded;
            }
        }

        const html = typeof res.data === 'string' ? res.data : '';
        if (html.includes('googleusercontent.com')) {
            const match = html.match(/https?:\/\/[^\s"']+\.googleusercontent\.com[^\s"']+/);
            if (match) {
                console.log('[MovieScraper] 10Gbps extracted direct link from HTML:', match[0]);
                return match[0];
            }
        }

        currentUrl = finalUrl;
    } catch (err) {
        console.warn(`[MovieScraper] resolveFinalUrl GET failed for ${startUrl}: ${err.message}`);
    }

    // Fallback: manual HEAD loop if GET did not resolve
    const maxRedirects = 7;
    for (let i = 0; i < maxRedirects; i++) {
        try {
            const res = await axios.head(currentUrl, {
                headers: HEADERS,
                httpsAgent: browserHttpsAgent,
                timeout: 5000,
                maxRedirects: 0,
                validateStatus: (status) => status >= 200 && status < 400
            });
            const location = res.headers['location'];
            if (!location) break;
            currentUrl = location;
            if (currentUrl.includes('link=')) {
                const linkMatch = currentUrl.match(/link=([^&]+)/);
                if (linkMatch && linkMatch[1]) {
                    currentUrl = decodeURIComponent(linkMatch[1]);
                    break;
                }
            }
        } catch (err) {
            if (err.response && err.response.headers && err.response.headers['location']) {
                currentUrl = err.response.headers['location'];
                if (currentUrl.includes('link=')) {
                    const linkMatch = currentUrl.match(/link=([^&]+)/);
                    if (linkMatch && linkMatch[1]) {
                        currentUrl = decodeURIComponent(linkMatch[1]);
                        break;
                    }
                }
            } else {
                break;
            }
        }
    }
    return currentUrl;
}

/**
 * Clean up title by removing tags and year
 */
function cleanTitle(title) {
    if (!title) return '';
    return title
        .replace(/^download\s+/i, '')
        .replace(/\s*\(\s*season\s+.*?\)/gi, '')
        .replace(/\s*\(\s*\d{4}\s*\)/g, '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/\{[^}]*\}/g, '')
        .replace(/\b(480p|720p|1080p|2160p|dual|multi|hindi|english|dubbed|subbed|esub|org)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Fetch movie/series metadata from TMDB using IMDb ID or search query
 */
async function fetchTmdbMetadata(query, mediaType = 'movie', imdbId = null) {
    try {
        let details = null;

        // 1. If IMDb ID is available, look it up directly
        if (imdbId && /^tt\d+$/.test(imdbId)) {
            const url = `https://api.themoviedb.org/3/find/${imdbId}?external_source=imdb_id&api_key=${TMDB_API_KEY}`;
            const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
            if (res.data) {
                const results = res.data.movie_results || [];
                const tvResults = res.data.tv_results || [];
                if (results.length > 0) {
                    details = { ...results[0], media_type: 'movie' };
                } else if (tvResults.length > 0) {
                    details = { ...tvResults[0], media_type: 'tv' };
                }
            }
        }

        // 2. Fallback to keyword search
        if (!details && query) {
            const cleanQuery = cleanTitle(query);
            const url = `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(cleanQuery)}&api_key=${TMDB_API_KEY}`;
            const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
            if (res.data && res.data.results && res.data.results.length > 0) {
                details = res.data.results.find(r => r.media_type === 'movie' || r.media_type === 'tv');
            }
        }

        if (!details) return null;

        const isTv = details.media_type === 'tv';
        const tmdbId = details.id;
        const title = details.title || details.name || '';
        const overview = details.overview || '';
        const posterUrl = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : null;
        const backdropUrl = details.backdrop_path ? `https://image.tmdb.org/t/p/w500${details.backdrop_path}` : null;
        const releaseDate = details.release_date || details.first_air_date || '';
        const year = releaseDate ? releaseDate.split('-')[0] : 'N/A';
        const genres = details.genre_ids ? details.genre_ids.map(id => getGenreName(id)).filter(Boolean).join(', ') : 'Unknown';

        return {
            tmdbId,
            title,
            year,
            overview,
            genres,
            posterUrl,
            backdropUrl,
            type: details.media_type,
            releaseDate
        };
    } catch (err) {
        console.error('[MovieScraper] TMDB fetch failed:', err.message);
        return null;
    }
}

/**
 * Fetch YouTube trailer URL for a TMDB ID with Season support (strict TMDB only)
 */
async function fetchTmdbTrailerUrl(tmdbId, mediaType = 'movie', title = '', seasonNumber = null) {
    try {
        let ytVideos = [];

        // 1. Try Season-level videos first if season specified for TV
        if (mediaType === 'tv' && seasonNumber !== null && seasonNumber !== undefined) {
            try {
                const sUrl = `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}/videos?api_key=${TMDB_API_KEY}`;
                const sRes = await axios.get(sUrl, { headers: HEADERS, timeout: 5000 });
                if (sRes.data && sRes.data.results) {
                    ytVideos.push(...sRes.data.results.filter(v => v.site === 'YouTube' && v.key));
                }
            } catch (_) {}
        }

        // 2. Try Series/Movie-level videos
        try {
            const mUrl = `https://api.themoviedb.org/3/${mediaType}/${tmdbId}/videos?api_key=${TMDB_API_KEY}`;
            const mRes = await axios.get(mUrl, { headers: HEADERS, timeout: 5000 });
            if (mRes.data && mRes.data.results) {
                ytVideos.push(...mRes.data.results.filter(v => v.site === 'YouTube' && v.key));
            }
        } catch (_) {}

        if (ytVideos.length > 0) {
            let chosen = ytVideos.find(v => v.type === 'Trailer' && v.official);
            if (!chosen) chosen = ytVideos.find(v => v.type === 'Trailer');
            if (!chosen) chosen = ytVideos.find(v => v.type === 'Teaser' && v.official);
            if (!chosen) chosen = ytVideos.find(v => v.type === 'Teaser');
            if (!chosen) chosen = ytVideos[0];

            if (chosen) {
                return `https://www.youtube.com/watch?v=${chosen.key}`;
            }
        }

        return null;
    } catch (err) {
        console.error('[MovieScraper] TMDB trailer fetch failed:', err.message);
        return null;
    }
}

/**
 * Fetch movie/series metadata from TMDB using a specific TMDB ID
 */
async function fetchTmdbById(tmdbId, mediaType = 'movie', seasonNumber = null) {
    try {
        const url = `https://api.themoviedb.org/3/${mediaType}/${tmdbId}?api_key=${TMDB_API_KEY}`;
        const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
        if (!res.data) return null;

        const details = res.data;
        const title = details.title || details.name || '';
        let overview = details.overview || '';
        let posterUrl = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : null;
        let backdropUrl = details.backdrop_path ? `https://image.tmdb.org/t/p/w500${details.backdrop_path}` : null;
        let releaseDate = details.release_date || details.first_air_date || '';
        let year = releaseDate ? releaseDate.split('-')[0] : 'N/A';
        const genres = details.genres ? details.genres.map(g => g.name).join(', ') : 'Unknown';

        // Override poster, air_date/year, and overview with season-specific data if seasonNumber is specified
        if (mediaType === 'tv' && seasonNumber !== null && seasonNumber !== undefined) {
            let seasonData = null;
            if (details.seasons && Array.isArray(details.seasons)) {
                seasonData = details.seasons.find(s => s.season_number === seasonNumber);
            }
            if (!seasonData) {
                try {
                    const sUrl = `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}?api_key=${TMDB_API_KEY}`;
                    const sRes = await axios.get(sUrl, { headers: HEADERS, timeout: 5000 });
                    if (sRes.data) seasonData = sRes.data;
                } catch (_) {}
            }

            if (seasonData) {
                if (seasonData.poster_path) {
                    posterUrl = `https://image.tmdb.org/t/p/w500${seasonData.poster_path}`;
                    console.log(`[MovieScraper] Using Season ${seasonNumber} poster path: ${seasonData.poster_path}`);
                }
                if (seasonData.air_date) {
                    releaseDate = seasonData.air_date;
                    year = seasonData.air_date.split('-')[0];
                    console.log(`[MovieScraper] Using Season ${seasonNumber} air year: ${year}`);
                }
                if (seasonData.overview) {
                    overview = seasonData.overview;
                }
            }
        }

        const trailerUrl = await fetchTmdbTrailerUrl(tmdbId, mediaType, title, seasonNumber);

        return {
            tmdbId,
            title,
            year,
            overview,
            genres,
            posterUrl,
            backdropUrl,
            trailerUrl,
            type: mediaType,
            releaseDate,
            seasons: details.seasons || [],
            numberOfSeasons: details.number_of_seasons || 0,
            numberOfEpisodes: details.number_of_episodes || 0
        };
    } catch (err) {
        console.error('[MovieScraper] TMDB fetch by ID failed:', err.message);
        return null;
    }
}

/**
 * Download direct YouTube video URL using cnv.cx engine
 */
async function downloadYoutubeVideoUrl(ytUrl, quality = '720', format = 'mp4') {
    const customHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        'Referer': 'https://frame.y2meta-uk.com/',
        'Origin': 'https://frame.y2meta-uk.com',
        'Accept': '*/*'
    };

    try {
        let videoId = '';
        const match = (ytUrl || '').match(/(?:v=|\/embed\/|\/v\/|\/shorts\/|youtu\.be\/|\/v=|^)([a-zA-Z0-9_-]{11})/);
        if (match) {
            videoId = match[1];
        }

        console.log(`[MovieScraper] Requesting cnv.cx API key for video ID: ${videoId || ytUrl}...`);
        const keyUrl = videoId ? `https://cnv.cx/v2/sanity/key?id=${videoId}` : 'https://cnv.cx/v2/sanity/key';
        const keyRes = await axios.get(keyUrl, { headers: customHeaders, timeout: 25000 });
        if (!keyRes.data || !keyRes.data.key) throw new Error('Key fetch failed');
        const apiKey = keyRes.data.key;

        const params = new URLSearchParams({
            id: videoId || ytUrl,
            link: `https://www.youtube.com/watch?v=${videoId || ytUrl}`,
            format: format,
            audioBitrate: '128',
            videoQuality: quality,
            filenameStyle: 'pretty',
            vCodec: 'h264'
        });

        console.log('[MovieScraper] Converting YouTube video URL...');
        const convUrl = videoId ? `https://cnv.cx/v2/converter?id=${videoId}` : 'https://cnv.cx/v2/converter';
        const convRes = await axios.post(convUrl, params.toString(), {
            headers: {
                ...customHeaders,
                'Content-Type': 'application/x-www-form-urlencoded',
                'key': apiKey
            },
            timeout: 25000
        });

        if (convRes.data && convRes.data.url) {
            console.log('[MovieScraper] Direct YouTube video URL resolved:', convRes.data.url);
            return convRes.data.url;
        }
        return null;
    } catch (err) {
        console.error('[MovieScraper] cnv.cx YouTube video resolution failed:', err.message);
        return null;
    }
}



function getGenreName(id) {
    const genreMap = {
        28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
        99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
        27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction',
        10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western', 10759: 'Action & Adventure',
        10762: 'Kids', 10763: 'News', 10764: 'Reality', 10765: 'Sci-Fi & Fantasy', 10766: 'Soap',
        10767: 'Talk', 10768: 'War & Politics'
    };
    return genreMap[id] || null;
}

/**
 * Scrape a post page on Vegamovies, Rogmovies, or HDHub4u
 */
async function scrapePostPage(url) {
    try {
        const html = await fetchHtmlWithRetry(url);
        const $ = cheerio.load(html);

        // 1. Find IMDb URL/ID
        let imdbId = null;
        const imdbLink = $('a[href*="imdb.com/title/tt"]').attr('href');
        if (imdbLink) {
            const match = imdbLink.match(/tt\d+/);
            if (match) imdbId = match[0];
        }

        // 2. Parse title and metadata
        const rawTitle = $('title').text() || $('h1').text() || '';
        const cleanName = cleanTitle(rawTitle);

        let season = null;
        let episode = null;
        const sMatch = rawTitle.match(/season\s*(\d+)/i) || rawTitle.match(/\bs(\d+)\b/i);
        const eMatch = rawTitle.match(/episode\s*(\d+)/i) || rawTitle.match(/\be(\d+)\b/i);
        if (sMatch) season = parseInt(sMatch[1], 10);
        if (eMatch) episode = parseInt(eMatch[1], 10);

        // 3. Find download links grouped by resolution inside the page content body
        const links = [];
        const contentSelector = 'main.page-body, .page-body, .entry-content, #main-content';
        
        $(contentSelector).find('a[href]').each((_, el) => {
            const href = $(el).attr('href');
            const linkText = $(el).text().trim();

            if (!href || href.trim() === '/' || href.startsWith('#') || href.includes('imdb.com') || href.includes('youtube.com') || href.includes('telegram') || href.includes('facebook') || href.includes('twitter')) {
                return;
            }

            const lowerHref = href.toLowerCase();
            if (lowerHref.includes('/category/') || lowerHref.includes('/tag/') || lowerHref.includes('/genre/') || lowerHref.includes('?s=') || lowerHref.includes('/author/')) {
                return;
            }

            // Exclude internal domain links unless it's a direct landing/download link
            try {
                const parsedUrl = new URL(url);
                if (href.includes(parsedUrl.hostname) && !lowerHref.includes('/download') && !lowerHref.includes('nexdrive') && !lowerHref.includes('fastdl')) {
                    return;
                }
            } catch (e) {}

            // Must contain download keywords or wrap a button element
            const hasButton = $(el).find('button, .dwd-button, .btn').length > 0 || $(el).hasClass('btn') || $(el).hasClass('dwd-button');
            const hasDwdKeyword = linkText.toLowerCase().includes('download') || 
                                 linkText.toLowerCase().includes('click here') || 
                                 linkText.toLowerCase().includes('v-cloud') || 
                                 linkText.toLowerCase().includes('g-direct') ||
                                 lowerHref.includes('nexdrive') || 
                                 lowerHref.includes('vgmlink') || 
                                 lowerHref.includes('gdflix') || 
                                 lowerHref.includes('fastdl') || 
                                 lowerHref.includes('filebee');

            if (!hasButton && !hasDwdKeyword) {
                return;
            }

            let precedingHeading = '';
            let prev = $(el).closest('p, div').prev();
            while (prev.length && !/^h[1-6]$/i.test(prev[0].name)) {
                prev = prev.prev();
            }
            if (prev.length) {
                precedingHeading = prev.text();
            }

            const combinedText = `${linkText} ${precedingHeading}`.toLowerCase();
            let resolution = 'Unknown';
            if (combinedText.includes('2160p') || combinedText.includes('4k')) {
                resolution = '2160p';
            } else if (combinedText.includes('1080p')) {
                resolution = '1080p';
            } else if (combinedText.includes('720p')) {
                resolution = '720p';
            } else if (combinedText.includes('480p')) {
                resolution = '480p';
            }

            links.push({ text: linkText, href, resolution });
        });

        // Prioritize: 720p first, then 480p, then 1080p, then any link
        let chosenLink = links.find(l => l.resolution === '720p');
        if (!chosenLink) chosenLink = links.find(l => l.resolution === '480p');
        if (!chosenLink) chosenLink = links.find(l => l.resolution === '1080p');
        if (!chosenLink) chosenLink = links[0];

        if (!chosenLink) {
            throw new Error('No download links found in post body.');
        }

        return {
            title: cleanName,
            imdbId,
            season,
            episode,
            chosenUrl: chosenLink.href,
            resolution: chosenLink.resolution
        };
    } catch (err) {
        console.error('[MovieScraper] Post page scrape failed:', err.message);
        throw err;
    }
}

/**
 * Follow shorteners or redirects to get the VCloud/HubCloud link
 */
async function resolveLandingLink(url, parentUrl = null) {
    try {
        let currentUrl = url;
        console.log('[MovieScraper] Resolving landing link:', currentUrl);

        const html = await fetchHtmlWithRetry(currentUrl, parentUrl);
        const $ = cheerio.load(html);

        // Keywords for final hosts (exclude landing domains like nexdrive/vgmlink/gdflix if we are already on them)
        const currentDomain = new URL(currentUrl).hostname.toLowerCase();
        const keywords = ['vcloud', 'hubcloud', 'hubdrive', 'hubcdn', 'gdflix', 'katdrive', 'kmhd', 'vgmlink', 'fastdl', 'filebee', 'nexdrive']
            .filter(kw => !currentDomain.includes(kw));
        
        let preferredUrl = null;
        let fallbackUrl = null;
        $('a[href]').each((_, el) => {
            const href = $(el).attr('href');
            if (href && keywords.some(kw => href.toLowerCase().includes(kw))) {
                if (!href.includes('/category/') && !href.includes('/tag/') && !href.includes('?s=')) {
                    const lower = href.toLowerCase();
                    if (lower.includes('vcloud') || lower.includes('hubcloud') || lower.includes('hubdrive') || lower.includes('hubcdn')) {
                        if (!preferredUrl) preferredUrl = href;
                    } else {
                        if (!fallbackUrl) fallbackUrl = href;
                    }
                }
            }
        });

        const resolvedUrl = preferredUrl || fallbackUrl;

        if (resolvedUrl) {
            console.log('[MovieScraper] Found intermediate link on landing page:', resolvedUrl);
            return resolvedUrl;
        }

        return currentUrl;
    } catch (err) {
        console.error('[MovieScraper] Landing link resolution failed:', err.message);
        return url;
    }
}

/**
 * Extract ALL direct download candidates from a V-Cloud / HubCloud / Fastdl / Filebee / Gofile page,
 * sorted by configured hostPriority (with optional preferredServer promoted first).
 * Supports both intermediate pages (double-atob / var url) AND direct HubCloud /box/... pages.
 */
async function extractAllDirectCandidates(url, preferredServer = null, parentUrl = null) {
    console.log('[MovieScraper] Extracting all direct candidates from:', url);

    if (isDirectMediaUrl(url)) {
        const direct = (url.includes('pixeldrain') || url.includes('sriflix.online')) ? applyPixeldrainWorkerProxy(url) : url;
        const { type, key } = classifyServerType('', direct);
        return [{ type, key, text: `${type} Direct`, href: direct }];
    }

    if (url.includes('pixeldrain') || url.includes('sriflix.online')) {
        return [{ type: 'Pixeldrain', key: 'pixeldrain', text: 'PixelServer Direct', href: applyPixeldrainWorkerProxy(url) }];
    }

    url = normalizeHubcloudUrl(url);

    // Remote VCloud Server (optional)
    const vcloudServer = process.env.VCLOUD_SERVER;
    const vcloudSecret = process.env.VCLOUD_SECRET || 'danie2026';
    if (vcloudServer) {
        try {
            const remoteRes = await axios.get(`${vcloudServer}/suboptions`, {
                params: { url, key: vcloudSecret },
                timeout: 12000
            });
            if (remoteRes.data && remoteRes.data.success && Array.isArray(remoteRes.data.subOptions) && remoteRes.data.subOptions.length > 0) {
                return remoteRes.data.subOptions.map(o => {
                    const href = (o.href && (o.href.includes('pixeldrain') || o.href.includes('sriflix'))) ? applyPixeldrainWorkerProxy(o.href) : o.href;
                    const { type, key } = classifyServerType(o.text, href);
                    return { type, key, text: o.text || type, href };
                });
            }
        } catch (remoteErr) {
            console.warn(`[MovieScraper] Remote VCloud server failed: ${remoteErr.message}`);
        }
    }

    if (url.includes('filebee.xyz')) {
        const html = await fetchHtmlWithRetry(url, parentUrl);
        const $ = cheerio.load(html);
        const list = [];
        $('a[href*="cdn-cgi/content"], a[href*="filepress"]').each((_, el) => {
            const href = $(el).attr('href');
            if (href) list.push({ type: 'Filebee', key: 'direct', text: $(el).text().trim() || 'Filebee Direct', href });
        });
        if (list.length > 0) return list;
    }

    if (url.includes('gofile.io')) {
        const gofileLinks = await extractGofileDirectLink(url);
        if (gofileLinks && gofileLinks.length > 0) {
            return gofileLinks.map(l => ({ type: 'Gofile', key: 'gofile', text: l.text, href: l.href, headers: l.headers || {} }));
        }
    }

    if (url.includes('fastdl.zip')) {
        const scriptContent = await fetchHtmlWithRetry(url, parentUrl);
        const match = /reurl\s*=\s*['"]([^'"]+)['"]/i.exec(scriptContent);
        if (match && match[1]) {
            const reurl = match[1];
            try {
                const parsedUrl = new URL(reurl);
                const linkParam = parsedUrl.searchParams.get('link');
                if (linkParam) return [{ type: 'Direct', key: 'direct', text: 'FastDL Direct', href: linkParam }];
            } catch (_) {}
            return [{ type: 'Direct', key: 'direct', text: 'FastDL Direct', href: reurl }];
        }
    }

    const html = await fetchHtmlWithRetry(url, parentUrl);
    const $ = cheerio.load(html);

    // Handle var reurl = "..."
    const reurlMatch = html.match(/reurl\s*=\s*['"]([^'"]+)['"]/i);
    if (reurlMatch && reurlMatch[1]) {
        let target = reurlMatch[1];
        try {
            const parsedUrl = new URL(target);
            const rParam = parsedUrl.searchParams.get('r');
            const linkParam = parsedUrl.searchParams.get('link');
            if (rParam) {
                const decodedR = Buffer.from(rParam, 'base64').toString('utf8');
                try {
                    const subLink = new URL(decodedR).searchParams.get('link');
                    target = subLink || decodedR;
                } catch (_) {
                    target = decodedR;
                }
            } else if (linkParam) {
                target = linkParam;
            }
        } catch (_) {}
        return [{ type: 'Direct', key: 'direct', text: 'Direct CDN Link', href: target }];
    }

    // Check if the page ALREADY has direct download buttons (e.g. HubCloud /box/... pages)
    let rawButtons = extractDownloadButtonsFromHtml(html, url);
    let pageBaseUrl = url;

    // Look for inline JS double-atob / var url / /video/ redirect to the final button page
    const scriptContent = $('script').text() || '';
    let decodedLink = null;
    const atobRegex = /atob\(\s*atob\(\s*['"]([^'"]+)['"]\s*\)\s*\)/g;
    const match = atobRegex.exec(scriptContent);
    if (match && match[1]) {
        try {
            const step1 = Buffer.from(match[1], 'base64').toString('utf8');
            decodedLink = Buffer.from(step1, 'base64').toString('utf8');
            console.log('[MovieScraper] Decoded double-atob link:', decodedLink);
        } catch (e) {
            console.error('[MovieScraper] Failed decoding double atob:', e.message);
        }
    }
    if (!decodedLink) {
        const matchVar = /var\s+url\s*=\s*['"]([^'"]+)['"]/i.exec(scriptContent);
        if (matchVar && matchVar[1]) {
            decodedLink = matchVar[1];
            console.log('[MovieScraper] Decoded var url link:', decodedLink);
        }
    }
    if (!decodedLink && url.includes('/video/')) {
        const videoDl = $('div.vd > center > a').attr('href');
        if (videoDl) decodedLink = videoDl;
    }
    // HubCloud 2-step flow (e.g. from nexdrive.beer): page has <a id="download" href="...?t=...">Generate Direct Download Link</a>
    if (!decodedLink && (!rawButtons || rawButtons.length === 0)) {
        const genBtnHref = $('a#download[href]').attr('href') ||
                           $('a[href]:contains("Generate Direct Download Link")').attr('href');
        if (genBtnHref && genBtnHref !== url) {
            decodedLink = genBtnHref;
            console.log('[MovieScraper] Following HubCloud step-1 generate button:', decodedLink);
        }
    }

    if (decodedLink) {
        if (!decodedLink.startsWith('http')) {
            const parsed = new URL(url);
            decodedLink = `${parsed.protocol}//${parsed.host}${decodedLink.startsWith('/') ? '' : '/'}${decodedLink}`;
        }
        decodedLink = normalizeHubcloudUrl(decodedLink);
        if (decodedLink !== url) {
            console.log('[MovieScraper] Fetching final download landing page:', decodedLink);
            const dlHtml = await fetchHtmlWithRetry(decodedLink, url);
            const dlButtons = extractDownloadButtonsFromHtml(dlHtml, decodedLink);
            if (dlButtons.length > 0) {
                rawButtons = dlButtons;
                pageBaseUrl = decodedLink;
            }
        }
    }

    if (!rawButtons || rawButtons.length === 0) {
        return [];
    }

    // Resolve Gofile and 10Gbps redirects into actual direct URLs
    const expanded = [];
    const seenFinal = new Set();
    for (const btn of rawButtons) {
        let candidateUrl = btn.href;
        if (!candidateUrl.startsWith('http')) {
            try {
                const parsed = new URL(pageBaseUrl);
                candidateUrl = `${parsed.protocol}//${parsed.host}${candidateUrl.startsWith('/') ? '' : '/'}${candidateUrl}`;
            } catch (_) { continue; }
        }
        if (candidateUrl.includes('.fans')) continue;

        let candidateHeaders = btn.headers || {};
        if (btn.key === '10gbps') {
            try {
                let redirectUrl = await resolveFinalUrl(candidateUrl);
                if (redirectUrl && redirectUrl.includes('link=')) {
                    redirectUrl = decodeURIComponent(redirectUrl.split('link=')[1].split('&')[0]);
                }
                if (redirectUrl && redirectUrl.startsWith('http')) {
                    candidateUrl = redirectUrl;
                }
            } catch (e) {
                console.warn(`[MovieScraper] 10Gbps redirect resolution failed: ${e.message}`);
            }
        } else if (btn.key === 'gofile' && candidateUrl.includes('/d/')) {
            try {
                const gfLinks = await extractGofileDirectLink(candidateUrl);
                if (gfLinks && gfLinks.length > 0 && gfLinks[0].href) {
                    candidateUrl = gfLinks[0].href;
                    candidateHeaders = gfLinks[0].headers || {};
                } else {
                    continue; // Skip unresolvable Gofile folder pages
                }
            } catch (_) { continue; }
        } else if (btn.key === 'pixeldrain' || candidateUrl.includes('pixeldrain') || candidateUrl.includes('sriflix')) {
            candidateUrl = applyPixeldrainWorkerProxy(candidateUrl);
        }

        if (!seenFinal.has(candidateUrl)) {
            seenFinal.add(candidateUrl);
            expanded.push({ ...btn, href: candidateUrl, headers: candidateHeaders });
        }
    }

    // Promote user-requested preferredServer (e.g. from search fallback) to the front
    if (preferredServer) {
        const prefKey = classifyServerType(preferredServer, preferredServer).key;
        expanded.sort((a, b) => {
            const aMatch = a.key === prefKey || a.text.toLowerCase() === String(preferredServer).toLowerCase() ? 0 : 1;
            const bMatch = b.key === prefKey || b.text.toLowerCase() === String(preferredServer).toLowerCase() ? 0 : 1;
            return aMatch - bMatch;
        });
    }

    return expanded;
}

/**
 * Extract best verified direct download link from V-Cloud / HubCloud / Fastdl / Filebee pages.
 * Probes candidates in parallel using HTTP Range 0-65535 (safe for Cloudflare R2 presigned URLs)
 * so dead/HTML/403 mirrors are skipped automatically.
 */
async function resolveVcloudLink(url, preferredServer = null, parentUrl = null) {
    try {
        console.log('[MovieScraper] Resolving V-Cloud/HubCloud link:', url);
        const candidates = await extractAllDirectCandidates(url, preferredServer, parentUrl);

        if (!candidates || candidates.length === 0) {
            throw new Error(`Could not extract direct download URL from page (${url}).`);
        }

        if (candidates.length === 1) {
            console.log(`[MovieScraper] ✅ Resolved direct link via [${candidates[0].type}]: ${candidates[0].href}`);
            return candidates[0].href;
        }

        // Probe top candidates (up to 4) in parallel to pick a verified live & fast server
        const toProbe = candidates.slice(0, 4);
        const probeResults = await Promise.all(toProbe.map(async (c, idx) => {
            const p = await probeDownloadCandidate(c.href, 8000);
            return { candidate: c, probe: p, originalIdx: idx };
        }));

        const alive = probeResults.filter(r => r.probe.ok);
        if (alive.length > 0) {
            // Prefer the fastest alive candidate if it's significantly faster than the #1 priority,
            // otherwise respect priority order.
            alive.sort((a, b) => {
                const aSpeed = a.probe.speedMBs || 0;
                const bSpeed = b.probe.speedMBs || 0;
                if (aSpeed > 0.2 && bSpeed > 0.2 && Math.max(aSpeed, bSpeed) / Math.min(aSpeed, bSpeed) >= 2.0) {
                    return bSpeed - aSpeed;
                }
                return a.originalIdx - b.originalIdx;
            });
            const winner = alive[0];
            console.log(`[MovieScraper] ✅ Selected live server [${winner.candidate.type}] (${winner.probe.speedMBs.toFixed(2)} MB/s probe, ${winner.probe.totalBytes ? (winner.probe.totalBytes / 1048576).toFixed(1) + ' MB' : 'unknown size'}): ${winner.candidate.href}`);
            return winner.candidate.href;
        }

        // If all probes failed (e.g., transient timeout), return highest-priority candidate anyway
        console.warn(`[MovieScraper] ⚠️ All probes failed (${probeResults.map(r => `${r.candidate.type}:${r.probe.reason}`).join(', ')}). Falling back to [${candidates[0].type}].`);
        return candidates[0].href;
    } catch (err) {
        console.error('[MovieScraper] V-Cloud resolution failed:', err.message);
        throw err;
    }
}

/**
 * Scrape all download links on a Vegamovies/Rogmovies/HDHub4u post page
 */
async function scrapeAllPostLinks(url) {
    try {
        const html = await fetchHtmlWithRetry(url);
        const $ = cheerio.load(html);
        const pageTitle = $('title').text() || $('h1').text() || '';
        const isSeries = /season|episode|series|vol/i.test(pageTitle);

        const links = [];
        const contentSelector = 'main.page-body, .page-body, .entry-content, #main-content, div.content-kuss, div.content-area';

        $(contentSelector).find('a[href]').each((_, el) => {
            const href = $(el).attr('href');
            const linkText = $(el).text().trim();

            if (!href || href.trim() === '/' || href.startsWith('#') || 
                href.includes('imdb.com') || href.includes('youtube.com') || href.includes('telegram') || 
                href.includes('facebook') || href.includes('twitter') || href.includes('/how-to-download/') ||
                href.includes('vegamovies-apk') || href.includes('rogmovies-apk') || href.includes('-apk') || 
                href.includes('/apk') || href.includes('.apk') || href.includes('hubcloud') || href.includes('gpdl')) {
                return;
            }

            // Exclude header, navigation, and sidebar widget links
            if ($(el).closest('header, nav, .menu, .navigation, .sidebar, .widget').length > 0) {
                return;
            }

            const lowerHref = href.toLowerCase();
            if (lowerHref.includes('/category/') || lowerHref.includes('/tag/') || lowerHref.includes('/genre/') || lowerHref.includes('?s=') || lowerHref.includes('/author/')) {
                return;
            }

            // Exclude internal domain links / related posts unless they point to a download landing page
            try {
                const parsedUrl = new URL(url);
                const isInternalPost = href.includes(parsedUrl.hostname) || href.startsWith('/download-') || href.startsWith('/movies-') || href.startsWith('/anime-');
                const isLandingUrl = lowerHref.includes('/download/') || lowerHref.includes('nexdrive') || lowerHref.includes('fastdl') || lowerHref.includes('vgmlink') || lowerHref.includes('gdflix') || lowerHref.includes('vcloud') || lowerHref.includes('hubdrive') || lowerHref.includes('filebee') || lowerHref.includes('katdrive') || lowerHref.includes('kmhd');
                if (isInternalPost && !isLandingUrl) {
                    return;
                }
            } catch (e) {}

            const isHostLink = lowerHref.includes('hubdrive') || lowerHref.includes('hubcdn') || lowerHref.includes('vcloud') || lowerHref.includes('gadgetsweb') || lowerHref.includes('fastdl') || lowerHref.includes('filebee') || lowerHref.includes('nexdrive') || lowerHref.includes('vgmlink') || lowerHref.includes('gdflix') || lowerHref.includes('katdrive') || lowerHref.includes('kmhd');
            const hasButton = $(el).find('button, .dwd-button, .btn').length > 0 || $(el).hasClass('btn') || $(el).hasClass('dwd-button');
            const hasDwdKeyword = isHostLink ||
                                 linkText.toLowerCase().includes('download') || 
                                 linkText.toLowerCase().includes('click here') || 
                                 linkText.toLowerCase().includes('v-cloud') || 
                                 linkText.toLowerCase().includes('g-direct') ||
                                 linkText.toLowerCase().includes('drive') ||
                                 linkText.toLowerCase().includes('instant') ||
                                 linkText.toLowerCase().includes('episode');

            if (!hasButton && !hasDwdKeyword) {
                return;
            }

            const isPack = /\bpack\b|\bbatch\b|\bzip\b|\brar\b|\ball\s+episodes\b/i.test(linkText) || /\bpack\b|\bzip\b|\bbatch\b|\brar\b/i.test(lowerHref);

            const parentText = $(el).parent().text().trim();

            let precedingHeading = '';
            let curr = $(el).closest('p, div, h4, h3, h2');
            let count = 0;
            while (curr.length && count < 5 && !precedingHeading) {
                let sib = curr.prev();
                while (sib.length) {
                    const text = sib.text().trim();
                    if (text && (text.includes('720p') || text.includes('1080p') || text.includes('480p') || text.includes('2160p') || text.includes('4K') || /^h[1-6]$/i.test(sib[0].name))) {
                        if (!text.toLowerCase().includes('how to download')) {
                            precedingHeading = text.substring(0, 100);
                            break;
                        }
                    }
                    sib = sib.prev();
                }
                curr = curr.parent();
                count++;
            }

            const combinedText = `${linkText} ${parentText} ${precedingHeading}`.toLowerCase();

            // Determine episode number from parent or link text
            let episode = null;
            const epMatch = parentText.match(/\b(?:E|EP|Episode)\s*[:\-–—]?\s*(\d+)\b/i) || linkText.match(/\b(?:E|EP|Episode)\s*[:\-–—]?\s*(\d+)\b/i);
            if (epMatch) {
                const epNum = parseInt(epMatch[1], 10);
                episode = `E${String(epNum).padStart(2, '0')}`;
            }

            let resolution = 'Unknown';
            if (combinedText.includes('2160p') || combinedText.includes('4k')) {
                resolution = '2160p';
            } else if (combinedText.includes('1080p')) {
                resolution = '1080p';
            } else if (combinedText.includes('720p')) {
                resolution = '720p';
            } else if (combinedText.includes('480p')) {
                resolution = '480p';
            }

            if (resolution === 'Unknown' && !episode && !isHostLink && !isPack) return;

            links.push({ text: linkText, href, resolution, episode, heading: precedingHeading.trim(), parentText, isPack });
        });

        return links;
    } catch (err) {
        console.error('[MovieScraper] scrapeAllPostLinks failed:', err.message);
        throw err;
    }
}

/**
 * Helper to find episode text from preceding headings or surrounding elements
 */
function findEpisodeText($, el, pageTitle) {
    let seasonPrefix = '';
    if (pageTitle) {
        const seasonMatch = pageTitle.match(/\((S\d+)\)/i) || pageTitle.match(/Season\s*(\d+)/i) || pageTitle.match(/\bs(\d+)\b/i);
        if (seasonMatch) {
            const matchedVal = seasonMatch[1] || seasonMatch[0];
            if (/^S\d+/i.test(matchedVal)) {
                seasonPrefix = matchedVal.toUpperCase();
            } else {
                const num = parseInt(matchedVal.replace(/\D/g, ''), 10);
                if (!isNaN(num)) {
                    seasonPrefix = `S${String(num).padStart(2, '0')}`;
                }
            }
        }
    }

    // --- Helper: try to parse an episode range or single number from text ---
    // Matches patterns like: "Episodes: 12 + 15", "Episode: 1 + 07", "Episodes 8 - 11"
    const rangeRegex = /episode[s]?\s*[:\s]\s*(\d+)\s*[\+\-–—]\s*(\d+)/i;
    // Matches single: "Episode: 12", "Episode 5", "E01", "EP01", "S01E01"
    const singleRegex = /episode[s]?\s*[:\s]\s*(\d+)/i;

    function parseEpisodeFromText(text) {
        if (!text) return null;
        const sMatch = text.match(/\bS(\d+)\s*E(\d+)\b/i);
        if (sMatch) {
            const sNum = parseInt(sMatch[1], 10);
            const eNum = parseInt(sMatch[2], 10);
            return { type: 'single', label: `S${String(sNum).padStart(2, '0')}E${String(eNum).padStart(2, '0')}` };
        }
        const epMatch = text.match(/\b(?:E|EP|Episode)\s*[:\-–—]?\s*(\d+)\b/i);
        if (epMatch) {
            const epNum = parseInt(epMatch[1], 10);
            const epStr = `E${String(epNum).padStart(2, '0')}`;
            return { type: 'single', label: seasonPrefix ? `${seasonPrefix}${epStr}` : `Episode ${epNum}` };
        }
        const rangeMatch = text.match(rangeRegex);
        if (rangeMatch) {
            const startEp = parseInt(rangeMatch[1], 10);
            const endEp = parseInt(rangeMatch[2], 10);
            const startStr = `E${String(startEp).padStart(2, '0')}`;
            const endStr = `E${String(endEp).padStart(2, '0')}`;
            return { type: 'range', label: seasonPrefix ? `${seasonPrefix}${startStr}-${endStr}` : `Episode ${startEp}-${endEp}` };
        }
        const singleMatch = text.match(singleRegex);
        if (singleMatch) {
            const epNum = parseInt(singleMatch[1], 10);
            const epStr = `E${String(epNum).padStart(2, '0')}`;
            return { type: 'single', label: seasonPrefix ? `${seasonPrefix}${epStr}` : `Episode ${epNum}` };
        }
        return null;
    }

    // 1. Check the element's own text and parent text
    const selfText = ($(el).text().trim() + ' ' + $(el).parent().text().trim());
    const selfResult = parseEpisodeFromText(selfText);
    if (selfResult) return selfResult.label;

    // 2. Check table row context
    const row = $(el).closest('tr');
    if (row.length) {
        const firstTd = row.find('td').first().text().trim();
        const rowResult = parseEpisodeFromText(firstTd);
        if (rowResult) return rowResult.label;
        // Fallback: bare number in table cell
        if (/^\d+$/.test(firstTd)) {
            const epNum = parseInt(firstTd, 10);
            const epStr = `E${String(epNum).padStart(2, '0')}`;
            return seasonPrefix ? `${seasonPrefix}${epStr}` : `Episode ${epNum}`;
        }
    }

    // 3. Walk preceding siblings to find episode heading
    let curr = $(el).closest('p, div, td, tr, li');
    let found = false;
    let episodeText = '';
    while (curr.length && !found) {
        let sib = curr.prev();
        while (sib.length) {
            const name = sib[0].name.toLowerCase();
            const sibText = sib.text().trim();
            if (/^h[1-6]$/.test(name) || (name === 'p' && sibText.toLowerCase().includes('episode'))) {
                if (sibText) {
                    episodeText = sibText;
                    found = true;
                    break;
                }
            }
            sib = sib.prev();
        }
        curr = curr.parent();
    }

    if (episodeText) {
        const headingResult = parseEpisodeFromText(episodeText);
        if (headingResult) return headingResult.label;

        // Fallback: clean non-standard text
        const cleanText = episodeText.replace(/^[-:\s]+|[-:\s]+$/g, '').trim();
        const matchNum = cleanText.match(/\b(\d+)\b/);
        if (matchNum) {
            const epNum = parseInt(matchNum[1], 10);
            const epStr = `E${String(epNum).padStart(2, '0')}`;
            return seasonPrefix ? `${seasonPrefix}${epStr}` : `Episode ${epNum}`;
        }
        return seasonPrefix ? `${seasonPrefix} - ${cleanText}` : cleanText;
    }

    return seasonPrefix ? `${seasonPrefix}` : '';
}

/**
 * Follow redirects and extract all available direct download buttons/links (FSL, GDrive, PixelDrain, Mega, etc.) from the landing page
 */
async function extractDirectDownloadLinks(url, parentUrl = null) {
    try {
        console.log('[MovieScraper] Fetching landing page to extract hosts:', url);
        const html = await fetchHtmlWithRetry(url, parentUrl);
        const $ = cheerio.load(html);
        
        const pageTitle = $('title').text() || $('h1').text() || '';
        
        const hosts = [];
        // Strictly collect V-Cloud links from Nextdrive pages (vcloud, katdrive, kmhd, hubdrive)
        const keywords = ['vcloud', 'katdrive', 'kmhd', 'hubdrive'];
        
        $('a[href]').each((_, el) => {
            const href = $(el).attr('href');
            let text = $(el).text().trim().replace(/\s+/g, ' ');
            if (!href) return;
            
            const lowerHref = href.toLowerCase();
            const lowerText = text.toLowerCase();

            if (lowerHref.includes('hubcloud') || lowerHref.includes('gpdl')) return;
            
            // Check if the link points to a V-Cloud download host
            const isHostLink = keywords.some(kw => lowerHref.includes(kw)) || lowerText.includes('v-cloud') || lowerText.includes('vcloud');
            
            if (isHostLink) {
                // Exclude category, tag, etc.
                if (lowerHref.includes('/category/') || lowerHref.includes('/tag/') || lowerHref.includes('/genre/') || lowerHref.includes('?s=')) {
                    return;
                }
                // Exclude logo/home links
                if (href === '/' || (href.includes('nexdrive.fit') && !lowerHref.includes('/download') && !lowerHref.includes('?'))) {
                    return;
                }
                
                // Clean up text if it is just a URL
                if (text.startsWith('http')) {
                    try {
                        const parsed = new URL(text);
                        text = parsed.hostname;
                    } catch(e) {}
                }
                
                const episodeText = findEpisodeText($, el, pageTitle);
                
                // Avoid duplicates
                if (!hosts.some(h => h.href === href)) {
                    hosts.push({ 
                        text: text || 'Download Link', 
                        href,
                        episode: episodeText || undefined
                    });
                }
            }
        });
        
        if (hosts.length > 0) {
            return hosts;
        }
        
        // Fallback to resolving the first landing link if we didn't find any direct links
        let landingUrl = await resolveLandingLink(url, parentUrl);
        return [{ text: 'Default Download Link', href: landingUrl }];
    } catch (err) {
        console.error('[MovieScraper] extractDirectDownloadLinks failed:', err.message);
        return [{ text: 'Original Landing Link', href: url }];
    }
}

/**
 * Extract direct download URLs for Gofile.io links using official Gofile API
 */
async function extractGofileDirectLink(url) {
    try {
        const contentIdMatch = url.match(/\/d\/([a-zA-Z0-9]+)/);
        if (!contentIdMatch) return [];
        const contentId = contentIdMatch[1];

        console.log(`[MovieScraper] Extracting Gofile direct links for contentId: ${contentId}`);

        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
            'Accept': '*/*',
            'Origin': 'https://gofile.io',
            'Referer': `https://gofile.io/d/${contentId}`
        };

        // 1. Get wt parameter from config.js
        let wt = '4fd6sg89d7s6';
        try {
            const configRes = await axios.get('https://gofile.io/dist/js/config.js', { headers, timeout: 5000 });
            const wtMatch = configRes.data.match(/wt\s*=\s*['"]([^'"]+)['"]/);
            if (wtMatch && wtMatch[1]) wt = wtMatch[1];
        } catch (_) {}

        // 2. Create guest account token
        let token = '';
        try {
            const accRes = await axios.post('https://api.gofile.io/accounts', {}, { headers, timeout: 8000 });
            token = accRes.data?.data?.token || '';
        } catch (_) {}

        const reqHeaders = {
            ...headers,
            ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        };

        // 3. Fetch folder contents
        const contentUrl = `https://api.gofile.io/contents/${contentId}?wt=${wt}`;
        const res = await axios.get(contentUrl, { headers: reqHeaders, timeout: 10000 });

        if (res.data && res.data.status === 'ok' && res.data.data && res.data.data.children) {
            const children = res.data.data.children;
            const links = [];
            Object.values(children).forEach(item => {
                const directUrl = item.link || (item.server && item.name ? `https://${item.server}.gofile.io/download/web/${item.id || item.name}/${encodeURIComponent(item.name)}` : null);
                if (directUrl) {
                    links.push({
                        text: item.name || 'Gofile Direct Link',
                        href: directUrl,
                        headers: token ? { 'Cookie': `accountToken=${token}`, 'Referer': 'https://gofile.io/' } : {}
                    });
                }
            });
            if (links.length > 0) return links;
        } else if (res.data && res.data.status === 'error-notPremium') {
            console.warn(`[MovieScraper] Gofile folder ${contentId} requires Premium account`);
        }
    } catch (err) {
        console.error('[MovieScraper] extractGofileDirectLink failed:', err.message);
    }
    return [];
}

/**
 * Scrapes a landing/redirect page (vcloud.zip, gdflix, fastdl, filebee, hubcloud)
 * and extracts all sub-options (like FSL Server, FSLv2, GDrive, PixelDrain, etc.)
 */
async function extractSubOptions(url, parentUrl = null) {
    try {
        console.log('[MovieScraper] Extracting sub-options from:', url);

        // Remote VCloud Server (your PC via cloudflared tunnel) — highest priority
        const vcloudServer = process.env.VCLOUD_SERVER;
        const vcloudSecret = process.env.VCLOUD_SECRET || 'danie2026';
        if (vcloudServer) {
            try {
                console.log(`[MovieScraper] Trying remote VCloud server for sub-options: ${vcloudServer}`);
                const remoteRes = await axios.get(`${vcloudServer}/suboptions`, {
                    params: { url, key: vcloudSecret },
                    timeout: 15000
                });
                if (remoteRes.data && remoteRes.data.success && remoteRes.data.subOptions && remoteRes.data.subOptions.length > 0) {
                    console.log(`[MovieScraper] Remote VCloud server returned ${remoteRes.data.subOptions.length} sub-options`);
                    return remoteRes.data.subOptions;
                }
            } catch (remoteErr) {
                console.warn(`[MovieScraper] Remote VCloud server sub-options failed: ${remoteErr.message}`);
            }
        }

        // 1. Handle Filebee links directly
        if (url.includes('filebee.xyz')) {
            const html = await fetchHtmlWithRetry(url, parentUrl);
            const $ = cheerio.load(html);
            const finalLinks = [];
            $('a[href*="cdn-cgi/content"], a[href*="filepress"]').each((_, el) => {
                const href = $(el).attr('href');
                const text = $(el).text().trim() || 'Filebee Direct Link';
                if (href) finalLinks.push({ text, href });
            });
            if (finalLinks.length > 0) return finalLinks;
        }

        // 2. Handle Gofile.io links directly via API
        if (url.includes('gofile.io')) {
            const gofileLinks = await extractGofileDirectLink(url);
            if (gofileLinks && gofileLinks.length > 0) return gofileLinks;
        }

        const html = await fetchHtmlWithRetry(url, parentUrl);
        const $ = cheerio.load(html);

        // 2. Check for `var reurl = "..."` (used by hubcdn.sbs, fastdl, gadgetsweb)
        const reurlMatch = html.match(/reurl\s*=\s*['"]([^'"]+)['"]/i);
        if (reurlMatch && reurlMatch[1]) {
            const reurl = reurlMatch[1];
            let target = reurl;
            try {
                const parsedUrl = new URL(reurl);
                const rParam = parsedUrl.searchParams.get('r');
                const linkParam = parsedUrl.searchParams.get('link');
                if (rParam) {
                    const decodedR = Buffer.from(rParam, 'base64').toString('utf8');
                    try {
                        const parsedDec = new URL(decodedR);
                        const subLink = parsedDec.searchParams.get('link');
                        if (subLink) target = subLink;
                        else target = decodedR;
                    } catch (e) {
                        target = decodedR;
                    }
                } else if (linkParam) {
                    target = linkParam;
                }
            } catch (e) {}

            console.log('[MovieScraper] Resolved var reurl target:', target);
            return [{ text: 'Direct CDN Link', href: target }];
        }

        // 3. Check if landing page (nexdrive / HubDrive) contains intermediate host links (V-Cloud ONLY)
        const lowerUrl = url.toLowerCase();
        const isAlreadyVcloud = lowerUrl.includes('vcloud');

        if (!isAlreadyVcloud) {
            const hostLinks = [];
            const keywords = ['vcloud', 'katdrive', 'kmhd', 'hubdrive'];

            $('a[href]').each((_, el) => {
                const href = $(el).attr('href');
                const text = $(el).text().trim();
                if (!href || href.startsWith('#') || href.includes('javascript:')) return;

                const lowerHref = href.toLowerCase();
                const isHostLink = keywords.some(kw => lowerHref.includes(kw));
                const isJunk = !href.startsWith('http') || lowerHref.includes('hubcloud') || lowerHref.includes('gpdl') || lowerHref.includes('signup') || lowerHref.includes('login') || lowerHref.includes('telegram') || lowerHref.includes('/tg/') || lowerHref.includes('t.me') || lowerHref.includes('/admin') || lowerHref.includes('.fans') || lowerHref.includes('category');

                if (isHostLink && !isJunk) {
                    if (!hostLinks.some(hl => hl.href === href)) {
                        hostLinks.push({ text: text || 'V-Cloud Server', href });
                    }
                }
            });

            if (hostLinks.length > 0) {
                console.log(`[MovieScraper] Found ${hostLinks.length} V-Cloud link(s) on landing page (${url}).`);
                return hostLinks;
            }
        }

        // 4. Default: HubCloud / VCloud / GDflix double atob script or var url
        const scriptContent = $('script').text() || '';
        let decodedLink = null;

        const atobRegex = /atob\(\s*atob\(\s*['"]([^'"]+)['"]\s*\)\s*\)/g;
        let match = atobRegex.exec(scriptContent);
        if (match && match[1]) {
            try {
                const step1 = Buffer.from(match[1], 'base64').toString('utf8');
                decodedLink = Buffer.from(step1, 'base64').toString('utf8');
            } catch (e) {
                console.error('[MovieScraper] Failed decoding double atob:', e.message);
            }
        }

        if (!decodedLink) {
            const varUrlRegex = /var\s+url\s*=\s*['"]([^'"]+)['"]/i;
            const matchVar = varUrlRegex.exec(scriptContent);
            if (matchVar && matchVar[1]) {
                decodedLink = matchVar[1];
            }
        }

        if (!decodedLink && url.includes('/video/')) {
            const videoDl = $('div.vd > center > a').attr('href');
            if (videoDl) {
                decodedLink = videoDl;
            }
        }
        if (!decodedLink) {
            const genBtnHref = $('a#download[href]').attr('href') ||
                               $('a[href]:contains("Generate Direct Download Link")').attr('href');
            if (genBtnHref && genBtnHref !== url) {
                decodedLink = genBtnHref;
                console.log('[MovieScraper] Following HubCloud step-1 generate button (subOptions):', decodedLink);
            }
        }

        if (decodedLink) {
            if (!decodedLink.startsWith('http')) {
                const parsed = new URL(url);
                decodedLink = `${parsed.protocol}//${parsed.host}${decodedLink.startsWith('/') ? '' : '/'}${decodedLink}`;
            }

            console.log('[MovieScraper] Fetching final download landing page to extract options:', decodedLink);
            const dlHtml = await fetchHtmlWithRetry(decodedLink, url);
            const dl$ = cheerio.load(dlHtml);

            // Check for JS script override of Pixeldrain (e.g. var pxl = "https://pixeldrain.dev/u/...")
            const pxlScriptMatch = dlHtml.match(/var\s+pxl\s*=\s*['"]([^'"]+)['"]/i);
            let pxlOverrideUrl = null;
            if (pxlScriptMatch && pxlScriptMatch[1]) {
                pxlOverrideUrl = applyPixeldrainWorkerProxy(pxlScriptMatch[1]);
            }

            const finalLinks = [];
            dl$('h2 a.btn, div.card-body a.btn, a.btn, a[href]').each((_, el) => {
                let href = dl$(el).attr('href');
                let id = dl$(el).attr('id') || '';
                let text = dl$(el).text().trim().replace(/\s+/g, ' ');

                const lowerText = text.toLowerCase();
                const lowerHref = href ? href.toLowerCase() : '';
                if (
                    id === 'tgbtn' ||
                    lowerText.includes('telegram') ||
                    lowerText.includes('downoad') ||
                    lowerHref.includes('/tg/') ||
                    lowerHref.includes('telegram') ||
                    lowerHref.includes('t.me') ||
                    lowerText.includes('login') ||
                    lowerText.includes('admin') ||
                    lowerText.includes('idm') ||
                    lowerText.includes('ida') ||
                    isAdLink(href, text)
                ) {
                    return;
                }

                if (href && (href.startsWith('http') || href.startsWith('/'))) {
                    if (!href.startsWith('http')) {
                        const parsed = new URL(decodedLink);
                        href = `${parsed.protocol}//${parsed.host}${href.startsWith('/') ? '' : '/'}${href}`;
                    }

                    // Normalize outdated gpdl2.hubcloud.cx / gpdl.hubcloud.cx to hubcloud.cx
                    href = href.replace(/gpdl\d*\.hubcloud\.cx/, 'hubcloud.cx');

                    if (!isAdLink(href, text) && !finalLinks.some(fl => fl.href === href)) {
                        finalLinks.push({ text: text || 'Download Link', href });
                    }
                }
            });

            if (pxlOverrideUrl) {
                finalLinks.push({ text: 'PixelServer (Cloudflare Proxy)', href: pxlOverrideUrl });
            }

            if (finalLinks.length > 0) {
                const matchFsl = finalLinks.filter(l => {
                    const t = `${l.text} ${l.href}`.toLowerCase();
                    return (t.includes('fsl') || t.includes('fastserver') || t.includes('r2.dev')) && !t.includes('fslv2') && !t.includes('fsl v2') && !t.includes('fsl-v2') && !isAdLink(l.href, l.text);
                });
                const matchFslv2 = finalLinks.filter(l => {
                    const t = `${l.text} ${l.href}`.toLowerCase();
                    return (t.includes('fslv2') || t.includes('fsl v2') || t.includes('fsl-v2')) && !isAdLink(l.href, l.text);
                });
                const matchPixeldrain = finalLinks.filter(l => {
                    const t = `${l.text} ${l.href}`.toLowerCase();
                    return (t.includes('pixeldrain') || t.includes('pixelserver') || t.includes('sriflix')) && !isAdLink(l.href, l.text);
                }).map(l => ({
                    ...l,
                    href: applyPixeldrainWorkerProxy(l.href)
                }));
                const match10G = finalLinks.filter(l => {
                    const t = `${l.text} ${l.href}`.toLowerCase();
                    return (t.includes('10gbps') || t.includes('10 gbps') || t.includes('g-direct') || t.includes('gdirect')) && !isAdLink(l.href, l.text);
                });
                const matchOtherDirect = finalLinks.filter(l => {
                    const t = `${l.text} ${l.href}`.toLowerCase();
                    return !t.includes('telegram') && !t.includes('admin') && !t.includes('pixeldrain') && !t.includes('pixelserver') && !t.includes('sriflix') && !isAdLink(l.href, l.text);
                });

                const sortedServers = [...matchFsl, ...matchFslv2, ...matchPixeldrain, ...match10G, ...matchOtherDirect];
                const seen = new Set();
                const uniqueServers = sortedServers.filter(s => {
                    if (seen.has(s.href)) return false;
                    seen.add(s.href);
                    return true;
                });

                if (uniqueServers.length > 0) {
                    return uniqueServers;
                }
                return finalLinks;
            }
        }

        // Fallback: Parse direct download buttons right from the current page (e.g. HubCloud /box/... pages)
        const directButtons = extractDownloadButtonsFromHtml(html, url);
        if (directButtons.length > 0) {
            console.log(`[MovieScraper] Extracted ${directButtons.length} direct server button(s) straight from page.`);
            return directButtons.map(b => ({ text: b.text, href: b.href }));
        }

        return [];
    } catch (err) {
        console.error('[MovieScraper] extractSubOptions failed:', err.message);
        return [];
    }
}


/**
 * ============================================================
 * HDHub4u Sitemap-based Fallback Search
 * ============================================================
 * The Typesense API at search.pingora.fyi gets 403 from cloud/datacenter IPs
 * (GitHub Codespaces, Azure, etc.). This fallback fetches all post URLs from
 * the HDHub4u XML sitemaps and searches against them locally.
 * The sitemap is cached in memory and refreshed every 6 hours.
 */

// In-memory sitemap cache
let _sitemapCache = { urls: [], lastFetched: 0 };
const SITEMAP_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours in ms
let _sitemapFetchPromise = null; // prevent concurrent fetches

/**
 * Fetch all post URLs from HDHub4u sitemaps (14 sitemap files, ~13k+ URLs).
 * Uses in-memory cache with 6-hour TTL.
 */
async function getHdhub4uSitemapUrls() {
    const now = Date.now();
    if (_sitemapCache.urls.length > 0 && (now - _sitemapCache.lastFetched) < SITEMAP_CACHE_TTL) {
        return _sitemapCache.urls;
    }

    // Prevent concurrent fetches (multiple searches happening at once)
    if (_sitemapFetchPromise) {
        return _sitemapFetchPromise;
    }

    _sitemapFetchPromise = (async () => {
        try {
            console.log('[DanieSearch] Fetching HDHub4u sitemaps for fallback search index...');
            const allUrls = [];

            // First fetch the sitemap index to discover all post-sitemap files
            let sitemapFiles = [];
            try {
                const indexRes = await axios.get('https://new3.hdhub4u.cl/sitemap.xml', {
                    headers: HEADERS,
                    timeout: 15000
                });
                const $ = cheerio.load(indexRes.data, { xmlMode: true });
                $('sitemap loc').each((_, el) => {
                    const loc = $(el).text();
                    if (loc.includes('post-sitemap')) {
                        sitemapFiles.push(loc);
                    }
                });
            } catch (e) {
                console.warn('[DanieSearch] Sitemap index fetch failed, using known pattern:', e.message);
            }

            // Fallback: if index fetch failed, use known pattern (post-sitemap through post-sitemap14)
            if (sitemapFiles.length === 0) {
                for (let i = 1; i <= 14; i++) {
                    const suffix = i === 1 ? '' : String(i);
                    sitemapFiles.push(`https://new3.hdhub4u.cl/post-sitemap${suffix}.xml`);
                }
            }

            // Fetch all sitemap files concurrently (batch of 4 at a time for speed)
            const batchSize = 4;
            for (let i = 0; i < sitemapFiles.length; i += batchSize) {
                const batch = sitemapFiles.slice(i, i + batchSize);
                const results = await Promise.allSettled(
                    batch.map(url =>
                        axios.get(url, { headers: HEADERS, timeout: 15000 })
                            .then(res => {
                                const $ = cheerio.load(res.data, { xmlMode: true });
                                const urls = [];
                                $('url loc').each((_, el) => urls.push($(el).text()));
                                return urls;
                            })
                    )
                );
                for (const result of results) {
                    if (result.status === 'fulfilled') {
                        allUrls.push(...result.value);
                    }
                }
            }

            console.log(`[DanieSearch] Sitemap index loaded: ${allUrls.length} URLs from ${sitemapFiles.length} sitemaps`);
            _sitemapCache = { urls: allUrls, lastFetched: Date.now() };
            return allUrls;
        } catch (err) {
            console.error('[DanieSearch] Sitemap fetch failed:', err.message);
            return _sitemapCache.urls; // Return stale cache if available
        } finally {
            _sitemapFetchPromise = null;
        }
    })();

    return _sitemapFetchPromise;
}

/**
 * Search HDHub4u posts using the cached sitemap URLs.
 * Performs fuzzy matching on URL slugs.
 */
async function searchHdhub4uViaSitemap(query) {
    const urls = await getHdhub4uSitemapUrls();
    if (urls.length === 0) return [];

    const lq = query.toLowerCase().replace(/[^a-z0-9\s]/g, '');
    const words = lq.split(/\s+/).filter(w => w.length > 1);
    if (words.length === 0) return [];

    const scored = [];
    for (const url of urls) {
        // Extract slug from URL
        const slug = url.replace(/\/$/, '').split('/').pop() || '';
        const cleanSlug = slug.replace(/-/g, ' ').toLowerCase();

        let score = 0;
        let matchedWords = 0;

        for (const word of words) {
            if (cleanSlug.includes(word)) {
                score += word.length;
                matchedWords++;
            }
        }

        // Skip if the primary keyword (first word) doesn't match
        if (!cleanSlug.includes(words[0])) continue;
        if (matchedWords === 0) continue;

        // Bonus for matching ALL query words
        if (matchedWords === words.length) score += 20;
        // Bonus for matching most words
        if (matchedWords >= words.length * 0.75) score += 10;

        // Build a readable title from slug
        const title = slug
            .replace(/-/g, ' ')
            .replace(/\b\w/g, c => c.toUpperCase())
            .replace(/^\s+|\s+$/g, '');

        scored.push({
            title,
            permalink: url,
            thumbnail: null,
            score,
            matchedWords
        });
    }

    // Sort by score descending, then shorter URLs first (more specific)
    scored.sort((a, b) => b.score - a.score || a.permalink.length - b.permalink.length);

    // Return top 15 results
    return scored.slice(0, 15).map(({ title, permalink, thumbnail }) => ({
        title,
        permalink,
        thumbnail
    }));
}

/**
 * Search HDHub4u via Typesense API with robust retries, query variants, and full headers.
 * Falls back to sitemap-based search if Typesense API fails (e.g., 403 from cloud IPs).
 */
async function searchHdhub4u(query) {
    if (!query || !query.trim()) return [];
    const today = new Date().toISOString().split('T')[0];

    const cleanQuery = query.trim();
    const queriesToTry = [cleanQuery];

    // If query has spaces (e.g. "dare devil born"), also try joining/cleaning words as fallback
    const words = cleanQuery.split(/\s+/);
    if (words.length > 1) {
        const joined = words.join('');
        if (!queriesToTry.includes(joined)) queriesToTry.push(joined);
        const firstTwo = words.slice(0, 2).join(' ');
        if (!queriesToTry.includes(firstTwo)) queriesToTry.push(firstTwo);
    }

    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
        'Referer': 'https://new3.hdhub4u.cl/search.html',
        'Origin': 'https://new3.hdhub4u.cl',
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'cross-site'
    };

    // === PRIMARY: Try Typesense API ===
    let typesenseFailed = false;
    for (const q of queriesToTry) {
        console.log(`[DanieSearch] Trying HDHub4u Typesense search: "${q}"...`);
        const apiUrl = new URL('https://search.pingora.fyi/collections/post/documents/search');
        apiUrl.searchParams.append('q', q);
        apiUrl.searchParams.append('query_by', 'post_title,category,stars,director,imdb_id');
        apiUrl.searchParams.append('query_by_weights', '4,2,2,2,4');
        apiUrl.searchParams.append('sort_by', 'sort_by_date:desc');
        apiUrl.searchParams.append('limit', 15);
        apiUrl.searchParams.append('highlight_fields', 'none');
        apiUrl.searchParams.append('use_cache', 'true');
        apiUrl.searchParams.append('page', 1);
        apiUrl.searchParams.append('analytics_tag', today);

        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const res = await axios.get(apiUrl.toString(), {
                    headers,
                    httpsAgent: browserHttpsAgent,
                    timeout: 8000
                });

                if (res.data && res.data.hits && res.data.hits.length > 0) {
                    console.log(`[DanieSearch] Typesense search succeeded for "${q}" (${res.data.hits.length} hits)`);
                    return res.data.hits.map(h => ({
                        title: h.document.post_title.replace(/&amp;/g, '&'),
                        permalink: h.document.permalink.startsWith('http') ? h.document.permalink : `https://new3.hdhub4u.cl${h.document.permalink.startsWith('/') ? '' : '/'}${h.document.permalink}`,
                        thumbnail: h.document.post_thumbnail
                    }));
                }
            } catch (err) {
                const status = err.response ? err.response.status : 'N/A';
                console.error(`[DanieSearch] Typesense attempt ${attempt} failed for "${q}": ${err.message} (status=${status})`);
                if (status === 403 || status === 503) {
                    typesenseFailed = true;
                    break; // Don't retry on 403/503, go straight to fallback
                }
                if (attempt < 2) await new Promise(r => setTimeout(r, 500));
            }
        }
        if (typesenseFailed) break; // Skip other query variants, go to fallback
    }

    // === FALLBACK: Search via sitemap ===
    console.log(`[DanieSearch] Typesense API unavailable, falling back to sitemap search for "${cleanQuery}"...`);
    try {
        const sitemapResults = await searchHdhub4uViaSitemap(cleanQuery);
        if (sitemapResults.length > 0) {
            console.log(`[DanieSearch] Sitemap fallback found ${sitemapResults.length} results for "${cleanQuery}"`);
            return sitemapResults;
        }
    } catch (err) {
        console.error('[DanieSearch] Sitemap fallback failed:', err.message);
    }

    return [];
}

/**
 * Concurrency runner helper (executes at most limit functions concurrently)
 */
async function runWithConcurrency(items, limit, workerFn) {
    const results = new Array(items.length);
    let index = 0;

    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (index < items.length) {
            const currentIndex = index++;
            try {
                results[currentIndex] = await workerFn(items[currentIndex], currentIndex);
            } catch (err) {
                console.error(`[ConcurrencyRunner] Item ${currentIndex} failed:`, err.message);
                results[currentIndex] = null;
            }
        }
    });

    await Promise.all(workers);
    return results;
}

/**
 * Resolves a single VCloud episode link with a 20s timeout and strict server prioritization (fslv2 > fsl > 10gbps)
 */
async function resolveSingleVcloudEpisode(vUrl, referer = null, timeoutMs = 20000) {
    const cancelTokenSource = axios.CancelToken.source();
    const timer = setTimeout(() => {
        cancelTokenSource.cancel(`Extraction timed out after ${timeoutMs / 1000} seconds`);
    }, timeoutMs);

    try {
        const HEADERS = {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',
            'Referer': referer || 'https://vegamovies.im/'
        };

        // Step 1: Fetch the VCloud episode page
        const vRes = await axios.get(vUrl, {
            headers: HEADERS,
            cancelToken: cancelTokenSource.token,
            timeout: timeoutMs,
            httpsAgent: browserHttpsAgent
        });

        // Parse response for double atob or var url
        let tokenUrl = null;
        const atobMatch = (vRes.data || '').match(/atob\(\s*atob\(\s*['"]([^'"]+)['"]\s*\)\s*\)/);
        if (atobMatch) {
            const s1 = Buffer.from(atobMatch[1], 'base64').toString('utf8');
            tokenUrl = Buffer.from(s1, 'base64').toString('utf8');
        } else {
            const varUrlRegex = /var\s+url\s*=\s*['"]([^'"]+)['"]/i;
            const matchVar = varUrlRegex.exec(vRes.data || '');
            if (matchVar && matchVar[1]) {
                tokenUrl = matchVar[1];
            }
        }

        if (!tokenUrl) {
            tokenUrl = vUrl;
        }

        let fullTokenUrl = tokenUrl;
        if (!fullTokenUrl.startsWith('http')) {
            const parsed = new URL(vUrl);
            fullTokenUrl = `${parsed.protocol}//${parsed.host}${fullTokenUrl.startsWith('/') ? '' : '/'}${fullTokenUrl}`;
        }

        // Step 2: Fetch decoded server page if tokenUrl differs from vUrl
        let serverHtml = vRes.data;
        if (fullTokenUrl !== vUrl) {
            const dlRes = await axios.get(fullTokenUrl, {
                headers: { ...HEADERS, 'Referer': vUrl },
                cancelToken: cancelTokenSource.token,
                timeout: timeoutMs,
                httpsAgent: browserHttpsAgent
            });
            serverHtml = dlRes.data;
        }

        const $ = cheerio.load(serverHtml || '');
        const servers = [];

        $('a[href]').each((_, a) => {
            const h = $(a).attr('href');
            const text = $(a).text().trim();
            if (h && (h.startsWith('http') || h.startsWith('/'))) {
                const lowerText = text.toLowerCase();
                const lowerH = h.toLowerCase();
                if (!lowerH.includes('telegram') && !lowerH.includes('.fans') && !lowerText.includes('login') && !lowerText.includes('admin') && text) {
                    let fullH = h;
                    if (!fullH.startsWith('http')) {
                        const parsed = new URL(fullTokenUrl);
                        fullH = `${parsed.protocol}//${parsed.host}${fullH.startsWith('/') ? '' : '/'}${fullH}`;
                    }
                    servers.push({ text, href: fullH });
                }
            }
        });

        // Step 3: Server selection (FSL > FSLv2 > Pixeldrain > 10Gbps)
        const matchFsl = servers.find(s => {
            const t = `${s.text} ${s.href}`.toLowerCase();
            return (t.includes('fsl') || t.includes('fsl server') || t.includes('fastserver')) && !t.includes('fslv2') && !t.includes('fsl v2') && !t.includes('fsl-v2');
        });

        const matchFslv2 = servers.find(s => {
            const t = `${s.text} ${s.href}`.toLowerCase();
            return t.includes('fslv2') || t.includes('fsl v2') || t.includes('fsl-v2');
        });

        const matchPixeldrain = servers.find(s => {
            const t = `${s.text} ${s.href}`.toLowerCase();
            return t.includes('pixeldrain') || t.includes('pixelserver') || t.includes('sriflix');
        });

        const match10g = servers.find(s => {
            const t = `${s.text} ${s.href}`.toLowerCase();
            return t.includes('10gbps') || t.includes('10 gbps') || t.includes('g-direct') || t.includes('gdirect') || t.includes('gpdl');
        });

        // Step 3: Server selection based on user-configured hostPriority from domain_manager
        const hostPriority = getHostPriority();
        const availableOptions = [
            { type: 'FSL', key: 'fsl', item: matchFsl },
            { type: 'FSLv2', key: 'fslv2', item: matchFslv2 },
            { type: 'Pixeldrain', key: 'pixeldrain', item: matchPixeldrain },
            { type: '10Gbps', key: '10gbps', item: match10g }
        ].filter(c => c.item !== undefined);

        availableOptions.sort((a, b) => {
            const idxA = hostPriority.indexOf(a.key);
            const idxB = hostPriority.indexOf(b.key);
            const rankA = idxA !== -1 ? idxA : 999;
            const rankB = idxB !== -1 ? idxB : 999;
            return rankA - rankB;
        });

        if (availableOptions.length === 0) {
            console.log(`[SeriesVcloudExtractor] No compatible server found for: ${vUrl}`);
            return null;
        }

        const selected = availableOptions[0].item;
        const serverType = availableOptions[0].type;

        let directUrl = selected.href;
        if (serverType === 'Pixeldrain' || directUrl.includes('pixeldrain') || directUrl.includes('sriflix')) {
            directUrl = applyPixeldrainWorkerProxy(directUrl);
        }

        // If 10gbps, resolve redirect chain / link= parameter if present
        if (serverType === '10Gbps') {
            try {
                let redirectUrl = await resolveFinalUrl(directUrl);
                if (redirectUrl && redirectUrl.includes('link=')) {
                    redirectUrl = redirectUrl.split('link=')[1];
                    if (redirectUrl.includes('&')) redirectUrl = redirectUrl.split('&')[0];
                    redirectUrl = decodeURIComponent(redirectUrl);
                }
                directUrl = redirectUrl || directUrl;
            } catch (e) {
                console.error(`[SeriesVcloudExtractor] 10Gbps redirect chain resolution error:`, e.message);
            }
        }

        return {
            serverType,
            serverText: selected.text,
            directUrl
        };
    } catch (err) {
        console.error(`[SeriesVcloudExtractor] Episode resolution failed for ${vUrl}:`, err.message);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Extracts all series episodes from a Nextdrive page:
 * - Collects all VCloud episode links from landing page.
 * - Extracts 2 episode links simultaneously (concurrency = 2).
 * - Applies a 20-second timeout per episode.
 * - Filters servers to ONLY keep 1 link per episode in order of fslv2 > fsl > 10gbps (rejecting all others).
 * - Returns a formatted WhatsApp copyable message.
 */
async function extractSeriesVcloudLinks(nextdriveUrl, options = {}) {
    const timeoutMs = options.timeoutMs || 20000;
    const concurrency = options.concurrency || 2;
    const referer = options.referer || 'https://vegamovies.im/';

    console.log(`[SeriesVcloudExtractor] Scraping Nextdrive landing page: ${nextdriveUrl}`);

    const res = await axios.get(nextdriveUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',
            'Referer': referer
        },
        timeout: timeoutMs,
        httpsAgent: browserHttpsAgent
    });

    const $ = cheerio.load(res.data);
    const pageTitle = $('title').text().trim() || $('h1').text().trim() || 'Series Episodes';

    const rawLinks = [];
    $('a[href]').each((i, el) => {
        const href = $(el).attr('href');
        if (href && href.includes('vcloud')) {
            if (!rawLinks.some(l => l.href === href)) {
                let epLabel = findEpisodeText($, el, pageTitle);
                if (!epLabel || epLabel.trim() === '' || epLabel.toLowerCase().includes('download')) {
                    epLabel = `Episode ${String(rawLinks.length + 1).padStart(2, '0')}`;
                }
                rawLinks.push({
                    index: rawLinks.length + 1,
                    epLabel,
                    href
                });
            }
        }
    });

    console.log(`[SeriesVcloudExtractor] Found ${rawLinks.length} VCloud episode link(s).`);

    if (rawLinks.length === 0) {
        return {
            title: pageTitle,
            episodes: [],
            whatsappMessage: `❌ No VCloud episode links found on landing page.`
        };
    }

    const workerFn = async (item) => {
        console.log(`[SeriesVcloudExtractor] Processing [${item.epLabel}] (Concurrency 2): ${item.href}`);
        const resolved = await resolveSingleVcloudEpisode(item.href, nextdriveUrl, timeoutMs);
        if (resolved) {
            return {
                epLabel: item.epLabel,
                index: item.index,
                serverType: resolved.serverType,
                directUrl: resolved.directUrl
            };
        }
        return null;
    };

    const results = await runWithConcurrency(rawLinks, concurrency, workerFn);
    const resolvedEpisodes = results.filter(Boolean);

    let whatsappMessage = `📺 *${pageTitle}*\n\n`;
    if (resolvedEpisodes.length === 0) {
        whatsappMessage += `❌ No valid 10Gbps, FSLv2, or FSL links could be extracted.`;
    } else {
        resolvedEpisodes.forEach(ep => {
            whatsappMessage += `*${ep.epLabel}* (${ep.serverType}):\n\`${ep.directUrl}\`\n\n`;
        });
        whatsappMessage += `_Extracted ${resolvedEpisodes.length}/${rawLinks.length} episode(s) (Priority: FSLv2 > FSL > 10Gbps)._`;
    }

    return {
        title: pageTitle,
        totalFound: rawLinks.length,
        resolvedCount: resolvedEpisodes.length,
        episodes: resolvedEpisodes,
        whatsappMessage: whatsappMessage.trim()
    };
}

/**
 * Helper to query search.php / ts-search.php JSON search endpoints for Vegamovies & Rogmovies
 */
/**
 * Helper to query search.php / ts-search.php JSON search endpoints for Vegamovies & Rogmovies
 */
async function searchSiteApi(siteName, domain, query) {
    const results = [];
    const cleanDomain = domain.endsWith('/') ? domain : domain + '/';
    const apiPaths = siteName.toLowerCase().includes('rog') 
        ? ['search.php', 'ts-search.php'] 
        : ['search.php'];

    for (const path of apiPaths) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const url = `${cleanDomain}${path}?q=${encodeURIComponent(query)}&page=1`;
                console.log(`[SearchAPI] Querying ${siteName} API (Attempt ${attempt}): ${url}`);
                const res = await axios.get(url, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
                        'Accept': 'application/json, text/plain, */*',
                        'Referer': cleanDomain
                    },
                    timeout: 10000
                });
                if (res.data && Array.isArray(res.data.hits) && res.data.hits.length > 0) {
                    for (const h of res.data.hits) {
                        let permalink = h.document?.permalink || '';
                        if (permalink && !permalink.startsWith('http')) {
                            permalink = `${cleanDomain}${permalink.startsWith('/') ? permalink.slice(1) : permalink}`;
                        }
                        let thumbnail = h.document?.post_thumbnail || null;
                        if (thumbnail && !thumbnail.startsWith('http')) {
                            thumbnail = `${cleanDomain}${thumbnail.startsWith('/') ? thumbnail.slice(1) : thumbnail}`;
                        }
                        let title = h.document?.post_title || h.document?.title || '';
                        if (permalink && title && !results.some(p => p.link === permalink)) {
                            results.push({ site: siteName, title, link: permalink, thumbnail });
                        }
                    }
                    if (results.length > 0) break;
                }
                break; // Exit retry loop if request completed cleanly
            } catch (e) {
                console.log(`[SearchAPI] ${siteName} ${path} error (Attempt ${attempt}): ${e.message}`);
                if (attempt < 2) await new Promise(r => setTimeout(r, 1000));
            }
        }
        if (results.length > 0) break;
    }
    return results;
}

/**
 * Scrape homepage posts or category feeds for Vegamovies / Rogmovies / HDHub4u
 */
async function scrapeHomepagePosts(site = 'vegamovies', category = null) {
    const siteKey = site.toLowerCase().includes('rog') ? 'rogmovies' : (site.toLowerCase().includes('hdhub') ? 'hdhub4u' : 'vegamovies');
    const domain = getDomain(siteKey);
    const cleanDomain = domain.endsWith('/') ? domain : domain + '/';

    let url = cleanDomain;
    if (category) {
        url = `${cleanDomain}category/${encodeURIComponent(category)}/`;
    }

    console.log(`[MovieScraper] Scraping ${siteKey} posts: ${url}`);
    const posts = [];

    // 1. Try HTML scraping first
    try {
        const html = await fetchHtmlWithRetry(url);
        const $ = cheerio.load(html);

        $('article, .post-item, .blog-post, h2.entry-title, .entry-title, h2, h3, div.post-thumbnail').each((_, el) => {
            const a = $(el).is('a') ? $(el) : $(el).find('a[href]').first();
            const img = $(el).find('img').first().attr('src') || $(el).find('img').first().attr('data-src') || $(el).find('img').first().attr('srcset');
            if (a.length) {
                let href = a.attr('href');
                let title = a.text().trim() || $(el).text().trim();
                if (href && title && title.length > 5 && !href.includes('/category/') && !href.includes('/tag/') && !href.includes('/page/') && !posts.some(p => p.link === href)) {
                    let cleanTitleText = title.replace(/\s+/g, ' ').trim();
                    let fullHref = href.startsWith('http') ? href : `${cleanDomain}${href.startsWith('/') ? href.slice(1) : href}`;
                    let fullThumb = img ? (img.startsWith('http') ? img : `${cleanDomain}${img.startsWith('/') ? img.slice(1) : img}`) : null;
                    posts.push({
                        site: siteKey === 'rogmovies' ? 'Rogmovies' : (siteKey === 'hdhub4u' ? 'HDHub4u' : 'Vegamovies'),
                        title: cleanTitleText,
                        link: fullHref,
                        thumbnail: fullThumb
                    });
                }
            }
        });
    } catch (err) {
        console.warn(`[MovieScraper] HTML homepage fetch failed for ${siteKey}: ${err.message}`);
    }

    // 2. API fallback if HTML parsing returned < 3 posts
    if (posts.length < 3) {
        console.log(`[MovieScraper] Fetching ${siteKey} homepage feed via API fallback...`);
        try {
            const apiHits = await searchSiteApi(siteKey === 'rogmovies' ? 'Rogmovies' : 'Vegamovies', cleanDomain, '2025');
            if (apiHits && apiHits.length > 0) {
                for (const h of apiHits) {
                    if (!posts.some(p => p.link === h.link)) {
                        posts.push(h);
                    }
                }
            }
            if (posts.length < 3) {
                const apiHits2 = await searchSiteApi(siteKey === 'rogmovies' ? 'Rogmovies' : 'Vegamovies', cleanDomain, '2024');
                if (apiHits2 && apiHits2.length > 0) {
                    for (const h of apiHits2) {
                        if (!posts.some(p => p.link === h.link)) {
                            posts.push(h);
                        }
                    }
                }
            }
        } catch (apiErr) {
            console.warn(`[MovieScraper] API homepage fallback warning:`, apiErr.message);
        }
    }

    return posts.slice(0, 15);
}

/**
 * Smart movie and TV series search function with concurrent dual-site search (Vegamovies + Rogmovies)
 * and multi-factor candidate post scoring (Title Similarity + Release Year Match + Language Tags + Origin Routing)
 */
async function searchMoviesAndSeries(query, origin = 'non-indian', options = {}) {
    const cleanQuery = query.replace(/1080p|720p|480p|4k|season\s*\d+|episode\s*\d+/gi, '').trim();
    const targetYear = options.year || (query.match(/\b(19\d\d|20\d\d)\b/) ? query.match(/\b(19\d\d|20\d\d)\b/)[1] : null);
    const targetLang = (options.language || '').toLowerCase();
    const forcedSite = (options.site || '').toLowerCase();

    console.log(`🔍 [UnifiedSearch] Searching Vegamovies & Rogmovies (Origin: ${origin}, Year: ${targetYear || 'Any'}, Lang: ${targetLang || 'Any'}, Site: ${forcedSite || 'Both'}) for: "${cleanQuery}"`);

    const candidatePosts = [];
    const rogDomain = getDomain('rogmovies');
    const vegaDomain = getDomain('vegamovies');

    // Prepare sites to search
    let sitesToSearch = [];
    if (forcedSite.includes('rog')) {
        sitesToSearch = [{ site: 'Rogmovies', domain: rogDomain }];
    } else if (forcedSite.includes('vega')) {
        sitesToSearch = [{ site: 'Vegamovies', domain: vegaDomain }];
    } else {
        // Default: Search BOTH Rogmovies and Vegamovies concurrently!
        sitesToSearch = [
            { site: 'Rogmovies', domain: rogDomain },
            { site: 'Vegamovies', domain: vegaDomain }
        ];
    }

    // Concurrent search on all target sites
    const sitePromises = sitesToSearch.map(async (s) => {
        const siteHits = [];
        // 1. Try API search
        const apiHits = await searchSiteApi(s.site, s.domain, cleanQuery);
        siteHits.push(...apiHits);

        // 2. HTML search fallback if API gave 0 hits
        if (siteHits.length === 0) {
            try {
                const htmlUrl = `${s.domain}?s=${encodeURIComponent(cleanQuery)}`;
                console.log(`[UnifiedSearch] Querying ${s.site} HTML fallback: ${htmlUrl}`);
                const html = await fetchHtmlWithRetry(htmlUrl);
                const $ = cheerio.load(html);
                $('article, .post-item, h2.entry-title, .entry-title').each((_, el) => {
                    const a = $(el).is('a') ? $(el) : $(el).find('a[href]').first();
                    const img = $(el).find('img').first().attr('src') || $(el).find('img').first().attr('data-src');
                    if (a.length) {
                        const href = a.attr('href');
                        const title = a.text().trim() || $(el).text().trim();
                        if (href && title && !href.includes('/category/') && !href.includes('/tag/') && !siteHits.some(p => p.link === href)) {
                            siteHits.push({ site: s.site, title, link: href, thumbnail: img || null });
                        }
                    }
                });
            } catch (err) {
                console.log(`[UnifiedSearch] ${s.site} HTML fallback error: ${err.message}`);
            }
        }
        return siteHits;
    });

    const searchResults = await Promise.all(sitePromises);
    for (const hits of searchResults) {
        for (const post of hits) {
            if (!candidatePosts.some(p => p.link === post.link)) {
                candidatePosts.push(post);
            }
        }
    }

    // Multi-factor Scoring Function for Candidate Ranking
    const queryTokens = cleanQuery.toLowerCase().split(/\s+/).filter(t => t.length > 1);

    candidatePosts.forEach(post => {
        let score = 0;
        const lowerTitle = (post.title || '').toLowerCase();

        // 1. Title Token Similarity
        queryTokens.forEach(token => {
            if (lowerTitle.includes(token)) {
                score += token.length * 5;
            }
        });

        // 2. Release Year Match (Huge Bonus for exact year match e.g. 2023)
        if (targetYear) {
            if (lowerTitle.includes(targetYear)) {
                score += 100; // Major score boost for matching target year!
            } else {
                score -= 30; // Penalty if year differs
            }
        }

        // 3. Language Match (e.g. Tamil, Hindi, Dual Audio, Multi Audio)
        if (targetLang) {
            if (lowerTitle.includes(targetLang)) {
                score += 50;
            }
        }

        // 4. Origin & Site Preference
        if (origin === 'indian') {
            if (post.site === 'Rogmovies') score += 20;
            if (/hindi|tamil|telugu|malayalam|kannada|bollywood|org/i.test(lowerTitle)) {
                score += 15;
            }
        }

        // 5. General Audio Preferences (Hindi / Dual Audio / ORG Audio)
        if (/dual audio|multi audio|org audio/i.test(lowerTitle)) score += 10;
        if (/hindi/i.test(lowerTitle)) score += 5;

        post._score = score;
    });

    // Sort candidate posts by composite score descending
    candidatePosts.sort((a, b) => (b._score || 0) - (a._score || 0));

    console.log(`✅ [UnifiedSearch] Collected & scored ${candidatePosts.length} candidate post(s) for "${cleanQuery}". Top match: "${candidatePosts[0]?.title || 'None'}" (${candidatePosts[0]?.site || 'N/A'}, Score: ${candidatePosts[0]?._score || 0}).`);
    return candidatePosts;
}

module.exports = {
    browserHttpsAgent,
    applyPixeldrainWorkerProxy,
    isDirectMediaUrl,
    isPresignedCloudUrl,
    probeDownloadCandidate,
    extractAllDirectCandidates,
    isAdLink,
    fetchHtmlWithRetry,
    fetchTmdbMetadata,
    fetchTmdbById,
    fetchTmdbTrailerUrl,
    downloadYoutubeVideoUrl,
    scrapePostPage,
    resolveLandingLink,
    resolveVcloudLink,
    resolveFinalUrl,
    cleanTitle,
    scrapeAllPostLinks,
    extractDirectDownloadLinks,
    extractSubOptions,
    extractGofileDirectLink,
    searchHdhub4u,
    searchHdhub4uViaSitemap,
    getHdhub4uSitemapUrls,
    extractSeriesVcloudLinks,
    resolveSingleVcloudEpisode,
    runWithConcurrency,
    searchMoviesAndSeries,
    scrapeHomepagePosts
};
