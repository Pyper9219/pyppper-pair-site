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

// Pairing sessions storage
const sessions = new Map();

// POST /api/pair - Generate pairing code
app.post('/api/pair', async (req, res) => {
  try {
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ error: 'Phone number required' });
    }

    const cleanNumber = phoneNumber.replace(/\D/g, '');
    const jid = `${cleanNumber}@s.whatsapp.net`;

    const { state, saveCreds } = await useMultiFileAuthState(`/tmp/baileys_auth_${cleanNumber}`);
    
    const sock = makeWASocket({
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['PYPPER MD', 'Chrome', '1.0.0'],
    });

    const pairingCode = await sock.requestPairingCode(jid);
    
    const sessionId = `pair_${cleanNumber}_${Date.now()}`;
    sessions.set(sessionId, { sock, saveCreds, cleanNumber, paired: false, creds: null });

    sock.ev.on('creds.update', saveCreds);
    
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;
      if (connection === 'open') {
        const session = sessions.get(sessionId);
        if (session) {
          session.paired = true;
          session.creds = state.creds;
        }
      } else if (connection === 'close') {
        const shouldReconnect = (lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut);
        if (!shouldReconnect) {
          sessions.delete(sessionId);
        }
      }
    });

    return res.json({ 
      success: true, 
      pairingCode,
      sessionId,
      message: 'Enter this code in WhatsApp → Linked Devices → Link a Device → Link with phone number'
    });

  } catch (error) {
    console.error('Pairing error:', error);
    return res.status(500).json({ error: error.message });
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

    sessions.delete(sessionId);
    session.sock.end(undefined);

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