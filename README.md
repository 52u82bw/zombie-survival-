# zombie-survival-

game making with android 14 mobile 📱

**Zombie Survival: Last Night** with real-time, server-authoritative **1v1 Duel (PvP only)** online multiplayer.

## What's included
- **Existing single-player mode preserved** in `public/` (zombies, waves, coins, upgrades, Armory, all 7 weapons, sprites, audio, HUD, and mobile twin-stick touch controls), with **all cheat and owner options removed**.
- **Node.js WebSocket server** (`server/index.js`, `server/duelRoom.js`, `shared/rules.js`) that runs at 60 Hz simulation / 20 Hz snapshots for **1v1 Duel (player vs player only — no zombies, no co-op)** and authoritatively controls:
  - Player positions, obstacle/arena collisions, and fire intervals
  - All 7 weapons unlocked equally for both players in Duel (`pistol`, `shotgun`, `smg`, `rifle`, `plasma`, `sniper`, `rocket`)
  - Health, PvP bullet & splash damage, and spawn invulnerability (1.5s)
  - Winner / Draw / Disconnect outcomes
- **Minimal 1v1 Duel flow:**
  - **Create Room** button on the title screen
  - **6-character room code** (unambiguous uppercase alphabet)
  - **Copy Invite Link** button (`/?room=XXXXXX` — friend joins with just a nickname)
  - **Lobby** with Ready toggle, Start button (host starts once both players are ready), and text chat
  - **1v1 Duel mode** with both players' names, health bars, match timer, all 7 weapons, collapsible text chat (doesn't block touch joysticks on mobile), and rematch support
  - **Mobile touch controls** preserved (auto-enabled on touch/compact viewports, plus `PAD`/`PAD+` toggle)

## Run locally
```bash
npm install
npm start
```
The HTTP server and WebSocket endpoint (`/ws`) listen on `PORT` (default `3000`, bound to `0.0.0.0`).

- Single-player & Create Room: `http://localhost:3000/`
- Health check: `http://localhost:3000/health`

## Run tests
```bash
npm test
```

## Notes for online hosting
- Deploy the repo to any Node.js host that supports WebSockets (uses `process.env.PORT` automatically).
- The client automatically connects using `ws://` on HTTP and `wss://` on HTTPS at `/ws`.
- Invite links automatically use the current origin (`<origin>/?room=XXXXXX`).
