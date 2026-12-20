import pino from 'pino';
import { makeWASocket, useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';

const sessions = new Map();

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
      message: `Enter this code in WhatsApp → Linked Devices → Link a Device → Link with phone number`
    });

  } catch (error) {
    console.error('Pairing error:', error);
    return res.status(500).json({ error: error.message });
  }
};