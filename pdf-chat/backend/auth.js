const { getDb } = require('./db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { generateOTP } = require('./utils');
const { sendOTPEmail } = require('./email-service');
const { respond, corsOk } = require('./helpers');

const SECRET = process.env.JWT_SECRET || 'ragpdfchat_fallback_secret';

function makeToken(user) {
  return jwt.sign(
    { userId: user._id.toString(), name: user.name, email: user.email },
    SECRET,
    { expiresIn: '7d' }
  );
}

/** Save a new OTP and email it — shared by register, login-unverified, and resend flows. */
async function saveAndSendOTP(otps, email, name, action) {
  const code = generateOTP();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await otps.updateOne(
    { email, action },
    { $set: { otp: code, expiresAt, name } },
    { upsert: true }
  );
  
  // Log the generated OTP so developers can find it in server logs if SMTP is blocked/failed
  console.log(`[Auth] Generated OTP for user ${email} (action: ${action}) is: ${code}`);

  // Send the email in a non-blocking (fire-and-forget) manner so that SMTP blocks / connection lags
  // on hosting providers (like Render Free tier) do not block or time out the client HTTP request.
  if (process.env.BYPASS_OTP === 'true') {
    console.log(`[Auth] OTP email bypassed for ${email} because BYPASS_OTP=true`);
  } else {
    sendOTPEmail(email, name, code, action).catch(e => {
      console.error('[Auth] OTP background mail sending error:', e.message || e);
    });
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return corsOk;

  const action = (event.queryStringParameters || {}).action || '';

  try {
    const db = await getDb();
    const users = db.collection('users');
    const otps  = db.collection('otps');
    const body  = JSON.parse(event.body || '{}');

    // Ensure TTL index (async, non-blocking)
    otps.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});

    // ── REGISTER ──
    if (action === 'register') {
      const { name, email, password } = body;
      if (!name || !email || !password)
        return respond(400, { error: 'All fields are required.' });
      if (password.length < 6)
        return respond(400, { error: 'Password must be at least 6 characters.' });

      const norm = email.toLowerCase().trim();
      const existing = await users.findOne({ email: norm });
      if (existing && existing.isVerified !== false)
        return respond(409, { error: 'This email is already registered.' });

      const hash = await bcrypt.hash(password, 12);
      if (existing) {
        await users.updateOne({ _id: existing._id }, { $set: { name: name.trim(), password: hash, createdAt: new Date() } });
      } else {
        await users.insertOne({ name: name.trim(), email: norm, password: hash, isVerified: false, createdAt: new Date() });
      }

      await saveAndSendOTP(otps, norm, name.trim(), 'register');
      return respond(200, { pendingVerification: true, email: norm, message: 'Verification code sent to email.' });
    }

    // ── LOGIN ──
    if (action === 'login') {
      const { email, password } = body;
      if (!email || !password)
        return respond(400, { error: 'Email and password are required.' });

      const user = await users.findOne({ email: email.toLowerCase().trim() });
      if (!user || !(await bcrypt.compare(password, user.password)))
        return respond(401, { error: 'Invalid email or password.' });

      if (user.isVerified === false) {
        await saveAndSendOTP(otps, user.email, user.name, 'register');
        return respond(403, {
          error: 'Account not verified. A new OTP has been sent.',
          pendingVerification: true,
          email: user.email,
        });
      }

      return respond(200, { token: makeToken(user), user: { name: user.name, email: user.email } });
    }

    // ── VERIFY OTP ──
    if (action === 'verify-otp') {
      const { email, otp, otpAction, newPassword } = body;
      if (!email || !otp || !otpAction)
        return respond(400, { error: 'Email, OTP, and action are required.' });

      const norm = email.toLowerCase().trim();
      const isBypass = process.env.BYPASS_OTP === 'true' && otp === '123456';

      if (!isBypass) {
        const rec  = await otps.findOne({ email: norm, action: otpAction });
        if (!rec)              return respond(400, { error: 'Invalid or expired OTP.' });
        if (rec.otp !== otp)   return respond(400, { error: 'Invalid OTP code.' });
        if (new Date() > rec.expiresAt) {
          await otps.deleteOne({ _id: rec._id });
          return respond(400, { error: 'OTP expired. Please request a new one.' });
        }
        await otps.deleteOne({ _id: rec._id });
      } else {
        // Clean up database if there was a record
        await otps.deleteOne({ email: norm, action: otpAction }).catch(() => {});
      }

      if (otpAction === 'register') {
        await users.updateOne({ email: norm }, { $set: { isVerified: true } });
        const user = await users.findOne({ email: norm });
        if (!user) return respond(404, { error: 'User registration not found.' });
        return respond(200, { success: true, token: makeToken(user), user: { name: user.name, email: user.email }, message: 'Email verified!' });
      }

      if (otpAction === 'reset') {
        if (!newPassword || newPassword.length < 6)
          return respond(400, { error: 'New password must be at least 6 characters.' });
        const hash = await bcrypt.hash(newPassword, 12);
        await users.updateOne({ email: norm }, { $set: { password: hash, isVerified: true } });
        return respond(200, { success: true, message: 'Password reset! You can now log in.' });
      }

      return respond(400, { error: 'Unsupported OTP action.' });
    }

    // ── CHECK OTP ──
    if (action === 'check-otp') {
      const { email, otp, otpAction } = body;
      if (!email || !otp || !otpAction)
        return respond(400, { error: 'Email, OTP, and action are required.' });

      const norm = email.toLowerCase().trim();
      const isBypass = process.env.BYPASS_OTP === 'true' && otp === '123456';
      if (isBypass) {
        return respond(200, { valid: true });
      }

      const rec  = await otps.findOne({ email: norm, action: otpAction });
      if (!rec)              return respond(200, { valid: false, error: 'Code not found or expired.' });
      if (rec.otp !== otp)   return respond(200, { valid: false, error: 'Incorrect code.' });
      if (new Date() > rec.expiresAt) {
        return respond(200, { valid: false, error: 'Code expired.' });
      }

      return respond(200, { valid: true });
    }

    // ── FORGOT PASSWORD ──
    if (action === 'forgot-password') {
      const norm = (body.email || '').toLowerCase().trim();
      if (!norm) return respond(400, { error: 'Email address is required.' });

      const user = await users.findOne({ email: norm });
      if (!user) return respond(404, { error: 'No account found with this email.' });

      await saveAndSendOTP(otps, norm, user.name, 'reset');
      return respond(200, { success: true, email: norm, message: 'Password reset code sent to email.' });
    }

    // ── RESEND OTP ──
    if (action === 'resend-otp') {
      const { email, otpAction } = body;
      if (!email || !otpAction) return respond(400, { error: 'Email and action are required.' });

      const norm = email.toLowerCase().trim();
      const user = await users.findOne({ email: norm });
      if (!user) return respond(404, { error: 'User not found.' });

      await saveAndSendOTP(otps, norm, user.name, otpAction);
      return respond(200, { success: true, message: 'New verification code sent.' });
    }

    // ── VERIFY TOKEN ──
    if (action === 'verify') {
      const raw = event.headers['authorization'] || event.headers['Authorization'] || '';
      const token = raw.replace('Bearer ', '').trim();
      if (!token) return respond(401, { error: 'No token' });
      try {
        const decoded = jwt.verify(token, SECRET);
        return respond(200, { valid: true, user: decoded });
      } catch {
        return respond(401, { valid: false, error: 'Token expired or invalid' });
      }
    }

    return respond(400, { error: 'Unknown action.' });
  } catch (err) {
    console.error('[Auth] error:', err);
    return respond(500, { error: 'Server error: ' + err.message });
  }
};
