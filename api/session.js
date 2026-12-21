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
    firstUnuploadedPreKeyId: creds.firstUnuploadedPreKeyId || 813,
  };

  const sessionString = `PYPPER-MD;;;${Buffer.from(JSON.stringify(sessionData)).toString('base64')}`;

  sessions.delete(sessionId);
  try { session.sock.end(undefined); } catch (_) {}

  return res.json({ 
    success: true, 
    paired: true, 
    sessionId: sessionString,
    phoneNumber: session.cleanNumber
  });
};
