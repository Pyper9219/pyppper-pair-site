import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Pairing sessions storage (in-memory)
// Structure: sessionId -> { sock, saveCreds, cleanNumber, paired, creds, createdAt, expiresAt, connState, pairingCode, pairingResolve, pairingReject }
const sessions = new Map();

// Cleanup sessions older than 10 minutes
const SESSION_TTL_MS = 10 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      try { session.sock.end(undefined); } catch (_) {}
      sessions.delete(sessionId);
      console.log(`[CLEANUP] Removed expired session ${sessionId}`);
    }
  }
}, 60 * 1000);

// Helper: build session string from creds
function buildSessionString(creds, cleanNumber) {
  const sessionData = {
    noiseKey: creds.noiseKey,
    pairingEphemeralKeyPair: creds.pairingEphemeralKeyPair,
    signedIdentityKey: creds.signedIdentityKey,
    signedPreKey: creds.signedPreKey,
    registrationId: creds.registrationId,
    advSecretKey: creds.advSecretKey,
    processedHistoryMessages: creds.processedHistoryMessages || [],
    nextPreKeyId: creds.nextPreKeyId || 813,
    firstUnuploadedPreKeyId: creds.firstUnuploadedPreKeyId || 813,
    accountSyncCounter: creds.accountSyncCounter || 0,
    accountSettings: creds.accountSettings || { unarchiveChats: false },
    registered: creds.registered || true,
  };
  return `PYPPER-MD;;;${Buffer.from(JSON.stringify(sessionData)).toString('base64')}`;
}

// Helper: cleanup a session
function cleanupSession(session) {
  try { session.sock.end(undefined); } catch (_) {}
}

// Health check endpoint for Render
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now(), sessions: sessions.size });
});

// POST /api/pair - Generate pairing code
app.post('/api/pair', async (req, res) => {
  try {
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ error: 'Phone number required' });
    }

    const cleanNumber = phoneNumber.replace(/\D/g, '');
    if (!cleanNumber) {
      return res.status(400).json({ error: 'Invalid phone number' });
    }

    const jid = `${cleanNumber}@s.whatsapp.net`;

    console.log(`[PAIR] Starting pairing for ${cleanNumber}`);

    // Fetch latest Baileys version for compatibility
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[PAIR] Using Baileys version: ${version.join('.')} (latest: ${isLatest})`);

    const { state, saveCreds } = await useMultiFileAuthState(`/tmp/baileys_auth_${cleanNumber}`);

    // Check if already authenticated (existing session)
    if (state.creds && state.creds.registered) {
      console.log(`[PAIR] Already authenticated for ${cleanNumber}, returning existing session`);
      const sessionString = buildSessionString(state.creds, cleanNumber);
      return res.json({
        success: true,
        paired: true,
        sessionId: sessionString,
        phoneNumber: cleanNumber,
        message: 'Already paired — returning existing session',
      });
    }

    // Create socket with keepAlive and proper configuration for Render
    const sock = makeWASocket({
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['PYPPER MD', 'Chrome', '1.0.0'],
      keepAliveIntervalMs: 10000, // Send keep-alive every 10 seconds
      // Increase timeouts for Render cold starts
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      // Handle network issues
      retryRequestDelayMs: 500,
      maxMsgRetryCount: 3,
    });

    const sessionId = `pair_${cleanNumber}_${Date.now()}`;
    const session = {
      sock,
      saveCreds,
      cleanNumber,
      paired: false,
      creds: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      connState: 'connecting',
      pairingPromise: null,
    };
    sessions.set(sessionId, session);

    // Promise that resolves when socket is connected or fails
    let connResolve, connReject;
    const connPromise = new Promise((resolve, reject) => {
      connResolve = resolve;
      connReject = reject;
    });

    // Longer timeout for Render cold starts (60 seconds)
    let connTimeout = setTimeout(() => {
      connReject(new Error('Connection timeout - WhatsApp server not responding (Render cold start?)'));
    }, 60000);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      const s = sessions.get(sessionId);
      if (!s) return;

      s.connState = connection || 'unknown';
      console.log(`[PAIR] Session ${sessionId} connection state: ${connection}`, lastDisconnect ? `disconnect: ${lastDisconnect.error?.message}` : '');

      if (connection === 'open') {
        clearTimeout(connTimeout);
        connResolve();
        console.log(`[PAIR] Session ${sessionId} socket OPEN — ready for pairing code`);
      } else if (connection === 'close') {
        const isLoggedOut = lastDisconnect
          && lastDisconnect.error
          && lastDisconnect.error.output
          && lastDisconnect.error.output.statusCode === DisconnectReason.loggedOut;

        if (isLoggedOut) {
          clearTimeout(connTimeout);
          connReject(new Error('WhatsApp logged out'));
          sessions.delete(sessionId);
          console.log(`[PAIR] Session ${sessionId} logged out, removed`);
        } else {
          console.log(`[PAIR] Session ${sessionId} socket closed — keeping alive`, { reason: lastDisconnect?.error?.message });
          // Don't reject — socket may reconnect
        }
      }
    });

    sock.ev.on('connection.error', (error) => {
      const s = sessions.get(sessionId);
      if (s) console.error(`[PAIR] Socket error for ${sessionId}:`, error.message);
      // Only reject if we haven't connected yet
      if (s && s.connState !== 'open') {
        clearTimeout(connTimeout);
        connReject(error);
      }
    });

    // Wait for socket to connect before requesting pairing code
    try {
      await connPromise;
    } catch (err) {
      try { sock.end(undefined); } catch (_) {}
      sessions.delete(sessionId);
      return res.status(500).json({ error: err.message || 'Failed to connect to WhatsApp' });
    }

    // Socket is now connected — request pairing code with retry
    let pairingCode = null;
    let lastError = null;
    const maxRetries = 3;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[PAIR] Attempt ${attempt}/${maxRetries} to generate pairing code`);
        pairingCode = await sock.requestPairingCode(jid);
        console.log(`[PAIR] Pairing code generated: ${pairingCode}`);
        break;
      } catch (err) {
        lastError = err;
        console.log(`[PAIR] Attempt ${attempt}/${maxRetries} failed: ${err.message}`);
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 2000 * attempt));
        }
      }
    }

    if (!pairingCode) {
      try { sock.end(undefined); } catch (_) {}
      sessions.delete(sessionId);
      throw lastError || new Error('Connection closed while pairing');
    }

    session.pairingCode = pairingCode;

    return res.json({
      success: true,
      pairingCode,
      sessionId,
      expiresIn: Math.floor(SESSION_TTL_MS / 1000),
      message: 'Enter this code in WhatsApp → Linked Devices → Link a Device → Link with phone number',
    });

  } catch (error) {
    console.error('Pairing error:', error);
    return res.status(500).json({ error: error.message || 'Connection closed while pairing' });
  }
});

// POST /api/pair-status - Check if pairing has completed and get Session ID
app.post('/api/pair-status', (req, res) => {
  try {
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.status(400).json({ error: 'Session ID required' });
    }

    const session = sessions.get(sessionId);

    if (!session) {
      return res.status(404).json({ error: 'Session not found or expired' });
    }

    // Check if creds are available (pairing completed)
    if (session.sock.authState.creds && session.sock.authState.creds.registered) {
      session.paired = true;
      session.creds = session.sock.authState.creds;
    }

    if (session.paired && session.creds) {
      const sessionString = buildSessionString(session.creds, session.cleanNumber);
      cleanupSession(session);
      sessions.delete(sessionId);

      return res.json({
        success: true,
        paired: true,
        sessionId: sessionString,
        phoneNumber: session.cleanNumber,
      });
    }

    return res.json({
      success: false,
      paired: false,
      connState: session.connState || 'unknown',
      message: 'Waiting for pairing... Enter the code in WhatsApp and keep this page open.',
    });
  } catch (error) {
    console.error('Pair status error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// POST /api/session - Legacy endpoint (alias for pair-status)
app.post('/api/session', (req, res) => {
  const { sessionId } = req.body;
  if (!sessionId) {
    return res.status(400).json({ error: 'Session ID required' });
  }
  const session = sessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found or expired' });
  }
  
  // Check if creds are available (pairing completed)
  if (session.sock.authState.creds && session.sock.authState.creds.registered) {
    session.paired = true;
    session.creds = session.sock.authState.creds;
  }
  
  if (session.paired && session.creds) {
    const sessionString = buildSessionString(session.creds, session.cleanNumber);
    cleanupSession(session);
    sessions.delete(sessionId);
    return res.json({ success: true, paired: true, sessionId: sessionString, phoneNumber: session.cleanNumber });
  }
  return res.json({ success: false, paired: false, connState: session.connState || 'unknown', message: 'Waiting for pairing... Enter the code in WhatsApp and keep this page open.' });
});

// Fallback - serve index.html for all other routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`PYPPER MD Pairing Site running on port ${PORT}`);
});