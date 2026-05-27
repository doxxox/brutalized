# BRUTALIZED

> **PSL-powered 1v1 face-rating battle arena** — live webcam AI facial analysis, ELO matchmaking, real-time WebRTC video, and a full Discord admin bot.

```
 ██████╗ ██████╗ ██╗   ██╗████████╗ █████╗ ██╗     ██╗███████╗███████╗██████╗
 ██╔══██╗██╔══██╗██║   ██║╚══██╔══╝██╔══██╗██║     ██║╚══███╔╝██╔════╝██╔══██╗
 ██████╔╝██████╔╝██║   ██║   ██║   ███████║██║     ██║  ███╔╝ █████╗  ██║  ██║
 ██╔══██╗██╔══██╗██║   ██║   ██║   ██╔══██║██║     ██║ ███╔╝  ██╔══╝  ██║  ██║
 ██████╔╝██║  ██║╚██████╔╝   ██║   ██║  ██║███████╗██║███████╗███████╗██████╔╝
 ╚═════╝ ╚═╝  ╚═╝ ╚═════╝    ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝╚══════╝╚══════╝╚═════╝
```

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                         BRUTALIZED SYSTEM                           │
│                                                                     │
│  Browser (Vanilla JS + MediaPipe)                                   │
│  ┌────────────────────────────────────────────────────────┐         │
│  │  app.js    →  PSL Analysis (MediaPipe FaceMesh CDN)   │         │
│  │            →  WebRTC (P2P video, STUN/TURN)           │         │
│  │            →  Socket.io client (real-time events)     │         │
│  └────────────────────────┬───────────────────────────────┘         │
│                           │ HTTP + WebSocket                        │
│  ┌────────────────────────▼───────────────────────────────┐         │
│  │  server.js  (Express + Socket.io)                      │         │
│  │  ├── Auth (Passport Google OAuth)                      │         │
│  │  ├── Matchmaking queues (casual / ranked)              │         │
│  │  ├── WebRTC signaling relay                            │         │
│  │  ├── Match state + server-authoritative timer          │         │
│  │  ├── Leaderboard sync (every 10 min)                   │         │
│  │  └── IPC socket for bot commands                       │         │
│  └────────────────────────┬───────────────────────────────┘         │
│                           │                                         │
│  ┌────────────────────────▼───────────────────────────────┐         │
│  │  brutalized.db  (SQLite via better-sqlite3)            │         │
│  │  users / roles / matches / reports / warnings /        │         │
│  │  season_archive / season_trophies / online_sessions    │         │
│  └────────────────────────────────────────────────────────┘         │
│                           ▲                                         │
│  ┌────────────────────────┴───────────────────────────────┐         │
│  │  bot.js  (Discord.js v14)                              │         │
│  │  ├── 22 slash commands (all admin-gated)               │         │
│  │  ├── Reads/writes same SQLite DB                       │         │
│  │  └── IPC socket client → server.js                    │         │
│  └────────────────────────────────────────────────────────┘         │
└─────────────────────────────────────────────────────────────────────┘
```

---

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
```bash
cp .env.example .env
```
Edit `.env` and fill in your values (see sections below).

### 3. Run
```bash
# Server only
npm start

# Bot only
npm run bot

# Both together (recommended)
npm run dev
```

The server starts on `http://localhost:3000` (or `PORT` from .env).

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `PORT` | No | Server port (default: 3000) |
| `SESSION_SECRET` | **Yes** | Long random string for session signing |
| `GOOGLE_CLIENT_ID` | No* | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | No* | Google OAuth client secret |
| `GOOGLE_CALLBACK_URL` | No* | OAuth callback URL |
| `DISCORD_BOT_TOKEN` | No* | Discord bot token |
| `DISCORD_GUILD_ID` | No* | Discord server ID for slash commands |
| `DISCORD_ADMIN_ROLE_ID` | No* | Role that can use admin commands |
| `TURN_URL` | No | TURN server URL (e.g. `turn:yourturn.com:3478`) |
| `TURN_USERNAME` | No | TURN username |
| `TURN_CREDENTIAL` | No | TURN password |
| `IPAPI_KEY` | No | ipapi.co key for country detection |

\* App works without these but the feature is disabled (Google OAuth = guest-only, Discord bot = offline)

---

## Google OAuth Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com)
2. Create a project → **APIs & Services** → **Credentials** → **Create OAuth 2.0 Client ID**
3. Application type: **Web application**
4. Authorized redirect URIs: `http://localhost:3000/auth/google/callback` (+ your production URL)
5. Copy Client ID and Client Secret to `.env`

---

## Discord Bot Setup

1. Go to [Discord Developer Portal](https://discord.com/developers/applications)
2. **New Application** → name it "BrutalizedBot"
3. **Bot** tab → **Reset Token** → copy to `DISCORD_BOT_TOKEN`
4. **OAuth2** tab → Scopes: `bot`, `applications.commands` → Bot Permissions: `Send Messages`, `Embed Links`, `Read Message History`
5. Use the generated URL to invite bot to your server
6. In Discord: right-click your server → **Copy Server ID** → `DISCORD_GUILD_ID`
7. Right-click the admin role → **Copy Role ID** → `DISCORD_ADMIN_ROLE_ID`

> **Note:** Slash commands are registered per-guild (instant) not globally (1hr delay).

---

## Discord Bot Commands

All commands require the configured admin role.

### User Management

| Command | Description |
|---|---|
| `/add-rank` | Set a user's rank tier (maps to ELO midpoint) |
| `/add-elo` | Add or subtract ELO from a user |
| `/set-elo` | Set a user's ELO to an exact value |
| `/boost` | Lock a user's displayed PSL to a min–max range |
| `/remove-boost` | Remove a PSL boost |
| `/add-role` | Assign a role badge (owner/dev/staff/mod/vip/partner/verified/creator/legend/og) |
| `/remove-role` | Remove a user's role badge |
| `/ban` | Ban a user (duration in hours, or permanent if omitted) |
| `/unban` | Unban a user |
| `/warn` | Issue a warning (stored, DMs user if Discord ID linked) |
| `/reset-stats` | Reset wins/losses/ELO to defaults (requires `confirm: true`) |

### Match Management

| Command | Description |
|---|---|
| `/match-history` | View recent matches for a user |
| `/void-match` | Void a match by ID (reverses ELO) |
| `/force-match` | Force two online users into a match |

### Platform Management

| Command | Description |
|---|---|
| `/announce` | Send a banner to all online users |
| `/stats` | Platform statistics (users, matches, online, top player) |
| `/lookup` | Full profile info for a user |
| `/leaderboard-refresh` | Force immediate leaderboard sync |
| `/set-season` | Archive season + reset all ranked ELOs |
| `/maintenance` | Toggle maintenance mode |
| `/clear-queue` | Clear matchmaking queues |
| `/top` | Show top N players |

---

## ELO Rank Tiers

| Emoji | Tier | ELO Range |
|---|---|---|
| 🗿 | Molecule | Below 0 |
| 🥀 | Sub3 | 1 – 500 |
| 🌙 | LTN | 501 – 1,000 |
| ⭐ | MTN | 1,001 – 1,500 |
| 🌟 | HTN | 1,501 – 2,000 |
| ⚜️ | Chadlite | 2,001 – 3,500 |
| 👑 | Chad | 3,501 – 5,000 |
| ☠️ | Slayer | 5,001+ |
| 🍎 | Adam | Top 20 Global (overrides Slayer) |

ELO can go negative (Molecule tier). Standard Elo formula, K=32 for ranked. No ELO change for casual.

---

## Role Badges

| Role | Display | Color | Emoji |
|---|---|---|---|
| owner | Owner | #FF4444 | 👑 |
| dev | Dev | #00AAFF | ⚙️ |
| staff | Staff | #AA44FF | 🛡️ |
| mod | Mod | #FF8800 | 🔨 |
| vip | VIP | #FFD700 | ⭐ |
| partner | Partner | #00FF88 | 🤝 |
| verified | Verified | #00CCFF | ✅ |
| creator | Creator | #FF44AA | 🎬 |
| legend | Legend | #FF6600 | 🔥 |
| og | OG | #C0C0C0 | 🗿 |

---

## PSL Scoring Algorithm

PSL (Physical Status Level) is computed on-device using MediaPipe FaceMesh:

| Component | Weight | Method |
|---|---|---|
| Symmetry | 30% | Left/right landmark distance deviation from face centerline |
| Harmony | 25% | Rule-of-thirds facial proportion (forehead : midface : lower) |
| Jaw | 20% | Jaw width to face height ratio |
| Skin | 10% | Canvas pixel brightness variance in face region |
| Canthal Tilt | 15% | Inner-to-outer eye corner angle |

Final PSL: mapped from 0–100 raw score to **1.0–10.0** scale.

**No face data leaves your device.** All analysis runs locally in the browser.

---

## WebRTC Notes

- **STUN** (`stun.l.google.com:19302`) works for most home connections
- **TURN** is needed for symmetric NAT (corporate/university networks) — configure `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` in `.env`
- Free TURN services: [Twilio](https://www.twilio.com/stun-turn), [Xirsys](https://xirsys.com/)
- Video is peer-to-peer (not relayed through server) — only ICE signaling goes through the server

---

## Guest Mode

Guests play without signing in:
- Username: `MOGGER #N` (sequential number stored in browser cookie)
- ELO persists in a signed cookie for 30 days
- Can play casual mode
- Cannot play ranked mode
- Stats not on leaderboard

---

## License

MIT
