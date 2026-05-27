'use strict';

require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  REST,
  Routes,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');

const { db, stmts, uuidv4, getEloTier, calcElo, archiveAndResetSeason, voidMatchAndReverseElo } = require('./db');
const { io: socketIo } = require('socket.io-client');
const fs   = require('fs');
const path = require('path');

// ─── BOT IPC TOKEN ────────────────────────────────────────────────────────────

const BOT_TOKEN_FILE = path.join(__dirname, '.bot_token');
let BOT_IPC_TOKEN = '';
try {
  BOT_IPC_TOKEN = fs.readFileSync(BOT_TOKEN_FILE, 'utf8').trim();
} catch (e) {
  console.warn('[IPC] .bot_token file not found — IPC disabled until file exists');
}

// ─── SOCKET.IO CLIENT (IPC) ──────────────────────────────────────────────────

const IPC_URL = `http://localhost:${process.env.PORT || 3000}`;

let socket = null;
let socketConnected = false;
let onlineCount = 0;

function connectIpc() {
  if (socket) {
    try { socket.disconnect(); } catch (_) {}
  }

  socket = socketIo(IPC_URL, {
    auth: { botToken: BOT_IPC_TOKEN },
    reconnection: false,
    timeout: 5000,
  });

  socket.on('connect', () => {
    socketConnected = true;
    console.log('[IPC] Connected to server at', IPC_URL);
  });

  socket.on('disconnect', (reason) => {
    socketConnected = false;
    console.warn('[IPC] Disconnected:', reason, '— retrying in 5s');
    setTimeout(connectIpc, 5000);
  });

  socket.on('connect_error', (err) => {
    socketConnected = false;
    console.warn('[IPC] Connection error:', err.message, '— retrying in 5s');
    setTimeout(connectIpc, 5000);
  });

  // Track online count from server presence broadcasts
  socket.on('presence_count', ({ online }) => {
    onlineCount = typeof online === 'number' ? online : onlineCount;
  });
}

connectIpc();

function ipcEmit(event, data) {
  if (!socketConnected || !socket) {
    console.warn(`[IPC] Not connected — dropped event: ${event}`);
    return false;
  }
  socket.emit(event, data);
  return true;
}

// ─── DISCORD CLIENT ───────────────────────────────────────────────────────────

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
  ],
});

// ─── EMBED HELPERS ────────────────────────────────────────────────────────────

const COLORS = {
  PURPLE : 0x7c3aed,
  RED    : 0xff3b3b,
  GOLD   : 0xc9a84c,
  GREEN  : 0x00e87a,
};

function makeEmbed(color = COLORS.PURPLE) {
  return new EmbedBuilder()
    .setColor(color)
    .setFooter({ text: `Brutalized Admin Bot • ${new Date().toUTCString()}` });
}

function errEmbed(description) {
  return makeEmbed(COLORS.RED).setDescription(`❌ ${description}`);
}

// ─── ELO TIER MIDPOINTS ───────────────────────────────────────────────────────

const TIER_MIDPOINTS = {
  Molecule : -50,
  Sub3     : 250,
  LTN      : 750,
  MTN      : 1250,
  HTN      : 1750,
  Chadlite : 2750,
  Chad     : 4250,
  Slayer   : 6000,
};

// ─── ADMIN GUARD ─────────────────────────────────────────────────────────────

async function isAdmin(interaction) {
  const member      = interaction.member;
  const adminRoleId = process.env.DISCORD_ADMIN_ROLE_ID;
  if (!adminRoleId) return true; // dev mode: no role configured → allow all
  return member.roles.cache.has(adminRoleId);
}

// ─── SLASH COMMAND DEFINITIONS ───────────────────────────────────────────────

const commands = [
  // 1. /add-rank
  new SlashCommandBuilder()
    .setName('add-rank')
    .setDescription('[ADMIN] Set a user\'s ELO to a rank tier midpoint')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addStringOption(o =>
      o.setName('rank').setDescription('Rank tier to assign').setRequired(true)
        .addChoices(
          { name: 'Molecule 🗿',   value: 'Molecule' },
          { name: 'Sub3 🥀',       value: 'Sub3'     },
          { name: 'LTN 🌙',        value: 'LTN'      },
          { name: 'MTN ⭐',        value: 'MTN'      },
          { name: 'HTN 🌟',        value: 'HTN'      },
          { name: 'Chadlite ⚜️',  value: 'Chadlite' },
          { name: 'Chad 👑',       value: 'Chad'     },
          { name: 'Slayer ☠️',     value: 'Slayer'   },
        )),

  // 2. /add-elo
  new SlashCommandBuilder()
    .setName('add-elo')
    .setDescription('[ADMIN] Add (or subtract) ELO from a user')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addIntegerOption(o =>
      o.setName('amount').setDescription('ELO amount (can be negative)').setRequired(true)),

  // 3. /set-elo
  new SlashCommandBuilder()
    .setName('set-elo')
    .setDescription('[ADMIN] Set a user\'s ELO to an exact value')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addIntegerOption(o =>
      o.setName('elo').setDescription('Exact ELO value to set').setRequired(true)),

  // 4. /boost
  new SlashCommandBuilder()
    .setName('boost')
    .setDescription('[ADMIN] Lock a user\'s displayed PSL to a min–max boost range')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addNumberOption(o =>
      o.setName('min').setDescription('Minimum boost value (1–10)').setRequired(true).setMinValue(1).setMaxValue(10))
    .addNumberOption(o =>
      o.setName('max').setDescription('Maximum boost value (1–10)').setRequired(true).setMinValue(1).setMaxValue(10)),

  // 5. /remove-boost
  new SlashCommandBuilder()
    .setName('remove-boost')
    .setDescription('[ADMIN] Remove a user\'s boost range lock')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true)),

  // 6. /add-role
  new SlashCommandBuilder()
    .setName('add-role')
    .setDescription('[ADMIN] Assign a special role to a user')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addStringOption(o =>
      o.setName('role').setDescription('Role to assign').setRequired(true)
        .addChoices(
          { name: '👑 Owner',    value: 'owner'    },
          { name: '⚙️ Dev',      value: 'dev'      },
          { name: '🛡️ Staff',    value: 'staff'    },
          { name: '🔨 Mod',      value: 'mod'      },
          { name: '⭐ VIP',      value: 'vip'      },
          { name: '🤝 Partner',  value: 'partner'  },
          { name: '✅ Verified', value: 'verified' },
          { name: '🎬 Creator',  value: 'creator'  },
          { name: '🔥 Legend',   value: 'legend'   },
          { name: '🗿 OG',       value: 'og'       },
        )),

  // 7. /remove-role
  new SlashCommandBuilder()
    .setName('remove-role')
    .setDescription('[ADMIN] Remove a user\'s special role')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true)),

  // 8. /ban
  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('[ADMIN] Ban a user from the platform')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addStringOption(o =>
      o.setName('reason').setDescription('Reason for the ban').setRequired(false))
    .addIntegerOption(o =>
      o.setName('duration_hours').setDescription('Ban duration in hours (omit for permanent)').setRequired(false).setMinValue(1)),

  // 9. /unban
  new SlashCommandBuilder()
    .setName('unban')
    .setDescription('[ADMIN] Unban a user from the platform')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true)),

  // 10. /warn
  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('[ADMIN] Issue a warning to a user')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addStringOption(o =>
      o.setName('reason').setDescription('Warning reason').setRequired(true)),

  // 11. /reset-stats
  new SlashCommandBuilder()
    .setName('reset-stats')
    .setDescription('[ADMIN] Wipe all stats for a user (ELO, W/L reset)')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addBooleanOption(o =>
      o.setName('confirm').setDescription('Set to true to confirm the destructive action').setRequired(true)),

  // 12. /match-history
  new SlashCommandBuilder()
    .setName('match-history')
    .setDescription('[ADMIN] View recent match history for a user')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true))
    .addIntegerOption(o =>
      o.setName('limit').setDescription('Number of matches to show (default 10, max 50)').setRequired(false).setMinValue(1).setMaxValue(50)),

  // 13. /void-match
  new SlashCommandBuilder()
    .setName('void-match')
    .setDescription('[ADMIN] Void a match by ID and reverse ELO changes')
    .addStringOption(o =>
      o.setName('match_id').setDescription('Match UUID to void').setRequired(true)),

  // 14. /force-match
  new SlashCommandBuilder()
    .setName('force-match')
    .setDescription('[ADMIN] Force-create a match between two online users')
    .addStringOption(o =>
      o.setName('username1').setDescription('First player username').setRequired(true).setAutocomplete(true))
    .addStringOption(o =>
      o.setName('username2').setDescription('Second player username').setRequired(true).setAutocomplete(true))
    .addStringOption(o =>
      o.setName('type').setDescription('Match type').setRequired(true)
        .addChoices(
          { name: 'Casual',  value: 'casual'  },
          { name: 'Ranked',  value: 'ranked'  },
        )),

  // 15. /announce
  new SlashCommandBuilder()
    .setName('announce')
    .setDescription('[ADMIN] Send an announcement to all online users')
    .addStringOption(o =>
      o.setName('message').setDescription('Announcement message').setRequired(true))
    .addStringOption(o =>
      o.setName('color').setDescription('Announcement color style').setRequired(false)
        .addChoices(
          { name: 'Info (blue)',      value: 'info'    },
          { name: 'Warning (yellow)', value: 'warning' },
          { name: 'Danger (red)',     value: 'danger'  },
          { name: 'Success (green)',  value: 'success' },
        )),

  // 16. /stats
  new SlashCommandBuilder()
    .setName('stats')
    .setDescription('[ADMIN] Show platform-wide statistics'),

  // 17. /lookup
  new SlashCommandBuilder()
    .setName('lookup')
    .setDescription('[ADMIN] Look up detailed info on a user')
    .addStringOption(o =>
      o.setName('username').setDescription('Target username').setRequired(true).setAutocomplete(true)),

  // 18. /leaderboard-refresh
  new SlashCommandBuilder()
    .setName('leaderboard-refresh')
    .setDescription('[ADMIN] Trigger a leaderboard refresh for all connected clients'),

  // 19. /set-season
  new SlashCommandBuilder()
    .setName('set-season')
    .setDescription('[ADMIN] Archive current season and start a new one')
    .addStringOption(o =>
      o.setName('season_name').setDescription('Name for the season being archived (e.g. "Season 1")').setRequired(true))
    .addBooleanOption(o =>
      o.setName('confirm').setDescription('Set to true to confirm — this is irreversible').setRequired(true)),

  // 20. /maintenance
  new SlashCommandBuilder()
    .setName('maintenance')
    .setDescription('[ADMIN] Toggle maintenance mode on the platform')
    .addBooleanOption(o =>
      o.setName('enabled').setDescription('Enable or disable maintenance mode').setRequired(true))
    .addStringOption(o =>
      o.setName('message').setDescription('Custom maintenance message shown to users').setRequired(false)),

  // 21. /clear-queue
  new SlashCommandBuilder()
    .setName('clear-queue')
    .setDescription('[ADMIN] Clear one or all matchmaking queues')
    .addStringOption(o =>
      o.setName('type').setDescription('Which queue(s) to clear').setRequired(true)
        .addChoices(
          { name: 'Casual', value: 'casual' },
          { name: 'Ranked', value: 'ranked' },
          { name: 'All',    value: 'all'    },
        )),

  // 22. /top
  new SlashCommandBuilder()
    .setName('top')
    .setDescription('[ADMIN] Show the top players by ELO')
    .addIntegerOption(o =>
      o.setName('count').setDescription('Number of players to show (default 10, max 50)').setRequired(false).setMinValue(1).setMaxValue(50)),

].map(cmd => cmd.toJSON());

// ─── REGISTER COMMANDS ON READY ──────────────────────────────────────────────

client.once('ready', async () => {
  console.log(`[Bot] Logged in as ${client.user.tag}`);

  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN);

  try {
    await rest.put(
      Routes.applicationGuildCommands(client.user.id, process.env.DISCORD_GUILD_ID),
      { body: commands },
    );
    console.log('[Bot] Slash commands registered successfully');
  } catch (err) {
    console.error('[Bot] Failed to register slash commands:', err);
  }

  console.log('[Bot] BrutalizedBot online ✅');
});

// ─── SAFE REPLY HELPER ───────────────────────────────────────────────────────

async function safeReply(interaction, payload) {
  try {
    if (interaction.replied || interaction.deferred) {
      await interaction.editReply(payload);
    } else {
      await interaction.reply(payload);
    }
  } catch (err) {
    console.error('[Bot] safeReply error:', err.message);
  }
}

async function replyError(interaction, message) {
  await safeReply(interaction, { embeds: [errEmbed(message)], ephemeral: true });
}

// ─── INTERACTION HANDLER ─────────────────────────────────────────────────────

client.on('interactionCreate', async interaction => {
  // ── Autocomplete ──────────────────────────────────────────────────────────
  if (interaction.isAutocomplete()) {
    try {
      const focused  = interaction.options.getFocused();
      const escaped  = focused.replace(/[%_\\]/g, '\\$&');
      const results  = stmts.searchUsernames.all(`${escaped}%`);
      await interaction.respond(
        results.map(r => ({ name: r.username, value: r.username })).slice(0, 25),
      );
    } catch (err) {
      console.error('[Autocomplete] Error:', err.message);
      try { await interaction.respond([]); } catch (_) {}
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  // ── Admin guard ───────────────────────────────────────────────────────────
  if (!(await isAdmin(interaction))) {
    return replyError(interaction, 'You don\'t have permission to use admin commands.');
  }

  const { commandName } = interaction;

  try {
    // ── /add-rank ────────────────────────────────────────────────────────────
    if (commandName === 'add-rank') {
      const username = interaction.options.getString('username', true);
      const rank     = interaction.options.getString('rank', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      const midpoint = TIER_MIDPOINTS[rank];
      stmts.setEloByUsername.run(midpoint, username);

      const tier = getEloTier(midpoint);
      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('🏅 RANK UPDATED')
        .setDescription(
          `**${username}** has been set to **${tier.emoji} ${rank}**\n` +
          `ELO: \`${midpoint}\``,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /add-elo ─────────────────────────────────────────────────────────────
    if (commandName === 'add-elo') {
      const username = interaction.options.getString('username', true);
      const amount   = interaction.options.getInteger('amount', true);

      const userBefore = stmts.getUserByUsername.get(username);
      if (!userBefore) return replyError(interaction, `User **${username}** not found.`);

      const oldElo = userBefore.elo;
      stmts.addEloByUsername.run(amount, username);

      const userAfter = stmts.getUserByUsername.get(username);
      const newElo    = userAfter.elo;
      const tier      = getEloTier(newElo);
      const sign      = amount >= 0 ? `+${amount}` : `${amount}`;

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle('📊 ELO ADJUSTED')
        .setDescription(
          `**${username}**: \`${oldElo}\` → \`${newElo}\` (${sign})\n` +
          `Tier: ${tier.emoji} **${tier.name}**`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /set-elo ─────────────────────────────────────────────────────────────
    if (commandName === 'set-elo') {
      const username = interaction.options.getString('username', true);
      const elo      = interaction.options.getInteger('elo', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.setEloByUsername.run(elo, username);
      const tier = getEloTier(elo);

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('🎯 ELO SET')
        .setDescription(
          `**${username}** → \`${elo}\` ELO\n` +
          `Tier: ${tier.emoji} **${tier.name}**`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /boost ───────────────────────────────────────────────────────────────
    if (commandName === 'boost') {
      const username = interaction.options.getString('username', true);
      const min      = interaction.options.getNumber('min', true);
      const max      = interaction.options.getNumber('max', true);

      if (min >= max) {
        return replyError(interaction, 'Boost **min** must be strictly less than **max**.');
      }

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.setBoost.run(min, max, username);

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('🚀 BOOST SET')
        .setDescription(
          `Boost set for **${username}**\n` +
          `PSL display locked to \`${min}–${max}\``,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /remove-boost ────────────────────────────────────────────────────────
    if (commandName === 'remove-boost') {
      const username = interaction.options.getString('username', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.removeBoost.run(username);

      const embed = makeEmbed(COLORS.GREEN)
        .setTitle('✅ BOOST REMOVED')
        .setDescription(`Boost range lock removed for **${username}**`);
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /add-role ────────────────────────────────────────────────────────────
    if (commandName === 'add-role') {
      const username = interaction.options.getString('username', true);
      const role     = interaction.options.getString('role', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.setRole.run(role, username);

      const roleRow = db.prepare('SELECT * FROM roles WHERE name = ?').get(role);
      const display = roleRow ? `${roleRow.badge_emoji} ${roleRow.display_name}` : role;

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('🏷️ ROLE ASSIGNED')
        .setDescription(`${display} → **${username}**`);
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /remove-role ─────────────────────────────────────────────────────────
    if (commandName === 'remove-role') {
      const username = interaction.options.getString('username', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.removeRole.run(username);

      const embed = makeEmbed(COLORS.GREEN)
        .setTitle('🏷️ ROLE REMOVED')
        .setDescription(`Role removed from **${username}**`);
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /ban ─────────────────────────────────────────────────────────────────
    if (commandName === 'ban') {
      const username       = interaction.options.getString('username', true);
      const reason         = interaction.options.getString('reason') || 'No reason provided';
      const durationHours  = interaction.options.getInteger('duration_hours');

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      let bannedUntil;
      let durationDisplay;
      if (durationHours) {
        bannedUntil     = Math.floor(Date.now() / 1000) + durationHours * 3600;
        durationDisplay = `${durationHours} hour${durationHours !== 1 ? 's' : ''}`;
      } else {
        bannedUntil     = -1; // permanent sentinel
        durationDisplay = '**Permanent**';
      }

      stmts.banUser.run(bannedUntil, reason, username);

      const embed = makeEmbed(COLORS.RED)
        .setTitle('⚠️ BANNED')
        .setDescription(
          `**${username}** has been banned\n\n` +
          `**Reason:** ${reason}\n` +
          `**Duration:** ${durationDisplay}`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /unban ───────────────────────────────────────────────────────────────
    if (commandName === 'unban') {
      const username = interaction.options.getString('username', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.unbanUser.run(username);

      const embed = makeEmbed(COLORS.GREEN)
        .setTitle('✅ UNBANNED')
        .setDescription(`**${username}** has been unbanned and can access the platform again.`);
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /warn ────────────────────────────────────────────────────────────────
    if (commandName === 'warn') {
      const username = interaction.options.getString('username', true);
      const reason   = interaction.options.getString('reason', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.insertWarning.run(uuidv4(), user.id, 'Discord Admin', reason);

      const warnCount = stmts.getWarningCount.get(user.id);
      const total     = warnCount ? warnCount.count : '?';

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle('⚠️ WARNING ISSUED')
        .setDescription(
          `Warning issued to **${username}**\n\n` +
          `**Reason:** ${reason}\n` +
          `**Total warnings:** ${total}`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /reset-stats ─────────────────────────────────────────────────────────
    if (commandName === 'reset-stats') {
      const username = interaction.options.getString('username', true);
      const confirm  = interaction.options.getBoolean('confirm', true);

      if (!confirm) {
        return replyError(interaction, 'You must set **confirm: true** to execute this destructive action.');
      }

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      stmts.resetStats.run(username);

      const embed = makeEmbed(COLORS.RED)
        .setTitle('⚠️ STATS RESET')
        .setDescription(
          `**${username}**'s stats have been wiped.\n` +
          `ELO reset to **400** — Wins/Losses/Ranked W-L cleared.`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /match-history ───────────────────────────────────────────────────────
    if (commandName === 'match-history') {
      const username = interaction.options.getString('username', true);
      const limit    = Math.min(interaction.options.getInteger('limit') || 10, 50);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      const matches = stmts.getMatchHistory.all(username, username, limit);

      if (!matches || matches.length === 0) {
        const embed = makeEmbed(COLORS.PURPLE)
          .setTitle(`📋 Match History — ${username}`)
          .setDescription('No matches found.');
        return safeReply(interaction, { embeds: [embed] });
      }

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle(`📋 Match History — ${username} (last ${matches.length})`);

      // Show up to 25 fields (Discord limit)
      const displayed = matches.slice(0, 25);
      for (const m of displayed) {
        const isWinner   = m.winner_id === user.id;
        const outcome    = isWinner ? '✅ WIN' : '❌ LOSS';
        const opponent   = m.p1_username === username ? m.p2_username : m.p1_username;
        const matchType  = m.match_type === 'ranked' ? '🏆 Ranked' : '🎮 Casual';
        const date       = new Date(m.played_at * 1000).toUTCString();

        let eloInfo = '';
        if (m.match_type === 'ranked') {
          const eloBefore = m.player1_id === user.id ? m.p1_elo_before : m.p2_elo_before;
          const eloAfter  = m.player1_id === user.id ? m.p1_elo_after  : m.p2_elo_after;
          const diff      = (eloAfter ?? 0) - (eloBefore ?? 0);
          const sign      = diff >= 0 ? '+' : '';
          eloInfo = ` | ELO: \`${sign}${diff}\` (${eloBefore} → ${eloAfter})`;
        }

        embed.addFields({
          name  : `${outcome} vs **${opponent || 'Unknown'}** — ${matchType}`,
          value : `\`${m.id}\`${eloInfo}\n🕒 ${date}`,
          inline: false,
        });
      }

      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /void-match ──────────────────────────────────────────────────────────
    if (commandName === 'void-match') {
      const matchId = interaction.options.getString('match_id', true);

      const result = voidMatchAndReverseElo(matchId);
      if (!result) {
        return replyError(interaction, 'Match not found or already voided.');
      }

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle('🚫 MATCH VOIDED')
        .setDescription(
          `Match \`${matchId}\` has been voided.\n` +
          `ELO has been reversed for both players.`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /force-match ─────────────────────────────────────────────────────────
    if (commandName === 'force-match') {
      const username1 = interaction.options.getString('username1', true);
      const username2 = interaction.options.getString('username2', true);
      const type      = interaction.options.getString('type', true);

      ipcEmit('bot_force_match', { username1, username2, matchType: type });

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('⚡ FORCE MATCH SIGNAL SENT')
        .setDescription(
          `**${username1}** vs **${username2}** — ${type.charAt(0).toUpperCase() + type.slice(1)}\n\n` +
          `Both users must be online for the match to take effect.`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /announce ────────────────────────────────────────────────────────────
    if (commandName === 'announce') {
      const message   = interaction.options.getString('message', true);
      const colorKey  = interaction.options.getString('color') || 'info';

      const colorMap = {
        info    : '#2563eb',
        warning : '#c9a84c',
        danger  : '#ff3b3b',
        success : '#00e87a',
      };

      const hexColor = colorMap[colorKey] || colorMap.info;
      ipcEmit('bot_announce', { message, color: hexColor });

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('📢 ANNOUNCEMENT SENT')
        .setDescription(
          `Your announcement has been broadcast to all online users.\n\n` +
          `**Message:** ${message}\n` +
          `**Color:** ${colorKey}`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /stats ───────────────────────────────────────────────────────────────
    if (commandName === 'stats') {
      const stats = stmts.getStats.get();

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle('📊 PLATFORM STATISTICS')
        .addFields(
          { name: '👥 Total Users',    value: `\`${stats.total_users ?? 0}\``,    inline: true },
          { name: '🟢 Users Online',   value: `\`${onlineCount}\``,               inline: true },
          { name: '⚔️ Total Matches',  value: `\`${stats.total_matches ?? 0}\``,  inline: true },
          { name: '📅 Matches Today',  value: `\`${stats.matches_today ?? 0}\``,  inline: true },
          { name: '🏃 Most Active',    value: `\`${stats.most_active_user ?? 'N/A'}\``, inline: true },
          { name: '🏆 Highest ELO',    value: stats.highest_elo_user
            ? `\`${stats.highest_elo_user}\` (${stats.highest_elo} ELO)`
            : '`N/A`',
            inline: true,
          },
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /lookup ──────────────────────────────────────────────────────────────
    if (commandName === 'lookup') {
      const username = interaction.options.getString('username', true);

      const user = stmts.getUserByUsername.get(username);
      if (!user) return replyError(interaction, `User **${username}** not found.`);

      const warnCountRow = stmts.getWarningCount.get(user.id);
      const warnCount    = warnCountRow ? warnCountRow.count : 0;

      const trophies     = stmts.getUserTrophies.all(user.id);
      const trophyCount  = trophies ? trophies.length : 0;

      const tier         = getEloTier(user.elo);
      const roleRow      = user.role ? db.prepare('SELECT * FROM roles WHERE name = ?').get(user.role) : null;
      const roleDisplay  = roleRow ? `${roleRow.badge_emoji} ${roleRow.display_name}` : 'None';

      let banStatus = '✅ Not banned';
      if (user.banned_until !== null) {
        if (user.banned_until === -1) {
          banStatus = `🔴 Permanently banned\n_Reason: ${user.ban_reason || 'N/A'}_`;
        } else if (user.banned_until > Math.floor(Date.now() / 1000)) {
          const unbanDate = new Date(user.banned_until * 1000).toUTCString();
          banStatus = `🔴 Banned until ${unbanDate}\n_Reason: ${user.ban_reason || 'N/A'}_`;
        } else {
          banStatus = '✅ Ban expired';
        }
      }

      const boostDisplay = (user.boost_min !== null && user.boost_max !== null)
        ? `${user.boost_min}–${user.boost_max}`
        : 'None';

      const lastSeen   = user.last_seen   ? new Date(user.last_seen   * 1000).toUTCString() : 'Unknown';
      const registered = user.created_at  ? new Date(user.created_at  * 1000).toUTCString() : 'Unknown';

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle(`🔍 LOOKUP — ${username}`)
        .setThumbnail(user.avatar_url || null)
        .addFields(
          { name: '🆔 User ID',        value: `\`${user.id}\``,           inline: false },
          { name: '🌍 Country',         value: user.country || 'Unknown',  inline: true  },
          { name: '🏷️ Role',            value: roleDisplay,                inline: true  },
          { name: '📊 ELO',             value: `\`${user.elo}\``,          inline: true  },
          { name: '🎖️ Rank Tier',       value: `${tier.emoji} ${tier.name}`, inline: true },
          { name: '🏆 Wins',            value: `\`${user.wins}\``,         inline: true  },
          { name: '💀 Losses',          value: `\`${user.losses}\``,       inline: true  },
          { name: '🥊 Ranked W-L',      value: `\`${user.ranked_wins}W / ${user.ranked_losses}L\``, inline: true },
          { name: '🚀 Boost Range',     value: boostDisplay,               inline: true  },
          { name: '🛡️ Ban Status',      value: banStatus,                  inline: false },
          { name: '⚠️ Warnings',        value: `\`${warnCount}\``,         inline: true  },
          { name: '🏅 Trophies',        value: `\`${trophyCount}\``,       inline: true  },
          { name: '🕒 Last Seen',       value: lastSeen,                   inline: false },
          { name: '📅 Registered',      value: registered,                 inline: false },
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /leaderboard-refresh ─────────────────────────────────────────────────
    if (commandName === 'leaderboard-refresh') {
      ipcEmit('bot_refresh_leaderboard', {});

      const embed = makeEmbed(COLORS.PURPLE)
        .setTitle('🔄 LEADERBOARD REFRESHED')
        .setDescription('Leaderboard refresh signal sent to all connected clients.');
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /set-season ──────────────────────────────────────────────────────────
    if (commandName === 'set-season') {
      const seasonName = interaction.options.getString('season_name', true);
      const confirm    = interaction.options.getBoolean('confirm', true);

      if (!confirm) {
        return replyError(interaction,
          'You must set **confirm: true** to archive a season. This action is **irreversible**.');
      }

      archiveAndResetSeason(seasonName);

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle('🏆 SEASON ARCHIVED')
        .setDescription(
          `**${seasonName}** has been archived!\n\n` +
          `Top 3 players received trophies.\n` +
          `All ranked ELOs have been reset to **400**.`,
        );
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /maintenance ─────────────────────────────────────────────────────────
    if (commandName === 'maintenance') {
      const enabled = interaction.options.getBoolean('enabled', true);
      const message = interaction.options.getString('message')
        || 'Platform undergoing maintenance. Back soon!';

      ipcEmit('bot_maintenance', { enabled, message });

      const statusLabel = enabled ? '🔴 ENABLED' : '🟢 DISABLED';
      const statusColor = enabled ? COLORS.RED : COLORS.GREEN;

      const embed = makeEmbed(statusColor)
        .setTitle(`🔧 MAINTENANCE MODE ${statusLabel}`)
        .setDescription(enabled
          ? `Maintenance mode activated.\n**Message:** ${message}`
          : 'Maintenance mode has been deactivated. The platform is back online.');
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /clear-queue ─────────────────────────────────────────────────────────
    if (commandName === 'clear-queue') {
      const type = interaction.options.getString('type', true);

      ipcEmit('bot_clear_queue', { type });

      const label = type === 'all' ? 'All queues' : `${type.charAt(0).toUpperCase() + type.slice(1)} queue`;

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle('🗑️ QUEUE CLEARED')
        .setDescription(`**${label}** cleared. All waiting players have been removed.`);
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── /top ─────────────────────────────────────────────────────────────────
    if (commandName === 'top') {
      const count   = Math.min(interaction.options.getInteger('count') || 10, 50);
      const players = stmts.getLeaderboard.all(count);

      if (!players || players.length === 0) {
        const embed = makeEmbed(COLORS.GOLD)
          .setTitle('🏆 TOP PLAYERS')
          .setDescription('No players found.');
        return safeReply(interaction, { embeds: [embed] });
      }

      const medals = ['🥇', '🥈', '🥉'];
      const lines  = players.map((p, i) => {
        const tier   = getEloTier(p.elo);
        const prefix = medals[i] || `**#${i + 1}**`;
        return `${prefix} **${p.username}** — \`${p.elo}\` ELO ${tier.emoji} ${tier.name}`;
      });

      const embed = makeEmbed(COLORS.GOLD)
        .setTitle(`🏆 TOP ${players.length} PLAYERS`)
        .setDescription(lines.join('\n'));
      return safeReply(interaction, { embeds: [embed] });
    }

    // ── Unknown command fallback ──────────────────────────────────────────────
    return replyError(interaction, `Unknown command: \`${commandName}\``);

  } catch (err) {
    console.error(`[Bot] Error handling /${commandName}:`, err);
    return replyError(interaction, `An internal error occurred: \`${err.message}\``);
  }
});

// ─── START BOT ───────────────────────────────────────────────────────────────

client.login(process.env.DISCORD_BOT_TOKEN).catch(err => {
  console.error('[Bot] Failed to log in:', err.message);
  process.exit(1);
});
