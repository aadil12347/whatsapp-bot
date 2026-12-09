// ═══════════════════════════════════════════════════════════════════════
//  queen_lite.js — DanieWatch Bot Core Engine
//  100% ANJU-XPRO-V5 Connection Architecture + DanieWatch Command Handover
//
//  Flow:
//    1. Fetch session keys from Supabase → ./session/
//    2. Initialize Baileys socket (ANJU-XPRO-V5 config)
//    3. On connection open → hand over conn to DanieWatch commands
//    4. On disconnect → auto-reconnect using ANJU-XPRO-V5 status code logic
// ═══════════════════════════════════════════════════════════════════════

require('./_suppress_session_logs');

// ── Process-level error handling for Signal Bad MAC errors ──
process.on('uncaughtException', (err) => {
    if (err && err.message && err.message.includes('Bad MAC')) {
        return; // Handled by _suppress_session_logs auto-repair
    }
    console.error('❌ Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
    const msg = (reason && reason.message) || String(reason || '');
    if (msg.includes('Bad MAC')) {
        return; // Handled by _suppress_session_logs auto-repair
    }
    console.error('❌ Unhandled Rejection:', reason);
});

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const NodeCache = require('node-cache');

const {
    default: makeWASocket,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion,
    jidNormalizedUser,
    Browsers,
    proto,
    getContentType,
    DisconnectReason
} = require('anju-xpro-baileys');

// Load config
const envPath = path.join(__dirname, 'config.env');
if (fs.existsSync(envPath)) require('dotenv').config({ path: envPath });

const { uploadSessionToSupabase, downloadSessionFromSupabase } = require('./src/Utils/supabaseSession');

const sess = require('./session');
const SESSION_DIR = path.join(__dirname, 'session');

// ── Logger (silent — ANJU-XPRO-V5 style) ──
const logger = pino({ level: 'silent' });

// ── Message retry cache (ANJU-XPRO-V5 style) ──
const msgRetryCounterCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });

// ── Proto message cache for retry decryption & media re-upload receipts (4-hour TTL) ──
// When group members' phones fail to decrypt or request a media retry on large files (200MB-2GB),
// Baileys calls getMessage() to re-serve the original proto. Caching bot-sent group protos here
// prevents "Waiting for this message" / stuck-loading media on recipients' phones.
const msgProtoCache = new NodeCache({ stdTTL: 14400, checkperiod: 300, maxKeys: 600 });

// ── Group metadata cache (5-min TTL, auto-invalidated on participant/group changes) ──
// Prevents Baileys from re-querying full group participant lists before every single episode upload.
const groupMetadataCache = new NodeCache({ stdTTL: 300, checkperiod: 60, maxKeys: 200 });


// ── State ──
let conn = null;
let startupMessageSent = false;
let _connectTime = 0; // Timestamp when connection opened — used for startup grace period
let _connectTimeSeconds = 0; // Epoch timestamp (in seconds) when connection opened
let _autoRestartTimerSet = false; // Prevent scheduling duplicate auto-restart timers on reconnect
let _reconnectTimer = null; // Prevent overlapping reconnect timers
let _isConnecting = false; // Guard against concurrent connectToWA() calls
let _isShuttingDown = false; // Prevent spurious reconnect during graceful shutdown

function scheduleReconnect(delayMs) {
    if (_isShuttingDown) return;
    if (_reconnectTimer) {
        clearTimeout(_reconnectTimer);
    }
    _reconnectTimer = setTimeout(() => {
        _reconnectTimer = null;
        if (_isShuttingDown) return;
        connectToWA().catch(err => {
            console.error('❌ Reconnect error:', err?.message || err);
            scheduleReconnect(10000);
        });
    }, delayMs);
}

// ── Auto-restart timer ──
const AUTO_RESTART_MINUTES = parseInt(process.env.MAX_RUN_TIME_MINUTES || '0', 10);

// ══════════════════════════════════════════════════════════════════════
//  MAIN CONNECTION FUNCTION — 100% ANJU-XPRO-V5 CONNECTION ENGINE
// ══════════════════════════════════════════════════════════════════════
async function connectToWA() {
    if (_isConnecting) {
        console.log('ℹ️ Connection attempt already in progress — skipping duplicate connectToWA().');
        return;
    }
    _isConnecting = true;
    try {
    if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });

    // ── Step 1: Check/Fetch session keys from Supabase if missing or corrupted ──
    const credsPath = path.join(SESSION_DIR, 'creds.json');
    function hasValidLocalCreds() {
        if (!fs.existsSync(credsPath)) return false;
        try {
            const stat = fs.statSync(credsPath);
            if (stat.size === 0) return false;
            const content = fs.readFileSync(credsPath, 'utf-8');
            if (!content || !content.trim()) return false;
            const parsed = JSON.parse(content);
            return !!(parsed && (parsed.me || parsed.registered !== false));
        } catch (_) {
            return false;
        }
    }

    if (!hasValidLocalCreds()) {
        try {
            console.log('☁️ Fetching session keys from Supabase...');
            const downloaded = await downloadSessionFromSupabase(SESSION_DIR);
            if (downloaded) {
                console.log('✅ Session keys loaded from Supabase successfully.');
            }
        } catch (e) {
            console.warn('⚠️ Supabase session fetch failed (non-fatal):', e.message || e);
        }
    }

    // Secondary local fallback: check sess/ directory
    if (!hasValidLocalCreds()) {
        const sessCredsPath = path.join(__dirname, 'sess', 'creds.json');
        if (fs.existsSync(sessCredsPath) && fs.statSync(sessCredsPath).size > 0) {
            try {
                fs.copyFileSync(sessCredsPath, credsPath);
                console.log('🔄 Restored creds.json from sess/ backup directory.');
            } catch (_) {}
        }
    }

    // Check if creds.json is valid — if not, report and exit
    if (!hasValidLocalCreds()) {
        console.error('❌ No valid creds.json found in session/ directory or Supabase.');
        console.error('   Run "npm run pair" or "node pair.js" to generate a fresh pairing code first.');
        console.error('   The bot cannot connect without valid session credentials.');
        process.exit(1);
    }

    // ── Step 2: Initialize Baileys auth state (ANJU-XPRO-V5 style) ──
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version } = await fetchLatestBaileysVersion();

    // ── Step 3: Create Baileys WebSocket (100% ANJU-XPRO-V5 parameters) ──
    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        browser: Browsers.ubuntu('Chrome'),
        msgRetryCounterCache,
        defaultQueryTimeoutMs: undefined,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,

        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        fireInitQueries: false,
        shouldIgnoreJid: (jid) => jid?.endsWith('@newsletter') || jid?.endsWith('@broadcast'),
        retryRequestDelayMs: 5000, // Slower retries to reduce E2EE renegotiation storm
        cachedGroupMetadata: async (jid) => groupMetadataCache.get(jid),
        getMessage: async (key) => {
            if (key?.id) {
                const cached = msgProtoCache.get(key.id);
                if (cached) return cached;
                try {
                    const danie = require('./src/commands/danie_download');
                    if (danie.getCachedSentMessage) {
                        const sentCached = danie.getCachedSentMessage(key.id);
                        if (sentCached) return sentCached;
                    }
                } catch (_) {}
            }
            return undefined;
        }
    });
    conn = sock;

    // Populate group metadata cache when fetched, and invalidate immediately on participant changes
    if (typeof sock.groupMetadata === 'function') {
        const origGroupMetadata = sock.groupMetadata.bind(sock);
        sock.groupMetadata = async (jid) => {
            const meta = await origGroupMetadata(jid);
            if (meta && jid) {
                try { groupMetadataCache.set(jid, meta); } catch (_) {}
            }
            return meta;
        };
    }
    sock.ev.on('groups.update', (updates) => {
        if (sock !== conn || !Array.isArray(updates)) return;
        for (const u of updates) {
            if (u?.id) groupMetadataCache.del(u.id);
        }
    });
    sock.ev.on('group-participants.update', (ev) => {
        if (sock !== conn) return;
        if (ev?.id) groupMetadataCache.del(ev.id);
    });

    // ══════════════════════════════════════════════════════════════════
    //  CREDENTIAL PERSISTENCE — Save locally on update
    // ══════════════════════════════════════════════════════════════════
    sock.ev.on('creds.update', saveCreds);

    // ══════════════════════════════════════════════════════════════════
    //  CONNECTION LIFECYCLE — 100% ANJU-XPRO-V5 STATUS CODE HANDLING
    // ══════════════════════════════════════════════════════════════════
    sock.ev.on('connection.update', async (update) => {
        // Ignore stale events from a previously replaced socket
        if (sock !== conn) return;
        const { connection, lastDisconnect } = update;

        // ── CONNECTION OPEN: Handover to DanieWatch ──
        if (connection === 'open') {
            if (_reconnectTimer) {
                clearTimeout(_reconnectTimer);
                _reconnectTimer = null;
            }
            _connectTime = Date.now();
            _connectTimeSeconds = Math.floor(_connectTime / 1000);
            sock._startupTime = _connectTime;
            sock._connectTimeSeconds = _connectTimeSeconds;
            console.log('🔥 DanieWatch Bot connected via ANJU-XPRO-V5 engine ✅');

            // Log bot identity for debugging owner/LID matching
            if (sock.user) {
                console.log(`[DanieWatch] 🆔 Bot identity: id=${sock.user.id || 'N/A'}, lid=${sock.user.lid || 'N/A'}, name=${sock.user.name || 'N/A'}`);
            }

            // ── HANDOVER: Initialize DanieWatch command listener IMMEDIATELY ──
            try {
                const danie = require('./src/commands/danie_download');
                if (danie.initUpsertListener) {
                    danie.initUpsertListener(sock);
                    console.log('[DanieWatch] ✅ Listener initialized — commands active IMMEDIATELY!');
                }
            } catch (err) {
                console.error('[DanieWatch] Failed to init listener:', err.message);
            }

            // Upload fresh session to Supabase after successful connection
            try {
                await uploadSessionToSupabase(SESSION_DIR);
                console.log('☁️ Session synced to Supabase after connection open.');
            } catch (_) {}

            // Schedule auto-restart once per process (not duplicated on reconnects)
            if (AUTO_RESTART_MINUTES > 0 && !_autoRestartTimerSet) {
                _autoRestartTimerSet = true;
                console.log(`⏱️ Auto-restart timer: Bot will soft-restart in ${AUTO_RESTART_MINUTES} minutes.`);
                setTimeout(async () => {
                    console.log(`⏰ ${AUTO_RESTART_MINUTES} minutes elapsed. Performing soft restart...`);
                    try {
                        // Wait up to 14 minutes (polling every 30s) for any active download/upload to finish cleanly
                        const danie = require('./src/commands/danie_download');
                        const maxWaitMs = 14 * 60 * 1000;
                        const waitStart = Date.now();
                        while (danie.isTaskRunning && danie.isTaskRunning() && (Date.now() - waitStart < maxWaitMs)) {
                            const remainingSec = Math.round((maxWaitMs - (Date.now() - waitStart)) / 1000);
                            console.log(`[DanieWatch] ⏳ Active download/upload in progress. Deferring soft-restart (up to ${remainingSec}s remaining)...`);
                            await new Promise(r => setTimeout(r, 30000));
                        }
                    } catch (_) {}
                    await gracefulShutdown();
                }, AUTO_RESTART_MINUTES * 60 * 1000);
            }
        }

        // ── CONNECTION CLOSE: ANJU-XPRO-V5 status code evaluation ──
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const reason = lastDisconnect?.error?.message || 'Unknown';
            console.log(`⚠️ Connection closed. Status: ${statusCode}, Reason: ${reason}`);

            // Immediately notify DanieWatch so in-flight uploads wait for the new socket
            try {
                const danie = require('./src/commands/danie_download');
                if (danie.notifyConnectionClosed) {
                    danie.notifyConnectionClosed(sock);
                }
            } catch (_) {}

            if (_isShuttingDown) {
                console.log('[Shutdown] Skipping reconnect because graceful shutdown is in progress.');
                return;
            }

            // 401 = logged out, don't reconnect — session is invalidated
            if (statusCode === 401 || statusCode === DisconnectReason.loggedOut) {
                console.log('❌ Session logged out. Delete session/ folder and re-pair.');
                console.log('   Run "npm run pair" or "node pair.js" to generate fresh credentials.');
                return;
            }

            // 440 = conflict (another instance connected with same keys)
            if (statusCode === 440) {
                console.log('⚠️ Session conflict (Status 440): Another bot instance is active with these credentials. Backing off 30s before reconnecting...');
                scheduleReconnect(30000);
                return;
            }

            // 515 = restart required by WhatsApp server
            if (statusCode === 515) {
                console.log('🔄 Restart required by server. Reconnecting...');
            }

            // Reconnect after delay (428 = rate limited = longer delay)
            const delay = statusCode === 428 ? 10000 : 5000;
            console.log(`🔄 Reconnecting in ${delay / 1000}s...`);
            scheduleReconnect(delay);
        }
    });

    // ══════════════════════════════════════════════════════════════════
    //  MESSAGE HANDLING — Auto-read status + react + cache protos
    // ══════════════════════════════════════════════════════════════════
    // Message upsert: cache direct messages AND bot's own group messages for Signal/media retry support
    sock.ev.on('messages.upsert', async (chatUpdate) => {
        if (sock !== conn) return;
        try {
            if (chatUpdate.type !== 'notify' && chatUpdate.type !== 'append') return;
            for (const msg of (chatUpdate.messages || [])) {
                if (!msg) continue;
                // Skip incoming group messages from other members, but KEEP bot's own (fromMe) group messages!
                if (msg.key?.remoteJid?.endsWith('@g.us') && !msg.key?.fromMe) continue;
                if (msg.key?.id && msg.message) {
                    try { msgProtoCache.set(msg.key.id, msg.message); } catch (_) {}
                }
            }
        } catch (_) {}
    });
    } finally {
        _isConnecting = false;
    }
}

// ══════════════════════════════════════════════════════════════════════
//  GRACEFUL SHUTDOWN — Clean WebSocket close to prevent 440 conflicts
// ══════════════════════════════════════════════════════════════════════
async function gracefulShutdown() {
    if (_isShuttingDown) return;
    _isShuttingDown = true;
    if (_reconnectTimer) {
        clearTimeout(_reconnectTimer);
        _reconnectTimer = null;
    }
    console.log('[Shutdown] 🔌 Disconnecting WhatsApp WebSocket...');
    try {
        if (conn) {
            // conn.end() sends a clean WS close frame
            conn.end(new Error('Graceful shutdown'));
        }
    } catch (_) {}

    // Upload final session state to Supabase before exiting
    try {
        await uploadSessionToSupabase(SESSION_DIR);
        console.log('[Shutdown] ☁️ Final session synced to Supabase.');
    } catch (_) {}

    // Give the WebSocket 3 seconds to fully close
    await new Promise(resolve => setTimeout(resolve, 3000));
    console.log('[Shutdown] ✅ WebSocket closed. Exiting process...');
    process.exit(0);
}

// Handle SIGTERM from start.js parent process
process.on('SIGTERM', async () => {
    console.log('[Shutdown] Received SIGTERM — shutting down gracefully...');
    await gracefulShutdown();
});

// ── Start ──
console.log('🔥> DanieWatch Bot is starting (ANJU-XPRO-V5 Connection Engine)...');
connectToWA().catch(err => {
    console.error('❌ Fatal connection error:', err);
    process.exit(1);
});
