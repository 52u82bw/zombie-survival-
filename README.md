# zombie-survival-

game making with android 14 mobile 📱

**Zombie Survival: Last Night** with a full authoritative Node.js multiplayer backend:

1. **Game Server** (`server/duelRoom.js`, `server/battleRoyaleRoom.js`, `shared/rules.js`) — 60 Hz authoritative simulation controlling position, movement, obstacle/arena collisions, shooting, fire rates, bullet/splash damage, shrinking safe zone, and winners.
2. **Matchmaking (100 players)** (`server/matchmaker.js`) — arranges up to **100 players** into a Battle Royale match (`MATCH_MIN_PLAYERS`, default `2`; `MATCH_COUNTDOWN_SEC`, default `12`; auto-launches immediately at `100` players and overflows extra players into the next match).
3. **Real-Time Networking** (`server/index.js`) — WebSocket (`/ws`) 20 Hz snapshots with spatial grid + **Area of Interest (AOI)** culling for 100-player scalability, gunfire radar blips, and live `ping`/`pong` latency measurement (`ms`).
4. **Anti-Cheat** (`server/antiCheat.js`) — detects tampered/spoofed payloads (`hp`, `godMode`, `ownerMode`, etc.), speed-hack input vectors, invalid `NaN`/`Infinity` values, packet floods, weapon-switch spam, aim-snap heuristics, and unknown/cheat commands with warning + kick + temporary suspension logged to the database.
5. **Database** (`server/db.js`) — built-in `node:sqlite` database (`data/game.db`, configurable via `DB_PATH`) saving:
   - **Accounts** (register/login/logout with `scrypt` salted password hashing & SHA-256 hashed session tokens)
   - **Inventory** (starter weapons & cosmetic skins, server-verified coin purchases & equip)
   - **Stats** (matches played, wins, losses, draws, kills, deaths, damage dealt, anti-cheat flags)
   - **Progress** (level, XP, coins, equipped skin, solo best score/wave/time)
   - **Leaderboard** (`/api/leaderboard`)

## Game modes
- **Single-Player (`START SURVIVAL`)**: original zombie survival mode completely intact (zombies, waves, coins, upgrades, Armory, mobile touch controls; zero owner/cheat options).
- **1v1 Duel (`CREATE ROOM`)**: private 6-character room code + Copy Invite Link (`/?room=XXXXXX`), lobby Ready/Start, text chat, pure player-vs-player (no zombies, no co-op).
- **100-Player Match (`FIND MATCH (100P)`)**: matchmaking queue into a `3600×2700` pure-PvP Battle Royale arena with shrinking safe zone and minimap.

## Run locally
```bash
npm install
npm start
```
Requires **Node.js 22+** (for built-in `node:sqlite`). Listens on `PORT` (default `3000`, bound to `0.0.0.0`).

### REST Endpoints
- `GET /health`
- `GET /api/matchmaking/status`
- `GET /api/anticheat/status`
- `GET /api/leaderboard`
- `GET /api/shop`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/me`
- `POST /api/shop/buy`, `POST /api/inventory/equip`, `POST /api/progress/solo`

## Run tests
```bash
npm test
```

## Notes for online hosting
- Deploy to any Node.js 22+ host that supports WebSockets and persistent disk (for `data/game.db`).
- Client automatically uses `ws://` on HTTP and `wss://` on HTTPS at `/ws`.
