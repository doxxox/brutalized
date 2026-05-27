'use strict';
require('dotenv').config();

const express       = require('express');
const http          = require('http');
const { Server }    = require('socket.io');
const session       = require('express-session');
const passport      = require('passport');
const { Strategy: GoogleStrategy } = require('passport-google-oauth20');
const crypto        = require('crypto');
const fs            = require('fs');
const path          = require('path');

const { db, stmts, uuidv4, getEloTier, calcElo, saveMatchResult } = require('./db');

// ─── ENV ─────────────────────────────────────────────────────────────────────

const PORT           = process.env.PORT           || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || 'brutalized-secret-change-me';
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const CALLBACK_URL   = process.env.CALLBACK_URL   || `http://localhost:${PORT}/auth/google/callback`;

// ─── BOT IPC TOKEN ────────────────────────────────────────────────────────────

const BOT_IPC_TOKEN = crypto.randomBytes(32).toString('hex');
const tokenFilePath = path.join(__dirname, '.bot_token');
fs.writeFileSync(tokenFilePath, BOT_IPC_TOKEN, 'utf8');
console.log(`[IPC] Bot token written to ${tokenFilePath}`);

// ─── SETTINGS TABLE ──────────────────────────────────────────────────────────

db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
db.prepare(`INSERT OR IGNORE INTO settings VALUES ('guestCounter', '0')`).run();

// ─── GUEST COOKIE HELPERS ────────────────────────────────────────────────────

const GUEST_COOKIE_NAME = 'guest_profile';
const GUEST_COOKIE_HMAC_PREFIX = 'brutalized.guest.v1.';

function signGuestPayload(payload) {
  const data = JSON.stringify(payload);
  const sig  = crypto.createHmac('sha256', SESSION_SECRET)
    .update(GUEST_COOKIE_HMAC_PREFIX + data)
    .digest('hex');
  return `${sig}.${Buffer.from(data).toString('base64')}`;
}

function verifyGuestCookie(cookieStr) {
  if (!cookieStr || typeof cookieStr !== 'string') return null;
  const dotIdx = cookieStr.indexOf('.');
  if (dotIdx === -1) return null;
  const sig     = cookieStr.slice(0, dotIdx);
  const b64data = cookieStr.slice(dotIdx + 1);
  let data;
  try {
    data = Buffer.from(b64data, 'base64').toString('utf8');
  } catch (_) {
    return null;
  }
  const expected = crypto.createHmac('sha256', SESSION_SECRET)
    .update(GUEST_COOKIE_HMAC_PREFIX + data)
    .digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) {
    return null;
  }
  try {
    return JSON.parse(data);
  } catch (_) {
    return null;
  }
}

function incrementGuestCounter() {
  const row = db.prepare(`SELECT value FROM settings WHERE key='guestCounter'`).get();
  const next = (parseInt(row ? row.value : '0', 10) || 0) + 1;
  db.prepare(`INSERT INTO settings (key, value) VALUES ('guestCounter', ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(next));
  return next;
}

/**
 * Returns an existing verified guest profile from cookie, or creates a new one.
 * Writes the cookie to res if creating or refreshing.
 */
function getOrCreateGuestProfile(req, res) {
  const rawCookie = req.cookies && req.cookies[GUEST_COOKIE_NAME];
  if (rawCookie) {
    const parsed = verifyGuestCookie(rawCookie);
    if (parsed && typeof parsed.guestNum === 'number') {
      return parsed;
    }
  }
  // Create a new guest profile
  const guestNum = incrementGuestCounter();
  const profile = { guestNum, elo: 400, wins: 0, losses: 0 };
  const signed   = signGuestPayload(profile);
  res.cookie(GUEST_COOKIE_NAME, signed, {
    maxAge:   30 * 24 * 60 * 60 * 1000, // 30 days
    httpOnly: true,
    sameSite: 'lax',
  });
  return profile;
}

// ─── COOKIE PARSER (manual, lightweight) ─────────────────────────────────────

function parseCookies(req, res, next) {
  req.cookies = {};
  const header = req.headers.cookie;
  if (header) {
    header.split(';').forEach((part) => {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) return;
      const key = part.slice(0, eqIdx).trim();
      const val = part.slice(eqIdx + 1).trim();
      req.cookies[key] = val;
    });
  }
  next();
}

// ─── EXPRESS + HTTP ──────────────────────────────────────────────────────────

const app        = express();
const httpServer = http.createServer(app);
const io         = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

// ─── SESSION STORE ───────────────────────────────────────────────────────────

const sessionMiddleware = session({
  secret:            SESSION_SECRET,
  resave:            false,
  saveUninitialized: false,
  cookie: {
    maxAge:   7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
  },
});

// ─── PASSPORT ────────────────────────────────────────────────────────────────

passport.use(new GoogleStrategy(
  {
    clientID:     GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callbackURL:  CALLBACK_URL,
  },
  (accessToken, refreshToken, profile, done) => {
    try {
      const googleId   = profile.id;
      const email      = profile.emails && profile.emails[0] && profile.emails[0].value;
      const rawName    = (profile.displayName || email || `User${Date.now()}`).replace(/\s+/g, '_');
      const avatarUrl  = profile.photos && profile.photos[0] && profile.photos[0].value;
      // Ensure unique username
      let username = rawName.slice(0, 24);
      const countRow   = stmts.getUserCount.get(`${username}%`);
      if (countRow && countRow.count > 0) {
        username = `${username}_${countRow.count}`;
      }
      const id   = uuidv4();
      const user = stmts.upsertGoogleUser.get(id, username, googleId, avatarUrl || null);
      done(null, user);
    } catch (err) {
      done(err);
    }
  }
));

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser((id, done) => {
  try {
    const user = stmts.getUser.get(id);
    done(null, user || false);
  } catch (err) {
    done(err);
  }
});

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────

app.use(parseCookies);
app.use(sessionMiddleware);
app.use(passport.initialize());
app.use(passport.session());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Share session with socket.io
io.use((socket, next) => {
  sessionMiddleware(socket.request, socket.request.res || {}, next);
});
io.use((socket, next) => {
  passport.initialize()(socket.request, socket.request.res || {}, next);
});
io.use((socket, next) => {
  passport.session()(socket.request, socket.request.res || {}, next);
});

// ─── RATE LIMITER (per-IP, 10 req/min) ───────────────────────────────────────

const rateLimitMap = new Map(); // ip -> { count, resetAt }

function rateLimiter(req, res, next) {
  const ip  = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  let entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 60_000 };
    rateLimitMap.set(ip, entry);
  }
  entry.count++;
  if (entry.count > 10) {
    return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
  }
  next();
}

// Clean up stale rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
}, 300_000);

// ─── BAN CHECK MIDDLEWARE ─────────────────────────────────────────────────────

function checkBanned(req, res, next) {
  const user = req.user;
  if (!user) return next();
  const { banned_until, ban_reason } = user;
  if (banned_until === null || banned_until === undefined) return next();
  const nowSec = Math.floor(Date.now() / 1000);
  if (banned_until === -1 || banned_until > nowSec) {
    return res.status(403).json({
      banned: true,
      reason: ban_reason || 'You have been banned.',
      until:  banned_until,
    });
  }
  next();
}

// ─── COUNTRY CACHE ───────────────────────────────────────────────────────────

const countryCache = new Map(); // ip -> { country, countryCode, cachedAt }
const COUNTRY_CACHE_TTL = 60 * 60 * 1000; // 1 hour

async function fetchCountry(ip) {
  const now    = Date.now();
  const cached = countryCache.get(ip);
  if (cached && now - cached.cachedAt < COUNTRY_CACHE_TTL) {
    return { country: cached.country, countryCode: cached.countryCode };
  }
  try {
    const lookupIp = (ip === '::1' || ip === '127.0.0.1') ? '8.8.8.8' : ip;
    const resp = await fetch(`https://ipapi.co/${lookupIp}/json/`);
    if (!resp.ok) throw new Error(`ipapi returned ${resp.status}`);
    const data = await resp.json();
    const result = { country: data.country_name || null, countryCode: data.country_code || null };
    countryCache.set(ip, { ...result, cachedAt: now });
    return result;
  } catch (err) {
    console.error('[Country] Lookup failed:', err.message);
    return { country: null, countryCode: null };
  }
}

// ─── AUTH ROUTES ──────────────────────────────────────────────────────────────

app.get('/auth/google', rateLimiter, passport.authenticate('google', { scope: ['profile', 'email'] }));

app.get('/auth/google/callback', rateLimiter,
  passport.authenticate('google', { failureRedirect: '/?auth=failed' }),
  (req, res) => {
    stmts.updateLastSeen.run(req.user.id);
    res.redirect('/');
  }
);

app.post('/auth/logout', (req, res) => {
  req.logout((err) => {
    if (err) console.error('[Logout] Error:', err);
    req.session.destroy(() => {
      res.clearCookie('connect.sid');
      res.redirect('/');
    });
  });
});

// ─── API: /api/me ─────────────────────────────────────────────────────────────

app.get('/api/me', (req, res) => {
  if (req.user) {
    // Refresh user from DB to get latest data
    const freshUser = stmts.getUser.get(req.user.id);
    return res.json({ user: freshUser, isGuest: false });
  }
  const guestProfile = getOrCreateGuestProfile(req, res);
  res.json({ user: guestProfile, isGuest: true });
});

// ─── API: /api/country ───────────────────────────────────────────────────────

app.get('/api/country', async (req, res) => {
  const ip     = req.ip || req.connection.remoteAddress || '127.0.0.1';
  const result = await fetchCountry(ip);
  res.json(result);
});

app.post('/api/country', checkBanned, (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  const { country } = req.body;
  if (!country || typeof country !== 'string') {
    return res.status(400).json({ error: 'Invalid country' });
  }
  stmts.updateCountry.run(country.slice(0, 64), req.user.id);
  res.json({ ok: true });
});

// ─── API: /api/leaderboard ───────────────────────────────────────────────────

app.get('/api/leaderboard', (req, res) => {
  const top100  = stmts.getLeaderboard.all(100);
  const top20Ids = new Set(stmts.getTop20Ids.all().map((r) => r.id));
  const players = top100.map((u, i) => ({
    rank: i + 1,
    id:          u.id,
    username:    u.username,
    elo:         u.elo,
    ranked_elo:  u.ranked_elo,
    wins:        u.wins,
    losses:      u.losses,
    avatar_url:  u.avatar_url,
    country:     u.country,
    role:        u.role,
    tier:        getEloTier(u.elo, top20Ids.has(u.id)),
    adamBadge:   top20Ids.has(u.id),
  }));
  res.json({ players });
});

// ─── API: /api/user/:username ─────────────────────────────────────────────────

app.get('/api/user/:username', checkBanned, (req, res) => {
  const user = stmts.getUserByUsername.get(req.params.username);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Strip sensitive fields
  const { banned_until, ban_reason, google_id, ...publicUser } = user;
  const top20Ids = new Set(stmts.getTop20Ids.all().map((r) => r.id));
  publicUser.tier     = getEloTier(user.elo, top20Ids.has(user.id));
  publicUser.adamBadge = top20Ids.has(user.id);
  const history = stmts.getMatchHistory.all(user.username, user.username, 20);
  res.json({ user: publicUser, recentMatches: history });
});

// ─── API: /api/match/:id ─────────────────────────────────────────────────────

app.get('/api/match/:id', checkBanned, (req, res) => {
  const match = stmts.getMatch.get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  res.json({ match });
});

// ─── API: /api/report ────────────────────────────────────────────────────────

app.post('/api/report', checkBanned, (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  const { matchId, targetId, reason, detail } = req.body;
  if (!matchId || !targetId || !reason) {
    return res.status(400).json({ error: 'matchId, targetId, and reason are required' });
  }
  const reportId = uuidv4();
  stmts.insertReport.run(reportId, req.user.id, targetId, matchId, reason, detail || null);
  res.json({ ok: true, reportId });
});

// ─── IN-MEMORY STATE ─────────────────────────────────────────────────────────

const presence      = new Map(); // socketId -> { userId, username, elo, status, joinedAt }
const queues        = { casual: [], ranked: [] };
const activeMatches = new Map(); // matchId -> match state
const customRooms   = new Map(); // roomCode -> { p1SocketId, p2SocketId }

let cachedLeaderboard = [];

// ─── LEADERBOARD SYNC ────────────────────────────────────────────────────────

function syncLeaderboard() {
  const top100   = stmts.getLeaderboard.all(100);
  const top20Ids = new Set(stmts.getTop20Ids.all().map((r) => r.id));
  const players  = top100.map((u, i) => ({
    rank:      i + 1,
    id:        u.id,
    username:  u.username,
    elo:       u.elo,
    ranked_elo: u.ranked_elo,
    wins:      u.wins,
    losses:    u.losses,
    avatar_url: u.avatar_url,
    country:   u.country,
    role:      u.role,
    tier:      getEloTier(u.elo, top20Ids.has(u.id)),
    adamBadge: top20Ids.has(u.id),
  }));
  cachedLeaderboard = players;
  io.emit('leaderboard_update', { players });
}

setInterval(syncLeaderboard, 600_000); // every 10 min

// ─── PRESENCE HELPERS ────────────────────────────────────────────────────────

function emitPresence() {
  const list = Array.from(presence.values());
  io.emit('presence_update', { online: list });
}

// ─── ROOM CODE GENERATOR ──────────────────────────────────────────────────────

const ROOM_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateRoomCode() {
  let code;
  do {
    code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += ROOM_CHARS[bytes[i] % ROOM_CHARS.length];
    }
  } while (customRooms.has(code));
  return code;
}

// ─── MATCH HELPERS ───────────────────────────────────────────────────────────

function getSocketUser(socket) {
  return socket.request && socket.request.user ? socket.request.user : null;
}

function emitToMatch(matchId, event, data) {
  const match = activeMatches.get(matchId);
  if (!match) return;
  const sockets = [match.p1.socketId, match.p2.socketId, ...(match.spectators || [])];
  for (const sid of sockets) {
    const s = io.sockets.sockets.get(sid);
    if (s) s.emit(event, data);
  }
}

// ─── START MATCH ─────────────────────────────────────────────────────────────

function startMatch(a, b, matchType, roomCode = null) {
  const matchId = uuidv4();

  // Get fresh DB user data where possible (fall back to queue entry for guests)
  let p1Data = a.userId ? stmts.getUser.get(a.userId) : null;
  let p2Data = b.userId ? stmts.getUser.get(b.userId) : null;

  const p1 = {
    socketId: a.socketId,
    userId:   a.userId   || null,
    username: (p1Data && p1Data.username) || a.username || `Guest#${a.guestNum || '?'}`,
    elo:      (p1Data && p1Data.elo)      || a.elo      || 400,
    boostMin: (p1Data && p1Data.boost_min) != null ? p1Data.boost_min : null,
    boostMax: (p1Data && p1Data.boost_max) != null ? p1Data.boost_max : null,
    psl:      null,
  };

  const p2 = {
    socketId: b.socketId,
    userId:   b.userId   || null,
    username: (p2Data && p2Data.username) || b.username || `Guest#${b.guestNum || '?'}`,
    elo:      (p2Data && p2Data.elo)      || b.elo      || 400,
    boostMin: (p2Data && p2Data.boost_min) != null ? p2Data.boost_min : null,
    boostMax: (p2Data && p2Data.boost_max) != null ? p2Data.boost_max : null,
    psl:      null,
  };

  const matchState = {
    matchId,
    p1,
    p2,
    votes:        { p1: 0, p2: 0 },
    votedSockets: new Set(),
    spectators:   [],
    matchType,
    roomCode:     roomCode || null,
    rematch:      { p1Requested: false, p2Requested: false, timer: null },
    timer:        null,
    tickInterval: null,
    startedAt:    Date.now(),
    resolved:     false,
  };

  activeMatches.set(matchId, matchState);

  // Update presence
  if (presence.has(p1.socketId)) presence.get(p1.socketId).status = 'in_match';
  if (presence.has(p2.socketId)) presence.get(p2.socketId).status = 'in_match';
  emitPresence();

  const matchFoundPayload = {
    matchId,
    matchType,
    p1: { username: p1.username, elo: p1.elo },
    p2: { username: p2.username, elo: p2.elo },
    roomCode: roomCode || null,
  };

  const s1 = io.sockets.sockets.get(p1.socketId);
  const s2 = io.sockets.sockets.get(p2.socketId);
  if (s1) s1.emit('match_found', { ...matchFoundPayload, you: 'p1' });
  if (s2) s2.emit('match_found', { ...matchFoundPayload, you: 'p2' });

  // Join both sockets to a shared room for spectators
  if (s1) s1.join(matchId);
  if (s2) s2.join(matchId);

  // After 1 second, start the 15-second timer
  setTimeout(() => {
    let timeLeft = 15;
    if (!activeMatches.has(matchId)) return;

    matchState.tickInterval = setInterval(() => {
      if (!activeMatches.has(matchId)) {
        clearInterval(matchState.tickInterval);
        return;
      }
      emitToMatch(matchId, 'timer_tick', { timeLeft });
      timeLeft--;
      if (timeLeft < 0) {
        clearInterval(matchState.tickInterval);
        matchState.tickInterval = null;
        resolveMatch(matchId);
      }
    }, 1000);
  }, 1000);
}

// ─── RESOLVE MATCH ────────────────────────────────────────────────────────────

function resolveMatch(matchId, forfeitWinnerId = null) {
  const match = activeMatches.get(matchId);
  if (!match || match.resolved) return;
  match.resolved = true;

  // Clear timers
  if (match.tickInterval) { clearInterval(match.tickInterval); match.tickInterval = null; }
  if (match.rematch.timer) { clearTimeout(match.rematch.timer); match.rematch.timer = null; }

  const { p1, p2 } = match;

  let winnerId, loserId, reason;

  if (forfeitWinnerId) {
    winnerId = forfeitWinnerId;
    loserId  = forfeitWinnerId === (p1.userId || `guest-${p1.socketId}`)
      ? (p2.userId || `guest-${p2.socketId}`)
      : (p1.userId || `guest-${p1.socketId}`);
    reason = 'forfeit';
  } else {
    const votesP1   = match.votes.p1;
    const votesP2   = match.votes.p2;
    const pslP1     = p1.psl !== null ? p1.psl : 0;
    const pslP2     = p2.psl !== null ? p2.psl : 0;

    let winnerKey;
    if (votesP1 !== votesP2) {
      winnerKey = votesP1 > votesP2 ? 'p1' : 'p2';
      reason    = 'votes';
    } else if (pslP1 !== pslP2) {
      winnerKey = pslP1 > pslP2 ? 'p1' : 'p2';
      reason    = 'psl';
    } else {
      winnerKey = Math.random() < 0.5 ? 'p1' : 'p2';
      reason    = 'random';
    }

    const winner = winnerKey === 'p1' ? p1 : p2;
    const loser  = winnerKey === 'p1' ? p2 : p1;
    winnerId = winner.userId || null;
    loserId  = loser.userId  || null;
  }

  // ELO calculations
  const isRanked = match.matchType === 'ranked';
  let p1EloBefore = p1.elo, p2EloBefore = p2.elo;
  let p1EloAfter  = p1.elo, p2EloAfter  = p2.elo;
  let eloChange   = 0;

  if (isRanked && p1.userId && p2.userId) {
    p1EloAfter = calcElo(p1EloBefore, p2EloBefore, winnerId === p1.userId);
    p2EloAfter = calcElo(p2EloBefore, p1EloBefore, winnerId === p2.userId);
    eloChange  = Math.abs(p1EloAfter - p1EloBefore);
  }

  // Save to DB (only if both are registered users)
  if (p1.userId && p2.userId) {
    try {
      saveMatchResult({
        matchId,
        p1:           { id: p1.userId },
        p2:           { id: p2.userId },
        winnerId:     winnerId,
        loserId:      loserId,
        p1Psl:        p1.psl,
        p2Psl:        p2.psl,
        p1EloBefore,
        p2EloBefore,
        p1EloAfter,
        p2EloAfter,
        eloChange,
        matchType:    match.matchType,
        roomCode:     match.roomCode,
        votesP1:      match.votes.p1,
        votesP2:      match.votes.p2,
      });
    } catch (err) {
      console.error('[Match] saveMatchResult error:', err.message);
    }
  }

  const result = {
    matchId,
    matchType: match.matchType,
    winnerId,
    loserId,
    reason,
    p1: {
      username:   p1.username,
      elo:        p1EloBefore,
      eloAfter:   p1EloAfter,
      eloChange:  p1EloAfter - p1EloBefore,
      psl:        p1.psl,
      votes:      match.votes.p1,
    },
    p2: {
      username:   p2.username,
      elo:        p2EloBefore,
      eloAfter:   p2EloAfter,
      eloChange:  p2EloAfter - p2EloBefore,
      psl:        p2.psl,
      votes:      match.votes.p2,
    },
  };

  emitToMatch(matchId, 'match_end', result);

  // Update presence
  if (presence.has(p1.socketId)) presence.get(p1.socketId).status = 'lobby';
  if (presence.has(p2.socketId)) presence.get(p2.socketId).status = 'lobby';
  emitPresence();

  // Remove from activeMatches after 60s (keep for rematch window)
  setTimeout(() => {
    activeMatches.delete(matchId);
  }, 60_000);

  // Trigger leaderboard sync if ranked
  if (isRanked) {
    setTimeout(syncLeaderboard, 2000);
  }
}

// ─── QUEUE SCANNER ────────────────────────────────────────────────────────────

function scanQueues() {
  for (const type of ['casual', 'ranked']) {
    const queue = queues[type];
    const now   = Date.now();

    // Update ELO range based on wait time
    for (const entry of queue) {
      const waited    = (now - entry.joinedAt) / 1000;
      entry.eloRange  = 100 + Math.floor(waited / 30) * 25;
    }

    // Try to pair players
    outer:
    for (let i = 0; i < queue.length; i++) {
      for (let j = i + 1; j < queue.length; j++) {
        const a     = queue[i];
        const b     = queue[j];
        const range = Math.max(a.eloRange, b.eloRange);
        if (Math.abs(a.elo - b.elo) <= range) {
          queue.splice(j, 1);
          queue.splice(i, 1);
          startMatch(a, b, type);
          i--;
          break outer;
        }
      }
    }

    // Handle 60s timeout
    const timedOut = queue.filter((e) => (now - e.joinedAt) / 1000 > 60);
    for (const e of timedOut) {
      const idx = queue.indexOf(e);
      if (idx >= 0) queue.splice(idx, 1);
      const sock = io.sockets.sockets.get(e.socketId);
      if (sock) sock.emit('queue_timeout', { message: 'No opponents found — try again later' });
      if (presence.has(e.socketId)) presence.get(e.socketId).status = 'lobby';
    }
    if (timedOut.length) emitPresence();
  }
}

setInterval(scanQueues, 2000);

// ─── SOCKET.IO ────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  const dbUser = getSocketUser(socket);
  const isBotSocket = socket.handshake.auth && socket.handshake.auth.botToken === BOT_IPC_TOKEN;

  // ── BOT IPC HANDLER ───────────────────────────────────────────────────────

  if (isBotSocket) {
    console.log('[IPC] Bot connected:', socket.id);

    socket.on('bot_announce', (data) => {
      io.emit('announcement', data);
    });

    socket.on('bot_maintenance', (data) => {
      io.emit('maintenance_mode', data);
    });

    socket.on('bot_force_match', ({ username1, username2, matchType }) => {
      const u1 = stmts.getUserByUsername.get(username1);
      const u2 = stmts.getUserByUsername.get(username2);
      if (!u1 || !u2) {
        socket.emit('bot_force_match_error', { error: 'One or both users not found in DB' });
        return;
      }
      // Find their socket IDs in presence
      let s1Entry = null, s2Entry = null;
      for (const [sid, pres] of presence) {
        if (pres.userId === u1.id) s1Entry = { socketId: sid, ...pres };
        if (pres.userId === u2.id) s2Entry = { socketId: sid, ...pres };
      }
      if (!s1Entry || !s2Entry) {
        socket.emit('bot_force_match_error', { error: 'One or both users not online' });
        return;
      }
      // Remove from queues if present
      for (const type of ['casual', 'ranked']) {
        queues[type] = queues[type].filter(
          (e) => e.socketId !== s1Entry.socketId && e.socketId !== s2Entry.socketId
        );
      }
      startMatch(
        { socketId: s1Entry.socketId, userId: u1.id, username: u1.username, elo: u1.elo },
        { socketId: s2Entry.socketId, userId: u2.id, username: u2.username, elo: u2.elo },
        matchType || 'casual'
      );
      socket.emit('bot_force_match_ok', { matchType: matchType || 'casual', username1, username2 });
    });

    socket.on('bot_clear_queue', ({ type }) => {
      const toClear = type === 'all' ? ['casual', 'ranked'] : [type];
      for (const t of toClear) {
        if (!queues[t]) continue;
        for (const e of queues[t]) {
          const s = io.sockets.sockets.get(e.socketId);
          if (s) s.emit('queue_cleared', { message: 'Queue was cleared by admin.' });
          if (presence.has(e.socketId)) presence.get(e.socketId).status = 'lobby';
        }
        queues[t] = [];
      }
      emitPresence();
      socket.emit('bot_clear_queue_ok', { type });
    });

    socket.on('bot_refresh_leaderboard', () => {
      syncLeaderboard();
      socket.emit('bot_refresh_leaderboard_ok', {});
    });

    socket.on('disconnect', () => {
      console.log('[IPC] Bot disconnected:', socket.id);
    });

    return; // Don't process as normal user socket
  }

  // ── NORMAL USER SOCKET ────────────────────────────────────────────────────

  // Build presence entry
  const presenceEntry = {
    userId:   dbUser ? dbUser.id       : null,
    username: dbUser ? dbUser.username : `Guest#${socket.id.slice(0, 6)}`,
    elo:      dbUser ? dbUser.elo      : 400,
    status:   'lobby',
    joinedAt: Date.now(),
    isGuest:  !dbUser,
  };
  presence.set(socket.id, presenceEntry);
  emitPresence();

  // Send current leaderboard to this socket
  socket.emit('leaderboard_update', { players: cachedLeaderboard });

  // ── QUEUE ─────────────────────────────────────────────────────────────────

  socket.on('join_queue', ({ matchType, elo, psl }) => {
    if (matchType !== 'casual' && matchType !== 'ranked') {
      socket.emit('error', { message: 'Invalid matchType. Use "casual" or "ranked".' });
      return;
    }
    if (matchType === 'ranked' && !dbUser) {
      socket.emit('error', { message: 'You must be logged in to play ranked.' });
      return;
    }

    // Check not already in queue
    for (const type of ['casual', 'ranked']) {
      if (queues[type].some((e) => e.socketId === socket.id)) {
        socket.emit('error', { message: 'You are already in a queue.' });
        return;
      }
    }

    // Check not already in active match
    for (const [, match] of activeMatches) {
      if (match.p1.socketId === socket.id || match.p2.socketId === socket.id) {
        socket.emit('error', { message: 'You are already in a match.' });
        return;
      }
    }

    const freshElo = dbUser ? (stmts.getUser.get(dbUser.id) || {}).elo || elo || 400 : (elo || 400);

    queues[matchType].push({
      socketId: socket.id,
      userId:   dbUser ? dbUser.id       : null,
      username: dbUser ? dbUser.username : presenceEntry.username,
      elo:      freshElo,
      psl:      psl || null,
      guestNum: null,
      joinedAt: Date.now(),
      eloRange: 100,
    });

    if (presence.has(socket.id)) presence.get(socket.id).status = 'queue';
    emitPresence();
    socket.emit('queue_joined', { matchType, elo: freshElo });
  });

  socket.on('leave_queue', () => {
    for (const type of ['casual', 'ranked']) {
      const idx = queues[type].findIndex((e) => e.socketId === socket.id);
      if (idx >= 0) queues[type].splice(idx, 1);
    }
    if (presence.has(socket.id)) presence.get(socket.id).status = 'lobby';
    emitPresence();
    socket.emit('queue_left', {});
  });

  // ── WEBRTC RELAY ──────────────────────────────────────────────────────────

  socket.on('webrtc_offer', ({ to, offer }) => {
    const target = io.sockets.sockets.get(to);
    if (target) target.emit('webrtc_offer', { from: socket.id, offer });
  });

  socket.on('webrtc_answer', ({ to, answer }) => {
    const target = io.sockets.sockets.get(to);
    if (target) target.emit('webrtc_answer', { from: socket.id, answer });
  });

  socket.on('webrtc_ice', ({ to, candidate }) => {
    const target = io.sockets.sockets.get(to);
    if (target) target.emit('webrtc_ice', { from: socket.id, candidate });
  });

  // ── PSL UPDATE ────────────────────────────────────────────────────────────

  socket.on('send_psl', ({ psl, matchId }) => {
    const match = activeMatches.get(matchId);
    if (!match) return;

    let role = null;
    if (match.p1.socketId === socket.id) role = 'p1';
    else if (match.p2.socketId === socket.id) role = 'p2';
    if (!role) return;

    const player = match[role];
    player.psl   = psl;

    // Apply boost if user has boost_min/boost_max
    let displayPsl = psl;
    if (player.boostMin !== null && player.boostMax !== null) {
      displayPsl = Math.max(player.boostMin, Math.min(player.boostMax, psl));
    }

    const updatePayload = {
      matchId,
      [role + 'Psl']:        psl,
      [role + 'DisplayPsl']: displayPsl,
    };

    // Relay to players + spectators
    emitToMatch(matchId, 'psl_update', updatePayload);
  });

  // ── VOTING ────────────────────────────────────────────────────────────────

  socket.on('cast_vote', ({ matchId, vote }) => {
    const match = activeMatches.get(matchId);
    if (!match) return;
    if (match.votedSockets.has(socket.id)) return; // already voted
    if (vote !== 'p1' && vote !== 'p2') return;

    match.votedSockets.add(socket.id);
    match.votes[vote]++;

    emitToMatch(matchId, 'vote_update', {
      matchId,
      votes: { p1: match.votes.p1, p2: match.votes.p2 },
    });
  });

  // ── SPECTATE ─────────────────────────────────────────────────────────────

  socket.on('spectate_match', ({ matchId }) => {
    const match = activeMatches.get(matchId);
    if (!match) {
      socket.emit('error', { message: 'Match not found or already ended.' });
      return;
    }
    if (!match.spectators.includes(socket.id)) {
      match.spectators.push(socket.id);
    }
    socket.join(matchId);

    // Send current state to this spectator
    socket.emit('spectate_state', {
      matchId,
      votes:  match.votes,
      p1Psl:  match.p1.psl,
      p2Psl:  match.p2.psl,
      matchType: match.matchType,
      p1: { username: match.p1.username, elo: match.p1.elo },
      p2: { username: match.p2.username, elo: match.p2.elo },
    });
  });

  // ── REMATCH ───────────────────────────────────────────────────────────────

  function handleRematchRequest(matchId, requestingSocketId) {
    const match = activeMatches.get(matchId);
    if (!match) return;

    let role = null;
    if (match.p1.socketId === requestingSocketId) role = 'p1';
    else if (match.p2.socketId === requestingSocketId) role = 'p2';
    if (!role) return;

    match.rematch[role + 'Requested'] = true;

    const opponentRole   = role === 'p1' ? 'p2' : 'p1';
    const opponentSocket = io.sockets.sockets.get(match[opponentRole].socketId);

    if (!match.rematch.p1Requested || !match.rematch.p2Requested) {
      // Only one side requested — notify opponent
      if (opponentSocket) opponentSocket.emit('rematch_request', { matchId, from: role });

      // 30s timer for expiry
      if (!match.rematch.timer) {
        match.rematch.timer = setTimeout(() => {
          const reqSocket = io.sockets.sockets.get(match[role].socketId);
          if (reqSocket) reqSocket.emit('rematch_expired', { matchId });
          match.rematch.timer = null;
        }, 30_000);
      }
    } else {
      // Both requested — confirm and start new match
      clearTimeout(match.rematch.timer);
      match.rematch.timer = null;

      const s1 = io.sockets.sockets.get(match.p1.socketId);
      const s2 = io.sockets.sockets.get(match.p2.socketId);
      if (s1) s1.emit('rematch_confirmed', { matchId });
      if (s2) s2.emit('rematch_confirmed', { matchId });

      // Start new match with swapped/same sides
      const newA = { socketId: match.p1.socketId, userId: match.p1.userId, username: match.p1.username, elo: match.p1.elo };
      const newB = { socketId: match.p2.socketId, userId: match.p2.userId, username: match.p2.username, elo: match.p2.elo };
      setTimeout(() => startMatch(newA, newB, match.matchType), 1500);
    }
  }

  socket.on('request_rematch', ({ matchId }) => {
    handleRematchRequest(matchId, socket.id);
  });

  socket.on('confirm_rematch', ({ matchId }) => {
    handleRematchRequest(matchId, socket.id);
  });

  // ── REPORT ────────────────────────────────────────────────────────────────

  socket.on('report_player', ({ matchId, targetId, reason, detail }) => {
    if (!dbUser) {
      socket.emit('report_ack', { ok: false, error: 'Must be logged in to report.' });
      return;
    }
    if (!matchId || !targetId || !reason) {
      socket.emit('report_ack', { ok: false, error: 'Missing required fields.' });
      return;
    }
    try {
      const reportId = uuidv4();
      stmts.insertReport.run(reportId, dbUser.id, targetId, matchId, reason, detail || null);
      socket.emit('report_ack', { ok: true, reportId });
    } catch (err) {
      console.error('[Report] Error:', err.message);
      socket.emit('report_ack', { ok: false, error: 'Failed to save report.' });
    }
  });

  // ── CUSTOM ROOMS ──────────────────────────────────────────────────────────

  socket.on('generate_room_code', () => {
    const code = generateRoomCode();
    customRooms.set(code, { p1SocketId: socket.id, p2SocketId: null });
    socket.emit('room_code_generated', { code });
  });

  socket.on('join_custom_room', ({ roomCode }) => {
    if (!roomCode || !customRooms.has(roomCode)) {
      socket.emit('error', { message: 'Invalid or expired room code.' });
      return;
    }
    const room = customRooms.get(roomCode);

    // Creator rejoining
    if (room.p1SocketId === socket.id) {
      socket.emit('custom_room_waiting', { roomCode });
      return;
    }

    // Second player
    if (room.p2SocketId) {
      socket.emit('error', { message: 'Room is already full.' });
      return;
    }

    room.p2SocketId = socket.id;

    const p1Socket = io.sockets.sockets.get(room.p1SocketId);
    const p2Socket = socket;

    const getQueueEntry = (sid) => {
      const pres   = presence.get(sid);
      const userDb = pres && pres.userId ? stmts.getUser.get(pres.userId) : null;
      return {
        socketId: sid,
        userId:   pres ? pres.userId   : null,
        username: pres ? pres.username : `Guest#${sid.slice(0, 6)}`,
        elo:      userDb ? userDb.elo  : (pres ? pres.elo : 400),
        guestNum: null,
      };
    };

    if (p1Socket) {
      startMatch(getQueueEntry(room.p1SocketId), getQueueEntry(room.p2SocketId), 'custom', roomCode);
      customRooms.delete(roomCode);
    } else {
      socket.emit('error', { message: 'The room creator has disconnected.' });
      customRooms.delete(roomCode);
    }
  });

  // ── DISCONNECT ────────────────────────────────────────────────────────────

  socket.on('disconnect', () => {
    presence.delete(socket.id);

    // Remove from queues
    for (const type of ['casual', 'ranked']) {
      const idx = queues[type].findIndex((e) => e.socketId === socket.id);
      if (idx >= 0) queues[type].splice(idx, 1);
    }

    // Clean up custom rooms
    for (const [code, room] of customRooms) {
      if (room.p1SocketId === socket.id || room.p2SocketId === socket.id) {
        // Notify the other player
        const otherSid = room.p1SocketId === socket.id ? room.p2SocketId : room.p1SocketId;
        if (otherSid) {
          const otherSock = io.sockets.sockets.get(otherSid);
          if (otherSock) otherSock.emit('custom_room_closed', { roomCode: code });
        }
        customRooms.delete(code);
      }
    }

    // Check active matches — forfeit if match was in progress
    for (const [matchId, match] of activeMatches) {
      if (match.resolved) continue;
      if (match.p1.socketId === socket.id || match.p2.socketId === socket.id) {
        const opponentRole  = match.p1.socketId === socket.id ? 'p2' : 'p1';
        const opponentUserId = match[opponentRole].userId;
        const opponentSocketId = match[opponentRole].socketId;

        // Clear spectators from disconnected player side
        match.spectators = match.spectators.filter((sid) => sid !== socket.id);

        // Notify opponent
        const opponentSock = io.sockets.sockets.get(opponentSocketId);
        if (opponentSock) opponentSock.emit('opponent_disconnected', { matchId });

        // Only forfeit if match started (timer is running)
        if (match.tickInterval) {
          // forfeit: opponent wins
          const winnerId = opponentUserId;
          resolveMatch(matchId, winnerId);
        } else {
          // Match hadn't fully started yet — just cancel
          match.resolved = true;
          if (match.tickInterval) clearInterval(match.tickInterval);
          activeMatches.delete(matchId);
          if (opponentSock) opponentSock.emit('match_cancelled', { matchId, reason: 'opponent_disconnected' });
        }
        break;
      }
    }

    emitPresence();
  });
});

// ─── STARTUP ─────────────────────────────────────────────────────────────────

syncLeaderboard();

httpServer.listen(PORT, () => {
  console.log(`Brutalized server running on http://localhost:${PORT}`);
});
