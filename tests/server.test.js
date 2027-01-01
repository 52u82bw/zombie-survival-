"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { WebSocket } = require("ws");
const { createGameServer } = require("../server/index");
const { DuelRoom } = require("../server/duelRoom");
const {
	ROOM_CODE_LENGTH,
	ROOM_CODE_ALPHABET,
	PLAYER_MAX_HP,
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
				waitFor(predicate, timeoutMs = 4000, label = "message") {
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
		const srv = createGameServer();
		const addr = await srv.listen(0, "127.0.0.1");
		const base = `http://127.0.0.1:${addr.port}`;
		try {
			const root = await fetch(`${base}/`);
			assert.equal(root.status, 200);
			const html = await root.text();
			assert.match(html, /Zombie Survival: Last Night/);
			assert.match(html, /multiplayer\.css/);

			const css = await fetch(`${base}/multiplayer.css`);
			assert.equal(css.status, 200);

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

			// Single-player mode still keeps zombies, waves, and Armory intact
			for (const soloKeep of [
				"ZOMBIE_SPECS",
				"spawnZombie()",
				"updateZombies(dt)",
				"getWaveConfig(waveNumber)",
				"ArmoryModal"
			]) {
				assert.equal(jsText.includes(soloKeep), true, `Missing solo symbol: ${soloKeep}`);
			}

			const health = await fetch(`${base}/health`);
			assert.equal(health.status, 200);
			const healthJson = await health.json();
			assert.equal(healthJson.ok, true);

			const fav = await fetch(`${base}/favicon.ico`);
			assert.equal(fav.status, 204);

			const trav = await fetch(`${base}/..%2fserver%2findex.js`);
			assert.ok(trav.status === 403 || trav.status === 404);
		} finally {
			await srv.close();
		}
	});
});

describe("Authoritative 1v1 PvP DuelRoom simulation (no zombies)", () => {
	test("enforces spawn invulnerability, PvP elimination, all 7 weapons, splash damage, and draw", () => {
		const msgs = { a: [], b: [] };
		const room = new DuelRoom("ABC234", () => {}, { rng: () => 0.5 });
		room.addPlayer("p1", "Alice", (raw) => msgs.a.push(JSON.parse(raw)));
		room.addPlayer("p2", "Bob", (raw) => msgs.b.push(JSON.parse(raw)));

		// Cannot start until both are ready
		assert.ok(room.requestStart("p1").error);
		room.setReady("p1", true);
		assert.ok(room.requestStart("p1").error);
		room.setReady("p2", true);
		// Non-host cannot start
		assert.ok(room.requestStart("p2").error);
		assert.equal(room.requestStart("p1").ok, true);

		const p1 = room.getPlayer("p1");
		const p2 = room.getPlayer("p2");
		assert.equal(p1.hp, PLAYER_MAX_HP);
		assert.equal(p2.hp, PLAYER_MAX_HP);
		assert.deepEqual(p1.unlockedWeapons, WEAPON_ORDER);
		assert.deepEqual(p2.unlockedWeapons, WEAPON_ORDER);

		// Verify snapshot has zero zombie/wave/acid/pickup fields
		const snap0 = room.buildSnapshot();
		assert.equal("zombies" in snap0, false);
		assert.equal("enemyProjectiles" in snap0, false);
		assert.equal("acidPools" in snap0, false);
		assert.equal("pickups" in snap0, false);
		assert.equal("wave" in snap0, false);
		assert.equal("zombiesRemaining" in snap0, false);

		// Move players close facing each other and fire during spawnInvuln -> zero damage
		p1.x = 600;
		p1.y = 600;
		p2.x = 700;
		p2.y = 600;
		room.applyInput("p1", { moveX: 0, moveY: 0, aim: 0, firing: true, seq: 1 });
		for (let i = 0; i < 30; i++) room.step(1 / 60);
		assert.equal(p2.hp, PLAYER_MAX_HP, "Spawn invuln must prevent instant damage");

		// Advance past spawn invuln (1.5s) and ensure server kills Bob
		for (let i = 0; i < 240 && room.phase === "playing"; i++) {
			room.step(1 / 60);
		}
		assert.equal(room.phase, "ended");
		assert.equal(room.lastResult.winnerId, "p1");
		assert.equal(room.lastResult.reason, "eliminated");
		assert.equal(p2.hp, 0);
		assert.ok(p1.damageDealt >= PLAYER_MAX_HP);
		assert.equal("wave" in room.lastResult, false);

		// Test weapon switching across all 7 guns + rocket splash damage vs opponent only
		const r2 = new DuelRoom("XYZ789", () => {}, { rng: () => 0.5 });
		r2.addPlayer("p1", "Alice", () => {});
		r2.addPlayer("p2", "Bob", () => {});
		r2.setReady("p1", true);
		r2.setReady("p2", true);
		r2.requestStart("p1");
		const sp1 = r2.getPlayer("p1");
		const sp2 = r2.getPlayer("p2");

		for (const wid of WEAPON_ORDER) {
			r2.selectWeapon("p1", wid);
			assert.equal(sp1.activeWeapon, wid);
		}
		r2.selectWeapon("p1", "fake_gun");
		assert.equal(sp1.activeWeapon, "rocket");

		// Splash damage hits opponent near blast but never self
		sp1.spawnInvuln = 0;
		sp2.spawnInvuln = 0;
		sp1.x = 600;
		sp1.y = 600;
		sp2.x = 650;
		sp2.y = 600;
		r2.detonateSplash(630, 600, WEAPONS.rocket.pvpSplashDamage, WEAPONS.rocket.splashRadius, "p1", null);
		assert.equal(sp1.hp, PLAYER_MAX_HP);
		assert.equal(sp2.hp, PLAYER_MAX_HP - WEAPONS.rocket.pvpSplashDamage);

		// Test draw when both hit 0 HP in the same tick
		sp1.hp = 10;
		sp2.hp = 10;
		r2.damagePlayer(sp1, 20, "p2");
		r2.damagePlayer(sp2, 20, "p1");
		r2.step(1 / 60);
		assert.equal(r2.phase, "ended");
		assert.equal(r2.lastResult.winnerId, null);
		assert.equal(r2.lastResult.reason, "draw");

		room.dispose();
		r2.dispose();
	});

	test("never spawns zombies and clamps spoofed input", () => {
		const room = new DuelRoom("PVP234", () => {}, { rng: () => 0.2 });
		room.addPlayer("p1", "Alice", () => {});
		room.addPlayer("p2", "Bob", () => {});
		room.setReady("p1", true);
		room.setReady("p2", true);
		room.requestStart("p1");

		room.applyInput("p1", { moveX: 999, moveY: NaN, aim: Infinity, firing: false, hp: 99999, ownerMode: true });
		for (let i = 0; i < 600; i++) room.step(1 / 60);

		const p1 = room.getPlayer("p1");
		const p2 = room.getPlayer("p2");
		assert.equal(p1.hp, PLAYER_MAX_HP);
		assert.equal(p2.hp, PLAYER_MAX_HP);
		assert.ok(p1.x >= 40 && p1.x <= 1560);
		assert.ok(p1.y >= 40 && p1.y <= 1160);
		assert.equal(room.zombies, undefined);
		const snap = room.buildSnapshot();
		assert.equal(snap.players.length, 2);
		assert.equal(snap.zombies, undefined);
		room.dispose();
	});
});

describe("WebSocket end-to-end 1v1 PvP multiplayer flow", () => {
	test("create room, join with nickname, enforce 2-player cap, chat, rate limit, spoof ignore, disconnect win", async () => {
		const srv = createGameServer({ rng: () => 0.5 });
		const addr = await srv.listen(0, "127.0.0.1");
		const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
		const c1 = await createClient(wsUrl);
		const c2 = await createClient(wsUrl);
		const c3 = await createClient(wsUrl);
		try {
			await c1.waitFor((m) => m.type === "welcome");
			await c2.waitFor((m) => m.type === "welcome");
			await c3.waitFor((m) => m.type === "welcome");

			// Create room validates nickname
			c1.send({ type: "create_room", nickname: "   " });
			const badNick = await c1.waitFor((m) => m.type === "error");
			assert.match(badNick.message, /nickname/i);

			c1.send({ type: "create_room", nickname: "Host\nHero" });
			const joined1 = await c1.waitFor((m) => m.type === "room_joined");
			assert.equal(joined1.roomCode.length, ROOM_CODE_LENGTH);
			for (const ch of joined1.roomCode) assert.ok(ROOM_CODE_ALPHABET.includes(ch));
			const code = joined1.roomCode;

			// Friend joins using lowercase code and just a nickname
			c2.send({ type: "join_room", code: code.toLowerCase(), nickname: "Friend" });
			const joined2 = await c2.waitFor((m) => m.type === "room_joined");
			assert.equal(joined2.roomCode, code);
			assert.equal(joined2.slot, 1);

			// 3rd player is rejected (1v1 cap)
			c3.send({ type: "join_room", code, nickname: "Extra" });
			const fullErr = await c3.waitFor((m) => m.type === "error");
			assert.match(fullErr.message, /full/i);

			// Chat works and strips control characters + rate limits bursts
			c1.send({ type: "chat", text: "Hello\x00 Friend!" });
			const chat2 = await c2.waitFor((m) => m.type === "chat" && !m.msg.system);
			assert.equal(chat2.msg.text, "Hello Friend!");
			assert.equal(chat2.msg.nickname, "HostHero");

			// Send 5 more rapid chat messages -> should hit rate limit
			for (let i = 0; i < 5; i++) c1.send({ type: "chat", text: `spam ${i}` });
			const rateErr = await c1.waitFor((m) => m.type === "error" && /fast/i.test(m.message));
			assert.ok(rateErr);

			// Spoofed owner/cheat commands ignored
			c1.send({ type: "owner_mode", enabled: true });
			c1.send({ type: "god_mode", enabled: true });
			c1.send({ type: "set_hp", hp: 99999 });

			// Ready + Start
			c1.send({ type: "ready", ready: true });
			c2.send({ type: "ready", ready: true });
			await c1.waitFor((m) => m.type === "lobby" && m.players.length === 2 && m.players.every((p) => p.ready));

			c1.send({ type: "start" });
			const start1 = await c1.waitFor((m) => m.type === "match_start");
			const start2 = await c2.waitFor((m) => m.type === "match_start");
			assert.equal(start1.snapshot.players.length, 2);
			assert.equal(start2.snapshot.players.length, 2);
			assert.equal(start1.snapshot.zombies, undefined);

			// Receive live snapshot with PvP-only state
			const snap = await c1.waitFor((m) => m.type === "snapshot");
			assert.equal(snap.snapshot.players[0].hp, PLAYER_MAX_HP);
			assert.equal(snap.snapshot.players[1].hp, PLAYER_MAX_HP);
			assert.equal(snap.snapshot.zombies, undefined);
			assert.equal(snap.snapshot.wave, undefined);

			// Disconnect c2 mid-match -> c1 wins immediately by disconnect
			await c2.close();
			const end1 = await c1.waitFor((m) => m.type === "match_end");
			assert.equal(end1.result.winnerId, joined1.playerId);
			assert.equal(end1.result.reason, "disconnect");
		} finally {
			await c1.close();
			await c2.close();
			await c3.close();
			await srv.close();
		}
	});
});
