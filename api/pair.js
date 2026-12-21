import pino from 'pino';
import { makeWASocket, useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';

const sessions = new Map();

// Cleanup sessions older than 15 minutes
const SESSION_TTL_MS = 15 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      try { session.sock.end(undefined); } catch (_) {}
      sessions.delete(sessionId);
    }
  }
}, 60 * 1000);

export default async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { phoneNumber } = req.body;

  if (!phoneNumber) {
    return res.status(400).json({ error: 'Phone number required' });
  }

  try {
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
      } else if (connection === 'close') {
        // Keep session on close so creds can still be retrieved via /api/session
        const isLoggedOut = lastDisconnect 
          && lastDisconnect.error 
          && lastDisconnect.error.output 
          && lastDisconnect.error.output.statusCode === DisconnectReason.loggedOut;
        
        if (isLoggedOut) {
          sessions.delete(sessionId);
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
      message: `Enter this code in WhatsApp → Linked Devices → Link a Device → Link with phone number`
    });

  } catch (error) {
    console.error('Pairing error:', error);
    return res.status(500).json({ error: error.message || 'Connection closed while pairing' });
  }
};
