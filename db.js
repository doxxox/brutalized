'use strict';
require('dotenv').config();
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const db = new DatabaseSync(path.join(__dirname, 'brutalized.db'));

db.transaction = function(fn) {
  return function(...args) {
    db.exec('BEGIN TRANSACTION');
    try {
      const res = fn(...args);
      db.exec('COMMIT');
      return res;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
};

// Performance pragmas
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA cache_size = -32000'); // 32MB cache

// ─── SCHEMA ─────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    google_id TEXT UNIQUE,
    avatar_url TEXT,
    country TEXT,
    elo INTEGER DEFAULT 400,
    ranked_elo INTEGER DEFAULT 400,
    wins INTEGER DEFAULT 0,
    losses INTEGER DEFAULT 0,
    ranked_wins INTEGER DEFAULT 0,
    ranked_losses INTEGER DEFAULT 0,
    role TEXT DEFAULT NULL,
    boost_min REAL DEFAULT NULL,
    boost_max REAL DEFAULT NULL,
    discord_id TEXT DEFAULT NULL,
    banned_until INTEGER DEFAULT NULL,
    ban_reason TEXT DEFAULT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    last_seen INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS roles (
    name TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    color TEXT NOT NULL,
    badge_emoji TEXT NOT NULL,
    priority INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    player1_id TEXT,
    player2_id TEXT,
    winner_id TEXT,
    loser_id TEXT,
    p1_psl REAL,
    p2_psl REAL,
    p1_elo_before INTEGER,
    p2_elo_before INTEGER,
    p1_elo_after INTEGER,
    p2_elo_after INTEGER,
    elo_change INTEGER,
    match_type TEXT,
    room_code TEXT,
    votes_p1 INTEGER DEFAULT 0,
    votes_p2 INTEGER DEFAULT 0,
    voided INTEGER DEFAULT 0,
    played_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS online_sessions (
    socket_id TEXT PRIMARY KEY,
    user_id TEXT,
    status TEXT DEFAULT 'lobby',
    updated_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT,
    target_id TEXT,
    match_id TEXT,
    reason TEXT,
    detail TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS warnings (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    issued_by TEXT,
    reason TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS season_archive (
    id TEXT PRIMARY KEY,
    season_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    elo INTEGER NOT NULL,
    rank_position INTEGER NOT NULL,
    archived_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS season_trophies (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    season_name TEXT NOT NULL,
    trophy_type TEXT NOT NULL,
    awarded_at INTEGER DEFAULT (strftime('%s','now'))
  );
`);

// ─── SEED ROLES ─────────────────────────────────────────────────────────────

const seedRole = db.prepare('INSERT OR IGNORE INTO roles VALUES (?, ?, ?, ?, ?)');
const seedRoles = db.transaction(() => {
  seedRole.run('owner',    'Owner',    '#FF4444', '👑', 100);
  seedRole.run('dev',      'Dev',      '#00AAFF', '⚙️',  90);
  seedRole.run('staff',    'Staff',    '#AA44FF', '🛡️', 80);
  seedRole.run('mod',      'Mod',      '#FF8800', '🔨', 70);
  seedRole.run('vip',      'VIP',      '#FFD700', '⭐', 60);
  seedRole.run('partner',  'Partner',  '#00FF88', '🤝', 50);
  seedRole.run('verified', 'Verified', '#00CCFF', '✅', 40);
  seedRole.run('creator',  'Creator',  '#FF44AA', '🎬', 30);
  seedRole.run('legend',   'Legend',   '#FF6600', '🔥', 20);
  seedRole.run('og',       'OG',       '#C0C0C0', '🗿', 10);
});
seedRoles();

// ─── ELO TIERS ──────────────────────────────────────────────────────────────

const ELO_TIERS = [
  { name: 'Molecule', emoji: '🗿', min: -Infinity, max: 0 },
  { name: 'Sub3',     emoji: '🥀', min: 1,         max: 500 },
  { name: 'LTN',      emoji: '🌙', min: 501,       max: 1000 },
  { name: 'MTN',      emoji: '⭐', min: 1001,      max: 1500 },
  { name: 'HTN',      emoji: '🌟', min: 1501,      max: 2000 },
  { name: 'Chadlite', emoji: '⚜️', min: 2001,      max: 3500 },
  { name: 'Chad',     emoji: '👑', min: 3501,      max: 5000 },
  { name: 'Slayer',   emoji: '☠️', min: 5001,      max: Infinity },
];

function getEloTier(elo, isTop20 = false) {
  if (isTop20 && elo >= 5001) {
    return { name: 'Adam', emoji: '🍎', min: 5001, max: Infinity };
  }
  for (let i = ELO_TIERS.length - 1; i >= 0; i--) {
    if (elo >= ELO_TIERS[i].min) return ELO_TIERS[i];
  }
  return ELO_TIERS[0];
}

function calcElo(playerElo, opponentElo, won, K = 32) {
  const expected = 1 / (1 + Math.pow(10, (opponentElo - playerElo) / 400));
  const actual = won ? 1 : 0;
  return Math.round(playerElo + K * (actual - expected));
}

// ─── PREPARED STATEMENTS ────────────────────────────────────────────────────

const stmts = {
  // User CRUD
  getUser:            db.prepare('SELECT * FROM users WHERE id = ?'),
  getUserByUsername:  db.prepare('SELECT * FROM users WHERE username = ?'),
  getUserByGoogleId:  db.prepare('SELECT * FROM users WHERE google_id = ?'),
  getUserCount:       db.prepare('SELECT COUNT(*) as count FROM users WHERE username LIKE ?'),
  searchUsernames:    db.prepare("SELECT username FROM users WHERE username LIKE ? ESCAPE '\\' LIMIT 25"),

  createUser: db.prepare(`
    INSERT INTO users (id, username, google_id, avatar_url, elo, ranked_elo)
    VALUES (?, ?, ?, ?, 400, 400)
  `),

  upsertGoogleUser: db.prepare(`
    INSERT INTO users (id, username, google_id, avatar_url, elo, ranked_elo)
    VALUES (?, ?, ?, ?, 400, 400)
    ON CONFLICT(google_id) DO UPDATE SET
      username   = excluded.username,
      avatar_url = excluded.avatar_url,
      last_seen  = strftime('%s','now')
    RETURNING *
  `),

  updateLastSeen: db.prepare("UPDATE users SET last_seen = strftime('%s','now') WHERE id = ?"),
  updateCountry:  db.prepare('UPDATE users SET country = ? WHERE id = ?'),
  updateUsername: db.prepare('UPDATE users SET username = ? WHERE id = ?'),

  // ELO / stats
  setEloByUsername:     db.prepare('UPDATE users SET elo = ? WHERE username = ?'),
  addEloByUsername:     db.prepare('UPDATE users SET elo = elo + ? WHERE username = ?'),
  setRankedEloByUsername: db.prepare('UPDATE users SET ranked_elo = ? WHERE username = ?'),

  updateEloAfterMatch: db.prepare(`
    UPDATE users SET elo = ?, wins = wins + ?, losses = losses + ?,
    last_seen = strftime('%s','now') WHERE id = ?
  `),
  updateRankedEloAfterMatch: db.prepare(`
    UPDATE users SET ranked_elo = ?, ranked_wins = ranked_wins + ?,
    ranked_losses = ranked_losses + ?, last_seen = strftime('%s','now') WHERE id = ?
  `),
  resetStats: db.prepare(`
    UPDATE users SET elo = 400, ranked_elo = 400, wins = 0, losses = 0,
    ranked_wins = 0, ranked_losses = 0 WHERE username = ?
  `),

  // Role / boost / ban
  setRole:      db.prepare('UPDATE users SET role = ? WHERE username = ?'),
  removeRole:   db.prepare('UPDATE users SET role = NULL WHERE username = ?'),
  setBoost:     db.prepare('UPDATE users SET boost_min = ?, boost_max = ? WHERE username = ?'),
  removeBoost:  db.prepare('UPDATE users SET boost_min = NULL, boost_max = NULL WHERE username = ?'),
  banUser:      db.prepare('UPDATE users SET banned_until = ?, ban_reason = ? WHERE username = ?'),
  unbanUser:    db.prepare('UPDATE users SET banned_until = NULL, ban_reason = NULL WHERE username = ?'),

  // Matches
  insertMatch: db.prepare(`
    INSERT INTO matches
      (id, player1_id, player2_id, winner_id, loser_id, p1_psl, p2_psl,
       p1_elo_before, p2_elo_before, p1_elo_after, p2_elo_after,
       elo_change, match_type, room_code, votes_p1, votes_p2)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  getMatch:  db.prepare('SELECT * FROM matches WHERE id = ?'),
  voidMatch: db.prepare('UPDATE matches SET voided = 1 WHERE id = ?'),
  getMatchHistory: db.prepare(`
    SELECT m.*,
      u1.username AS p1_username, u2.username AS p2_username,
      w.username  AS winner_username
    FROM matches m
    LEFT JOIN users u1 ON m.player1_id = u1.id
    LEFT JOIN users u2 ON m.player2_id = u2.id
    LEFT JOIN users w  ON m.winner_id  = w.id
    WHERE (m.player1_id = (SELECT id FROM users WHERE username = ?)
        OR m.player2_id = (SELECT id FROM users WHERE username = ?))
      AND m.voided = 0
    ORDER BY m.played_at DESC
    LIMIT ?
  `),

  // Leaderboard
  getLeaderboard: db.prepare('SELECT * FROM users WHERE banned_until IS NULL ORDER BY elo DESC LIMIT ?'),
  getTop20Ids:    db.prepare('SELECT id FROM users WHERE banned_until IS NULL ORDER BY elo DESC LIMIT 20'),

  // Reports & warnings
  insertReport:  db.prepare('INSERT INTO reports (id, reporter_id, target_id, match_id, reason, detail) VALUES (?, ?, ?, ?, ?, ?)'),
  insertWarning: db.prepare('INSERT INTO warnings (id, user_id, issued_by, reason) VALUES (?, ?, ?, ?)'),
  getWarnings:   db.prepare('SELECT * FROM warnings WHERE user_id = (SELECT id FROM users WHERE username = ?) ORDER BY created_at DESC'),
  getWarningCount: db.prepare('SELECT COUNT(*) as count FROM warnings WHERE user_id = ?'),

  // Season
  archiveSeason:   db.prepare(`
    INSERT INTO season_archive (id, season_name, user_id, username, elo, rank_position)
    SELECT hex(randomblob(8)), ?, id, username, ranked_elo,
      ROW_NUMBER() OVER (ORDER BY ranked_elo DESC)
    FROM users WHERE banned_until IS NULL
  `),
  resetRankedElo:  db.prepare('UPDATE users SET ranked_elo = 400, ranked_wins = 0, ranked_losses = 0'),
  awardTrophy:     db.prepare('INSERT OR IGNORE INTO season_trophies (id, user_id, season_name, trophy_type) VALUES (hex(randomblob(8)), ?, ?, ?)'),
  getUserTrophies: db.prepare('SELECT * FROM season_trophies WHERE user_id = ?'),

  // Platform stats
  getStats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM users) AS total_users,
      (SELECT COUNT(*) FROM matches WHERE voided = 0) AS total_matches,
      (SELECT COUNT(*) FROM matches
        WHERE played_at > strftime('%s','now') - 86400 AND voided = 0) AS matches_today,
      (SELECT username FROM users
        ORDER BY (wins + ranked_wins) DESC LIMIT 1) AS most_active_user,
      (SELECT username FROM users ORDER BY elo DESC LIMIT 1) AS highest_elo_user,
      (SELECT elo FROM users ORDER BY elo DESC LIMIT 1) AS highest_elo
  `),
};

// ─── COMPOUND TRANSACTIONS ───────────────────────────────────────────────────

function saveMatchResult({ matchId, p1, p2, winnerId, loserId, p1Psl, p2Psl,
  p1EloBefore, p2EloBefore, p1EloAfter, p2EloAfter, eloChange,
  matchType, roomCode, votesP1, votesP2 }) {
  const tx = db.transaction(() => {
    stmts.insertMatch.run(
      matchId, p1.id, p2.id, winnerId, loserId,
      p1Psl, p2Psl,
      p1EloBefore, p2EloBefore, p1EloAfter, p2EloAfter,
      eloChange, matchType, roomCode || null, votesP1, votesP2
    );
    if (matchType === 'ranked') {
      stmts.updateRankedEloAfterMatch.run(p1EloAfter, winnerId === p1.id ? 1 : 0, winnerId === p1.id ? 0 : 1, p1.id);
      stmts.updateRankedEloAfterMatch.run(p2EloAfter, winnerId === p2.id ? 1 : 0, winnerId === p2.id ? 0 : 1, p2.id);
      stmts.updateEloAfterMatch.run(p1EloAfter, winnerId === p1.id ? 1 : 0, winnerId === p1.id ? 0 : 1, p1.id);
      stmts.updateEloAfterMatch.run(p2EloAfter, winnerId === p2.id ? 1 : 0, winnerId === p2.id ? 0 : 1, p2.id);
    } else {
      // casual: track W/L but no ELO change
      stmts.updateEloAfterMatch.run(p1EloBefore, winnerId === p1.id ? 1 : 0, winnerId === p1.id ? 0 : 1, p1.id);
      stmts.updateEloAfterMatch.run(p2EloBefore, winnerId === p2.id ? 1 : 0, winnerId === p2.id ? 0 : 1, p2.id);
    }
  });
  tx();
}

function voidMatchAndReverseElo(matchId) {
  const match = stmts.getMatch.get(matchId);
  if (!match || match.voided) return null;
  const tx = db.transaction(() => {
    stmts.voidMatch.run(matchId);
    if (match.match_type === 'ranked') {
      // Reverse ELO
      if (match.p1_elo_before !== null) stmts.setEloByUsername.run(match.p1_elo_before, match.player1_id);
      if (match.p2_elo_before !== null) stmts.setEloByUsername.run(match.p2_elo_before, match.player2_id);
    }
    // Reverse W/L
    if (match.winner_id === match.player1_id) {
      db.prepare('UPDATE users SET wins = MAX(0, wins - 1) WHERE id = ?').run(match.player1_id);
      db.prepare('UPDATE users SET losses = MAX(0, losses - 1) WHERE id = ?').run(match.player2_id);
    } else if (match.winner_id === match.player2_id) {
      db.prepare('UPDATE users SET wins = MAX(0, wins - 1) WHERE id = ?').run(match.player2_id);
      db.prepare('UPDATE users SET losses = MAX(0, losses - 1) WHERE id = ?').run(match.player1_id);
    }
  });
  tx();
  return match;
}

function archiveAndResetSeason(seasonName) {
  const tx = db.transaction(() => {
    stmts.archiveSeason.run(seasonName);
    // Award trophies to top 3
    const top3 = db.prepare('SELECT id, username FROM users ORDER BY ranked_elo DESC LIMIT 3').all();
    const types = ['season_champion', 'season_runner_up', 'season_third'];
    top3.forEach((u, i) => stmts.awardTrophy.run(u.id, seasonName, types[i]));
    // Also award participation trophy to everyone with matches
    db.prepare(`
      SELECT DISTINCT COALESCE(player1_id, player2_id) as uid FROM matches
      WHERE match_type = 'ranked' AND voided = 0
      AND played_at > (SELECT COALESCE(MAX(archived_at), 0) FROM season_archive WHERE season_name != ?)
    `).all(seasonName).forEach(row => {
      if (row.uid) stmts.awardTrophy.run(row.uid, seasonName, 'season_participant');
    });
    stmts.resetRankedElo.run();
  });
  tx();
}

module.exports = {
  db,
  stmts,
  uuidv4,
  getEloTier,
  calcElo,
  ELO_TIERS,
  saveMatchResult,
  voidMatchAndReverseElo,
  archiveAndResetSeason,
};
