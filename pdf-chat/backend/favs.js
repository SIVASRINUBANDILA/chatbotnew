const { getDb } = require('./db');
const { respond, corsOk, verifyToken } = require('./helpers');
const SECRET = process.env.JWT_SECRET || 'ragpdfchat_fallback_secret';

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return corsOk;
  const userId = verifyToken(event, SECRET)?.userId || 'guest';

  try {
    const col = (await getDb()).collection('favorites');

    if (event.httpMethod === 'GET') {
      return respond(200, await col.find({ userId }).sort({ savedAt: -1 }).toArray());
    }

    const { content } = JSON.parse(event.body || '{}');
    if (!content) return respond(400, { error: 'content required' });

    if (event.httpMethod === 'POST') {
      const dup = await col.findOne({ content, userId });
      if (!dup) await col.insertOne({ content, userId, savedAt: new Date(), date: new Date().toLocaleString() });
      return respond(200, { ok: true, duplicate: !!dup });
    }

    if (event.httpMethod === 'DELETE') {
      await col.deleteOne({ content, userId });
      return respond(200, { ok: true });
    }

    return respond(405, { error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[Favs] error:', err);
    return respond(500, { error: err.message });
  }
};
