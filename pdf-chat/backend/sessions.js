const { getDb } = require('./db');
const { respond, corsOk, verifyToken } = require('./helpers');
const SECRET = process.env.JWT_SECRET || 'ragpdfchat_fallback_secret';

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return corsOk;
  const userId = verifyToken(event, SECRET)?.userId || 'guest';

  try {
    const col = (await getDb()).collection('sessions');

    if (event.httpMethod === 'GET') {
      return respond(200, await col.find({ userId }).sort({ updatedAt: -1 }).limit(30).toArray());
    }

    const body = JSON.parse(event.body || '{}');

    if (event.httpMethod === 'POST') {
      const { id, title, messages } = body;
      if (!id || !messages) return respond(400, { error: 'id and messages required' });
      await col.updateOne(
        { id, userId },
        { $set: { id, userId, title: title || 'Untitled', messages, updatedAt: new Date() } },
        { upsert: true }
      );
      return respond(200, { ok: true });
    }

    if (event.httpMethod === 'DELETE') {
      if (!body.id) return respond(400, { error: 'id required' });
      await col.deleteOne({ id: body.id, userId });
      return respond(200, { ok: true });
    }

    return respond(405, { error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[Sessions] error:', err);
    return respond(500, { error: err.message });
  }
};
