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
// Structure: sessionId -> { sock, saveCreds, cleanNumber, paired, creds, createdAt }
const sessions = new Map();

// Cleanup sessions older than 15 minutes to prevent memory leaks
const SESSION_TTL_MS = 15 * 60 * 1000;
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

    // Retry pairing code generation — WhatsApp sometimes closes the first connection
    // A fresh socket is created for each attempt since a failed socket can't be reused
    let pairingCode = null;
    let lastError = null;
    let sock = null;
    const maxRetries = 3;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        sock = makeWASocket({
          auth: state,
          printQRInTerminal: false,
          logger: pino({ level: 'silent' }),
          browser: ['PYPPER MD', 'Chrome', '1.0.0'],
          keepAlive: true,
        });

        pairingCode = await sock.requestPairingCode(jid);
        break; // success — exit retry loop
      } catch (err) {
        lastError = err;
        console.log(`[PAIR] Attempt ${attempt}/${maxRetries} failed: ${err.message}`);
        try { sock?.end(undefined); } catch (_) {}
        sock = null;
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 2000 * attempt)); // backoff before next attempt
        }
      }
    }

    if (!pairingCode || !sock) {
      throw lastError || new Error('Connection closed while pairing');
    }
    
    const sessionId = `pair_${cleanNumber}_${Date.now()}`;
    sessions.set(sessionId, { 
      sock, 
      saveCreds, 
      cleanNumber, 
      paired: false, 
      creds: null, 
      createdAt: Date.now() 
    });

    sock.ev.on('creds.update', saveCreds);
    
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect } = update;
      const session = sessions.get(sessionId);
      if (!session) return;

      if (connection === 'open') {
        session.paired = true;
        session.creds = state.creds;
        console.log(`[PAIR] Session ${sessionId} connected and paired`);
      } else if (connection === 'close') {
        // Do NOT delete the session on close — WhatsApp typically drops the
        // socket after pairing completes. Keep creds available so the user
        // can still retrieve their Session ID via /api/session.
        const isLoggedOut = lastDisconnect 
          && lastDisconnect.error 
          && lastDisconnect.error.output 
          && lastDisconnect.error.output.statusCode === DisconnectReason.loggedOut;
        
        if (isLoggedOut) {
          // WhatsApp explicitly logged out — safe to clean up
          sessions.delete(sessionId);
          console.log(`[PAIR] Session ${sessionId} logged out, removed`);
        } else {
          console.log(`[PAIR] Session ${sessionId} connection closed (will retry)`, { lastDisconnect });
          // Attempt reconnect for transient errors
          if (lastDisconnect && lastDisconnect.error) {
            console.log(`[PAIR] Connection closed: ${lastDisconnect.error.message}`);
          }
        }
      }
    });

    // Handle socket errors explicitly to avoid unhandled rejections / "Connection Closed"
    sock.ev.on('connection.error', (error) => {
      console.error(`[PAIR] Socket error for ${sessionId}:`, error.message);
    });

    return res.json({ 
      success: true, 
      pairingCode,
      sessionId,
      message: 'Enter this code in WhatsApp → Linked Devices → Link a Device → Link with phone number'
    });

  } catch (error) {
    console.error('Pairing error:', error);
    return res.status(500).json({ error: error.message || 'Connection closed while pairing' });
  }
});

// POST /api/session - Check pairing status and get session ID
app.post('/api/session', (req, res) => {
  try {
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.status(400).json({ error: 'Session ID required' });
    }

    const session = sessions.get(sessionId);
    
    if (!session) {
      return res.status(404).json({ error: 'Session not found or expired' });
    }

    if (!session.paired || !session.creds) {
      return res.json({ 
        success: false, 
        paired: false, 
        message: 'Waiting for pairing...' 
      });
    }

    const creds = session.creds;
    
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

    const sessionString = `PYPPER-MD;;;${Buffer.from(JSON.stringify(sessionData)).toString('base64')}`;

    // Clean up after successful retrieval
    try { session.sock.end(undefined); } catch (_) {}
    sessions.delete(sessionId);

    return res.json({ 
      success: true, 
      paired: true, 
      sessionId: sessionString,
      phoneNumber: session.cleanNumber
    });

  } catch (error) {
    console.error('Session error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Fallback - serve index.html for all other routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`PYPPER MD Pairing Site running on port ${PORT}`);
});