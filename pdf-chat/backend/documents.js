/**
 * documents.js — Document persistence (list / save / delete / reprocess).
 * MongoDB doc limit: 16 MB. Base64 adds ~33%, so max source PDF ≈ 10 MB.
 * For larger files, migrate fileBase64 storage to GridFS.
 */
const { getDb }   = require('./db');
const { ObjectId } = require('mongodb');
const { respond, corsOk, verifyToken } = require('./helpers');

const SECRET = process.env.JWT_SECRET || 'ragpdfchat_fallback_secret';

/** Parse docId safely — handles both ObjectId and plain strings. */
function buildFilter(docId, userId) {
  try   { return { _id: new ObjectId(docId), userId }; }
  catch { return { _id: docId, userId }; }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return corsOk;

  const decoded = verifyToken(event, SECRET);
  if (!decoded) return respond(401, { error: 'Unauthorized. Please log in again.' });

  const { userId } = decoded;
  const action = (event.queryStringParameters || {}).action || '';
  const method = event.httpMethod;

  try {
    const col = (await getDb()).collection('documents');

    // LIST
    if (method === 'GET' && action === 'list') {
      const docs = await col.find({ userId }, { projection: { fileBase64: 0 } })
        .sort({ uploadedAt: -1 }).toArray();
      return respond(200, docs);
    }

    const body = JSON.parse(event.body || '{}');

    // GET FILE (base64)
    if (method === 'POST' && action === 'get-file') {
      if (!body.docId) return respond(400, { error: 'docId is required.' });
      const doc = await col.findOne(buildFilter(body.docId, userId), { projection: { fileBase64: 1 } });
      if (!doc?.fileBase64) return respond(404, { error: 'File data not found.' });
      return respond(200, { fileBase64: doc.fileBase64 });
    }

    // SAVE (upsert by name)
    if (method === 'POST' && action === 'save') {
      if (!body.name) return respond(400, { error: 'name is required.' });
      const { name, pageCount, ocrExtracted, text, pages, pageConfidences,
              vectorIndex, fileBase64, nativeRollsCount, processedRollsCount } = body;
      const record = {
        userId, name, uploadedAt: new Date(),
        pageCount: pageCount || 0, ocrExtracted: !!ocrExtracted,
        text: text || '', pages: pages || [],
        pageConfidences: pageConfidences || {},
        vectorIndex: Array.isArray(vectorIndex) ? vectorIndex : [],
        nativeRollsCount: nativeRollsCount || 0,
        processedRollsCount: processedRollsCount || 0,
      };
      if (fileBase64) record.fileBase64 = fileBase64;
      const result = await col.updateOne({ userId, name }, { $set: record }, { upsert: true });
      return respond(200, { success: true, upserted: result.upsertedCount > 0 });
    }

    // DELETE ONE
    if (method === 'DELETE' && action === 'delete') {
      if (!body.docId) return respond(400, { error: 'docId is required.' });
      await col.deleteOne(buildFilter(body.docId, userId));
      return respond(200, { success: true });
    }

    // DELETE ALL
    if (method === 'DELETE' && action === 'deleteAll') {
      const result = await col.deleteMany({ userId });
      return respond(200, { success: true, deleted: result.deletedCount });
    }

    // REPROCESS — return text/pages for re-embedding
    if (method === 'POST' && action === 'reprocess') {
      if (!body.docId) return respond(400, { error: 'docId is required.' });
      const doc = await col.findOne(buildFilter(body.docId, userId), { projection: { text: 1, pages: 1, name: 1 } });
      if (!doc) return respond(404, { error: 'Document not found.' });
      return respond(200, { text: doc.text, pages: doc.pages, name: doc.name });
    }

    return respond(400, { error: 'Unknown action or method.' });
  } catch (err) {
    console.error('[Documents] error:', err);
    return respond(500, { error: 'Server error: ' + err.message });
  }
};
