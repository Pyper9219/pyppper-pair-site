import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeWASocket, useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Pairing sessions storage (in-memory)
// Structure: sessionId -> { sock, saveCreds, cleanNumber, paired, creds, createdAt, expiresAt }
const sessions = new Map();

// Cleanup sessions older than 10 minutes to prevent memory leaks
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

    const { state, saveCreds } = await useMultiFileAuthState(`/tmp/baileys_auth_${cleanNumber}`);

    // Create socket with keepAlive to maintain connection for WhatsApp linking
    const sock = makeWASocket({
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['PYPPER MD', 'Chrome', '1.0.0'],
      keepAlive: true,
    });

    // Generate pairing code with retry
    let pairingCode = null;
    let lastError = null;
    const maxRetries = 3;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        pairingCode = await sock.requestPairingCode(jid);
        break;
      } catch (err) {
        lastError = err;
        console.log(`[PAIR] Attempt ${attempt}/${maxRetries} failed: ${err.message}`);
        try { sock.end(undefined); } catch (_) {}
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 2000 * attempt));
        }
      }
    }

    if (!pairingCode) {
      try { sock.end(undefined); } catch (_) {}
      throw lastError || new Error('Connection closed while pairing');
    }

    const sessionId = `pair_${cleanNumber}_${Date.now()}`;
    sessions.set(sessionId, {
      sock,
      saveCreds,
      cleanNumber,
      paired: false,
      creds: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    });

    sock.ev.on('creds.update', saveCreds);

    // Track pairing state — WhatsApp connects back to complete linking
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect } = update;
      const session = sessions.get(sessionId);
      if (!session) return;

      if (connection === 'open') {
        session.paired = true;
        session.creds = state.creds;
        console.log(`[PAIR] Session ${sessionId} WHATSAPP LINKED — pairing complete`);
      } else if (connection === 'close') {
        const isLoggedOut = lastDisconnect
          && lastDisconnect.error
          && lastDisconnect.error.output
          && lastDisconnect.error.output.statusCode === DisconnectReason.loggedOut;

        if (isLoggedOut) {
          sessions.delete(sessionId);
          console.log(`[PAIR] Session ${sessionId} logged out, removed`);
        } else {
          console.log(`[PAIR] Session ${sessionId} socket closed — keeping alive for re-link`, { lastDisconnect: lastDisconnect?.error?.message });
          // Socket may close transiently; keep session so WhatsApp can reconnect
        }
      }
    });

    sock.ev.on('connection.error', (error) => {
      console.error(`[PAIR] Socket error for ${sessionId}:`, error.message);
    });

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
      message: 'Waiting for pairing... Enter the code in WhatsApp and keep this page open.',
    });
  } catch (error) {
    console.error('Pair status error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// POST /api/session - Legacy endpoint (alias for pair-status)
app.post('/api/session', (req, res) => {
  // Reuse pair-status logic
  const { sessionId } = req.body;
  if (!sessionId) {
    return res.status(400).json({ error: 'Session ID required' });
  }
  // Temporarily redirect to pair-status handler
  req._pairSessionId = sessionId;
  // Create a minimal req for the handler
  const pairReq = { body: { sessionId } };
  const pairRes = {
    status: (code) => { pairRes.statusCode = code; return pairRes; },
    json: (data) => res.status(pairRes.statusCode || 200).json(data),
  };
  // Reuse the logic inline
  const session = sessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found or expired' });
  }
  if (session.paired && session.creds) {
    const sessionString = buildSessionString(session.creds, session.cleanNumber);
    cleanupSession(session);
    sessions.delete(sessionId);
    return res.json({ success: true, paired: true, sessionId: sessionString, phoneNumber: session.cleanNumber });
  }
  return res.json({ success: false, paired: false, message: 'Waiting for pairing... Enter the code in WhatsApp and keep this page open.' });
});

// Fallback - serve index.html for all other routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`PYPPER MD Pairing Site running on port ${PORT}`);
});