"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { WebSocket } = require("ws");
const { createGameServer } = require("../server/index");
const { GameDatabase } = require("../server/db");
const { AntiCheatEngine, WARN_THRESHOLD, KICK_THRESHOLD } = require("../server/antiCheat");
const { DuelRoom } = require("../server/duelRoom");
const { Matchmaker } = require("../server/matchmaker");
const {
	ROOM_CODE_LENGTH,
	ROOM_CODE_ALPHABET,
	PLAYER_MAX_HP,
	BR_ARENA_WIDTH,
	BR_ARENA_HEIGHT,
	BR_MAX_PLAYERS,
	WEAPON_ORDER,
	WEAPONS
} = require("../shared/rules");

function createClient(url) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		const queue = [];
		const waiters = [];

		ws.on("message", (data) => {
			const msg = JSON.parse(data.toString("utf8"));
			const idx = waiters.findIndex((w) => w.predicate(msg));
			if (idx !== -1) {
				const [waiter] = waiters.splice(idx, 1);
				clearTimeout(waiter.timer);
				waiter.resolve(msg);
			} else {
				queue.push(msg);
			}
		});

		ws.once("open", () => {
			resolve({
				ws,
				send(obj) {
					ws.send(JSON.stringify(obj));
				},
				waitFor(predicate, timeoutMs = 5000, label = "message") {
					const qIdx = queue.findIndex(predicate);
					if (qIdx !== -1) {
						return Promise.resolve(queue.splice(qIdx, 1)[0]);
					}
					return new Promise((res, rej) => {
						const timer = setTimeout(() => {
							const wIdx = waiters.indexOf(entry);
							if (wIdx !== -1) waiters.splice(wIdx, 1);
							rej(new Error(`Timed out waiting for ${label}`));
						}, timeoutMs);
						const entry = { predicate, resolve: res, reject: rej, timer };
						waiters.push(entry);
					});
				},
				close() {
					return new Promise((res) => {
						if (ws.readyState === WebSocket.CLOSED) return res();
						ws.once("close", res);
						ws.close();
					});
				}
			});
		});

		ws.once("error", reject);
	});
}

describe("Static server, cheat-free bundle, and solo preservation", () => {
	test("serves game files, strips owner/mp-zombie code, preserves solo zombies, blocks traversal", async () => {
		const srv = createGameServer({ dbPath: ":memory:" });
		const addr = await srv.listen(0, "127.0.0.1");
		const base = `http://127.0.0.1:${addr.port}`;
		try {
			const root = await fetch(`${base}/`);
			assert.equal(root.status, 200);
			const csp = root.headers.get("content-security-policy") || "";
			assert.match(csp, /frame-ancestors/);
			assert.match(csp, /https:\/\/itch\.io/);
			assert.match(csp, /https:\/\/\*\.itch\.io/);
			assert.match(csp, /https:\/\/itch\.zone/);
			assert.match(csp, /https:\/\/\*\.itch\.zone/);
			assert.equal(root.headers.get("x-frame-options"), null);
			const html = await root.text();
			assert.match(html, /Zombie Survival: Last Night/);
			assert.match(html, /multiplayer\.css/);

			const js = await fetch(`${base}/assets/index-gkmirzoD.js`);
			assert.equal(js.status, 200);
			const jsText = await js.text();
			for (const forbidden of [
				"ownerMode",
				"godMode",
				"OwnerPinModal",
				"OWNER_PIN_HASH",
				"verifyOwnerPin",
				"OWNER_START_COINS",
				"ownerSkipWave",
				"ownerTriggerOvercharge",
				"mpZombies",
				"mpAcidPools",
				"mpPickups",
				"mpEnemyProjectiles"
			]) {
				assert.equal(jsText.includes(forbidden), false, `Found forbidden symbol: ${forbidden}`);
			}

			for (const kept of ["ZOMBIE_SPECS", "spawnZombie()", "updateZombies(dt)", "ArmoryModal", "AccountModal", "BrHud", "QueueModal"]) {
				assert.equal(jsText.includes(kept), true, `Missing symbol: ${kept}`);
			}

			const health = await fetch(`${base}/health`);
			assert.equal(health.status, 200);
			assert.equal(health.headers.get("access-control-allow-origin"), "*");
			assert.equal((await health.json()).ok, true);

			const healthOpt = await fetch(`${base}/health`, { method: "OPTIONS" });
			assert.equal(healthOpt.status, 204);
			assert.equal(healthOpt.headers.get("access-control-allow-origin"), "*");

			const fav = await fetch(`${base}/favicon.ico`);
			assert.equal(fav.status, 204);

			const trav = await fetch(`${base}/..%2fserver%2findex.js`);
			assert.ok(trav.status === 403 || trav.status === 404);
		} finally {
			await srv.close();
		}
	});
});

describe("itch.zip wrapper package", () => {
	test("contains a single root index.html embedding the Render server", () => {
		const { execFileSync } = require("node:child_process");
		const path = require("node:path");
		const zipPath = path.join(__dirname, "..", "itch.zip");
		const entries = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" })
			.trim()
			.split("\n")
			.filter(Boolean);
		assert.deepEqual(entries, ["index.html"]);
		const content = execFileSync("unzip", ["-p", zipPath, "index.html"], { encoding: "utf8" });
		assert.match(content, /https:\/\/zombie-survival-2-or19\.onrender\.com/);
		assert.match(content, /<iframe\b/);
		assert.match(content, /Server is waking up, please wait/);
		assert.match(content, /Open in new tab/);
		assert.match(content, /target="_blank"/);
	});
});

describe("Database: accounts, inventory, stats, progress, and leaderboard", () => {
	test("registers securely, persists progress/stats/inventory, enforces shop rules, ranks leaderboard", () => {
		const db = new GameDatabase(":memory:");
		try {
			const bad = db.register("a", "123");
			assert.ok(bad.error);

			const r1 = db.register("AlphaHero", "secret123");
			assert.ok(r1.token);
			assert.equal(r1.profile.username, "AlphaHero");
			assert.equal(r1.profile.progress.level, 1);
			assert.equal(r1.profile.inventory.length, WEAPON_ORDER.length + 2); // 7 weapons + 2 starter skins

			// Duplicate username case-insensitive rejected
			const dup = db.register("alphahero", "otherpass1");
			assert.ok(dup.error);

			// Wrong password rejected; valid login succeeds
			assert.ok(db.login("AlphaHero", "wrongpass").error);
			const login = db.login("AlphaHero", "secret123");
			assert.ok(login.token);

			// Cannot buy skin without coins or equip unowned skin
			assert.ok(db.buyItem(r1.profile.id, "skin_gold").error);
			assert.ok(db.equipItem(r1.profile.id, "skin_gold").error);

			// Award match results -> XP levels up + coins unlock skin_gold (80 coins)
			db.recordMatchResult(r1.profile.id, { won: true, kills: 5, damageDealt: 300 });
			const after = db.recordMatchResult(r1.profile.id, { won: true, kills: 2, damageDealt: 100 });
			assert.ok(after.profile.progress.level >= 2);
			assert.ok(after.profile.progress.coins >= 80);
			assert.equal(after.profile.stats.wins, 2);
			assert.equal(after.profile.stats.kills, 7);

			const bought = db.buyItem(r1.profile.id, "skin_gold");
			assert.equal(bought.error, undefined);
			assert.ok(bought.profile.inventory.some((i) => i.itemId === "skin_gold"));
			const equipped = db.equipItem(r1.profile.id, "skin_gold");
			assert.equal(equipped.profile.progress.equippedSkin, "skin_gold");

			// Solo progress capped and monotonic
			const solo = db.recordSoloProgress(r1.profile.id, { score: 9999999, wave: 999, elapsedSec: 999999 });
			assert.equal(solo.profile.progress.soloBestScore, 500000);
			assert.equal(solo.profile.progress.soloBestWave, 200);
			assert.equal(solo.profile.progress.soloBestTimeSec, 86400);

			// Leaderboard excludes password hashes
			const lb = db.getLeaderboard(10);
			assert.equal(lb.length, 1);
			assert.equal(lb[0].username, "AlphaHero");
			assert.equal(lb[0].wins, 2);
			assert.equal("password_hash" in lb[0], false);

			// Logout invalidates token
			db.logout(login.token);
			assert.equal(db.getAccountByToken(login.token), null);
		} finally {
			db.close();
		}
	});
});

describe("Anti-Cheat engine: detection, warnings, kicks, and DB logging", () => {
	test("flags tampered payloads, speed hacks, packet floods, aim-snap, and suspends repeat offenders", () => {
		const db = new GameDatabase(":memory:");
		const ac = new AntiCheatEngine(db);
		try {
			const reg = db.register("Cheater1", "pass1234");
			const player = { id: "p-cheat", accountId: reg.profile.id, nickname: "Cheater1", x: 100, y: 100, hp: 100 };

			// Invalid number blocked
			const inv = ac.inspectInput(player, { moveX: NaN, moveY: 0, aim: 0 }, []);
			assert.equal(inv.allow, false);
			assert.equal(inv.verdict.reason, "invalid_input_number");

			// Speed hack detected
			const spd = ac.inspectInput(player, { moveX: 5, moveY: 0, aim: 0 }, []);
			assert.equal(spd.verdict.reason, "speed_hack_input");

			// Tampered payload hits warning threshold
			const tamp = ac.inspectInput(player, { moveX: 0, moveY: 0, aim: 0, hp: 9999 }, []);
			assert.equal(tamp.verdict.reason, "tampered_payload");
			assert.ok(tamp.verdict.strikes >= WARN_THRESHOLD);

			// Repeated forbidden commands hit kick threshold & set temp ban in DB
			let last;
			for (let i = 0; i < 4; i++) {
				last = ac.inspectForbiddenCommand(player, "god_mode");
			}
			assert.equal(last.action, "kick");
			assert.ok(last.strikes >= KICK_THRESHOLD);

			const prof = db.getProfile(reg.profile.id);
			assert.ok(prof.stats.antiCheatFlags >= 5);
			assert.ok(prof.bannedUntil > Date.now());
			assert.ok(db.getAntiCheatSummary().totalFlags >= 5);

			// Logging in while banned is blocked
			const relogin = db.login("Cheater1", "pass1234");
			assert.match(relogin.error, /suspended/i);
		} finally {
			db.close();
		}
	});
});

describe("100-Player Matchmaking & BattleRoyaleRoom (AOI + storm + PvP)", () => {
	test("arranges 100 players into one match, overflows 101st into next queue, uses AOI & safe zone", () => {
		const mm = new Matchmaker({ maxPlayers: 100, minPlayers: 2, countdownSec: 5, rng: () => 0.5 });
		const sentById = new Map();
		const matchedIds = [];

		try {
			for (let i = 1; i <= 100; i++) {
				const id = `pl-${i}`;
				const msgs = [];
				sentById.set(id, msgs);
				mm.enqueue({
					id,
					nickname: `P${i}`,
					skinId: i % 2 === 0 ? "skin_teal" : "skin_coral",
					send: (raw) => msgs.push(JSON.parse(raw)),
					onMatched: (mid) => matchedIds.push(mid)
				});
			}

			// Exactly 100 players auto-launch Match #1 immediately
			assert.equal(matchedIds.length, 100);
			const matchId = matchedIds[0];
			const room = mm.getMatch(matchId);
			assert.ok(room);
			assert.equal(room.totalPlayers, BR_MAX_PLAYERS);
			assert.equal(room.players.length, 100);
			assert.equal(room.zombies, undefined);

			// All 100 spawn inside arena bounds
			for (const p of room.players) {
				assert.ok(p.x >= 40 && p.x <= BR_ARENA_WIDTH - 40);
				assert.ok(p.y >= 40 && p.y <= BR_ARENA_HEIGHT - 40);
			}

			// 101st player enters fresh queue cleanly
			mm.enqueue({ id: "pl-101", nickname: "Overflow", send: () => {} });
			assert.equal(mm.getStatus().queued, 1);
			assert.equal(mm.getStatus().activeMatches, 1);

			// Verify AOI culling: viewer only receives nearby players (<= 32), not all 100
			const snap1 = room.buildSnapshotFor(room.players[0]);
			assert.ok(snap1.players.length >= 1 && snap1.players.length <= 32);
			assert.equal(snap1.aliveCount, 100);
			assert.equal(snap1.totalPlayers, 100);
			assert.equal(snap1.zombies, undefined);

			// Verify shrinking safe zone deals damage outside the ring
			const victim = room.players[0];
			victim.spawnInvuln = 0;
			victim.x = 50;
			victim.y = 50;
			room.zone.r = 400;
			room.zone.damageTick = 0.89;
			room.step(1 / 60);
			assert.ok(victim.hp < PLAYER_MAX_HP, "Storm zone must damage players outside ring");

			room.stopLoop();
		} finally {
			mm.dispose();
		}
	});
});

describe("Authoritative 1v1 PvP DuelRoom simulation (no zombies)", () => {
	test("enforces spawn invulnerability, PvP elimination, all 7 weapons, splash damage, and draw", () => {
		const room = new DuelRoom("ABC234", () => {}, { rng: () => 0.5 });
		room.addPlayer("p1", "Alice", () => {});
		room.addPlayer("p2", "Bob", () => {});
		assert.ok(room.requestStart("p1").error);
		room.setReady("p1", true);
		room.setReady("p2", true);
		assert.equal(room.requestStart("p1").ok, true);

		const p1 = room.getPlayer("p1");
		const p2 = room.getPlayer("p2");
		assert.deepEqual(p1.unlockedWeapons, WEAPON_ORDER);
		p1.x = 600; p1.y = 600;
		p2.x = 700; p2.y = 600;
		room.applyInput("p1", { moveX: 0, moveY: 0, aim: 0, firing: true, seq: 1 });
		for (let i = 0; i < 30; i++) room.step(1 / 60);
		assert.equal(p2.hp, PLAYER_MAX_HP);
		for (let i = 0; i < 240 && room.phase === "playing"; i++) room.step(1 / 60);
		assert.equal(room.phase, "ended");
		assert.equal(room.lastResult.winnerId, "p1");
		assert.equal(room.lastResult.reason, "eliminated");

		// Rocket splash damages opponent only
		const r2 = new DuelRoom("XYZ789", () => {}, { rng: () => 0.5 });
		r2.addPlayer("p1", "Alice", () => {});
		r2.addPlayer("p2", "Bob", () => {});
		r2.setReady("p1", true);
		r2.setReady("p2", true);
		r2.requestStart("p1");
		const sp1 = r2.getPlayer("p1");
		const sp2 = r2.getPlayer("p2");
		sp1.spawnInvuln = 0; sp2.spawnInvuln = 0;
		sp1.x = 600; sp1.y = 600; sp2.x = 650; sp2.y = 600;
		r2.detonateSplash(630, 600, WEAPONS.rocket.pvpSplashDamage, WEAPONS.rocket.splashRadius, "p1", null);
		assert.equal(sp1.hp, PLAYER_MAX_HP);
		assert.equal(sp2.hp, PLAYER_MAX_HP - WEAPONS.rocket.pvpSplashDamage);
		sp1.hp = 10; sp2.hp = 10;
		r2.damagePlayer(sp1, 20, "p2");
		r2.damagePlayer(sp2, 20, "p1");
		r2.step(1 / 60);
		assert.equal(r2.lastResult.reason, "draw");
		room.dispose();
		r2.dispose();
	});
});

describe("WebSocket + REST end-to-end integration", () => {
	test("auth, ping/pong, 1v1 duel DB persistence, disconnect loss, and 100P matchmaking launch", async () => {
		const srv = createGameServer({
			dbPath: ":memory:",
			minMatchPlayers: 2,
			countdownSec: 1,
			rng: () => 0.5
		});
		const addr = await srv.listen(0, "127.0.0.1");
		const base = `http://127.0.0.1:${addr.port}`;
		const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
		const c1 = await createClient(wsUrl);
		const c2 = await createClient(wsUrl);
		const c3 = await createClient(wsUrl);
		try {
			await c1.waitFor((m) => m.type === "welcome");
			await c2.waitFor((m) => m.type === "welcome");
			await c3.waitFor((m) => m.type === "welcome");

			// Register accounts over REST API
			const reg1 = await (await fetch(`${base}/api/auth/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "HostPro", password: "password1" })
			})).json();
			const reg2 = await (await fetch(`${base}/api/auth/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "GuestPro", password: "password2" })
			})).json();
			assert.ok(reg1.token && reg2.token);

			// Authenticate sockets
			c1.send({ type: "auth", token: reg1.token });
			c2.send({ type: "auth", token: reg2.token });
			assert.equal((await c1.waitFor((m) => m.type === "auth_result")).ok, true);
			assert.equal((await c2.waitFor((m) => m.type === "auth_result")).ok, true);

			// Ping/pong latency measurement
			c1.send({ type: "ping", ts: 12345 });
			const pong = await c1.waitFor((m) => m.type === "pong");
			assert.equal(pong.ts, 12345);
			assert.ok(pong.serverTime > 0);

			// Create 1v1 Duel room & join
			c1.send({ type: "create_room", nickname: "HostPro" });
			const joined1 = await c1.waitFor((m) => m.type === "room_joined");
			assert.equal(joined1.roomCode.length, ROOM_CODE_LENGTH);
			for (const ch of joined1.roomCode) assert.ok(ROOM_CODE_ALPHABET.includes(ch));

			c2.send({ type: "join_room", code: joined1.roomCode, nickname: "GuestPro" });
			await c2.waitFor((m) => m.type === "room_joined");

			c3.send({ type: "join_room", code: joined1.roomCode, nickname: "Extra" });
			assert.match((await c3.waitFor((m) => m.type === "error")).message, /full/i);

			c1.send({ type: "chat", text: "gg!" });
			assert.equal((await c2.waitFor((m) => m.type === "chat" && !m.msg.system)).msg.text, "gg!");

			c1.send({ type: "ready", ready: true });
			c2.send({ type: "ready", ready: true });
			await c1.waitFor((m) => m.type === "lobby" && m.players.length === 2 && m.players.every((p) => p.ready));
			c1.send({ type: "start" });
			await c1.waitFor((m) => m.type === "match_start");

			// Disconnect c2 mid-match -> c1 wins, c2 loss saved to DB!
			await c2.close();
			const end1 = await c1.waitFor((m) => m.type === "match_end");
			assert.equal(end1.result.reason, "disconnect");

			const me1 = await (await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${reg1.token}` } })).json();
			const me2 = await (await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${reg2.token}` } })).json();
			assert.equal(me1.profile.stats.wins, 1);
			assert.equal(me2.profile.stats.losses, 1);
			assert.equal(me2.profile.stats.deaths, 1);

			// Test 100P matchmaking queue launch with 2 players (minPlayers: 2, countdownSec: 1)
			c1.send({ type: "queue_join", nickname: "HostPro" });
			c3.send({ type: "queue_join", nickname: "Extra" });
			const brStart1 = await c1.waitFor((m) => m.type === "br_start");
			const brStart3 = await c3.waitFor((m) => m.type === "br_start");
			assert.equal(brStart1.totalPlayers, 2);
			assert.equal(brStart3.matchId, brStart1.matchId);
			const brSnap = await c1.waitFor((m) => m.type === "br_snapshot");
			assert.equal(brSnap.snapshot.aliveCount, 2);
			assert.equal(brSnap.snapshot.zombies, undefined);

			// Check anti-cheat status endpoint
			const acStatus = await (await fetch(`${base}/api/anticheat/status`)).json();
			assert.ok(Array.isArray(acStatus.checks) && acStatus.checks.length >= 6);
		} finally {
			await c1.close();
			await c2.close();
			await c3.close();
			await srv.close();
		}
	});
});
