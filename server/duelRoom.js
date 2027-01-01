"use strict";

const {
	ARENA_WIDTH,
	ARENA_HEIGHT,
	PLAYER_RADIUS,
	PLAYER_SPEED,
	PLAYER_MAX_HP,
	DUEL_SPAWNS,
	WEAPON_ORDER,
	WEAPONS,
	ARENA_OBSTACLES,
	resolveCircleRectCollision,
	pointHitsRect,
	clampToArena,
	sanitizeChatText
} = require("../shared/rules");

const TICK_RATE = 60;
const TICK_DT = 1 / TICK_RATE;
const SNAPSHOT_INTERVAL_TICKS = 3; // 20 Hz state snapshots
const SPAWN_INVULN_SEC = 1.5;
const MAX_CHAT_HISTORY = 40;
const CHAT_WINDOW_MS = 3000;
const CHAT_MAX_PER_WINDOW = 5;
const MAX_BULLETS = 180;
const MAX_EVENTS_PER_SNAPSHOT = 64;

function round1(n) {
	return Math.round(n * 10) / 10;
}

function round2(n) {
	return Math.round(n * 100) / 100;
}

class DuelRoom {
	constructor(code, onEmpty, options = {}) {
		this.code = code;
		this.onEmpty = onEmpty;
		this.antiCheat = options.antiCheat || null;
		this.onMatchComplete = options.onMatchComplete || null;
		this.phase = "lobby"; // "lobby" | "playing" | "ended"
		this.players = []; // max 2
		this.hostId = null;
		this.chatHistory = [];
		this.nextChatId = 1;
		this.nextEntityId = 1;
		this.rng = typeof options.rng === "function" ? options.rng : Math.random;

		this.tickHandle = null;
		this.tickCount = 0;
		this.elapsedSec = 0;

		this.bullets = [];
		this.events = [];
		this.lastResult = null;
		this.lastSnapshotSeq = 0;
		this.createdAt = Date.now();
		this.lastActivityAt = Date.now();
	}

	isFull() {
		return this.players.length >= 2;
	}

	getPlayer(playerId) {
		return this.players.find((p) => p.id === playerId) || null;
	}

	addPlayer(id, nickname, send, meta = {}) {
		if (this.isFull()) return { error: "Room is full (2/2 players)." };
		if (this.phase !== "lobby") return { error: "Match already in progress." };
		const usedSlots = new Set(this.players.map((p) => p.slot));
		const slot = usedSlots.has(0) ? 1 : 0;
		const spawn = DUEL_SPAWNS[slot];
		const player = {
			id,
			accountId: meta.accountId || null,
			skinColor: meta.skinColor || (slot === 0 ? "#67c8c0" : "#ff8a5b"),
			kick: meta.kick || null,
			slot,
			nickname,
			send,
			ready: false,
			rematchReady: false,
			x: spawn.x,
			y: spawn.y,
			aim: spawn.aim,
			walkDist: 0,
			hp: PLAYER_MAX_HP,
			maxHp: PLAYER_MAX_HP,
			damageDealt: 0,
			activeWeapon: "pistol",
			unlockedWeapons: [...WEAPON_ORDER],
			fireCooldown: 0,
			muzzleFlashTimer: 0,
			hurtFlash: 0,
			recoil: 0,
			spawnInvuln: 0,
			input: { moveX: 0, moveY: 0, aim: spawn.aim, firing: false, seq: 0 },
			chatTimestamps: []
		};
		this.players.push(player);
		this.players.sort((a, b) => a.slot - b.slot);
		if (!this.hostId) this.hostId = player.id;
		this.lastActivityAt = Date.now();
		this.pushSystemChat(`${nickname} joined the room.`);
		this.broadcastLobby();
		return { player };
	}

	removePlayer(playerId, reason = "left") {
		const idx = this.players.findIndex((p) => p.id === playerId);
		if (idx === -1) return;
		const [removed] = this.players.splice(idx, 1);
		this.lastActivityAt = Date.now();

		if (this.players.length === 0) {
			this.stopLoop();
			if (this.onEmpty) this.onEmpty(this.code);
			return;
		}

		if (this.hostId === playerId) {
			this.hostId = this.players[0].id;
		}

		if (this.phase === "playing") {
			if (this.onMatchComplete && removed.accountId) {
				this.onMatchComplete(removed.accountId, {
					won: false,
					draw: false,
					kills: 0,
					deaths: 1,
					damageDealt: removed.damageDealt
				});
			}
			const survivor = this.players[0];
			this.finishMatch(survivor, "disconnect");
			this.pushSystemChat(`${removed.nickname} disconnected. ${survivor.nickname} wins!`);
			return;
		}

		if (this.phase === "ended") {
			this.phase = "lobby";
			this.lastResult = null;
			for (const p of this.players) {
				p.ready = false;
				p.rematchReady = false;
			}
		} else {
			for (const p of this.players) {
				p.ready = false;
			}
		}

		this.pushSystemChat(`${removed.nickname} ${reason === "disconnect" ? "disconnected" : "left the room"}.`);
		this.broadcastLobby();
	}

	setReady(playerId, ready) {
		if (this.phase !== "lobby") return;
		const p = this.getPlayer(playerId);
		if (!p) return;
		const next = Boolean(ready);
		if (p.ready === next) return;
		p.ready = next;
		this.lastActivityAt = Date.now();
		this.pushSystemChat(`${p.nickname} is ${next ? "ready" : "not ready"}.`);
		this.broadcastLobby();
	}

	requestStart(playerId) {
		if (this.phase !== "lobby") return { error: "Match is not in the lobby." };
		if (playerId !== this.hostId) return { error: "Only the host can start the duel." };
		if (this.players.length < 2) return { error: "Waiting for a second player to join." };
		if (!this.players.every((p) => p.ready)) return { error: "Both players must be ready." };
		this.startMatch();
		return { ok: true };
	}

	requestRematch(playerId) {
		if (this.phase !== "ended") return;
		if (this.players.length < 2) return;
		const p = this.getPlayer(playerId);
		if (!p) return;
		if (p.rematchReady) return;
		p.rematchReady = true;
		this.lastActivityAt = Date.now();
		this.pushSystemChat(`${p.nickname} wants a rematch!`);
		this.broadcast({
			type: "rematch_status",
			readyIds: this.players.filter((pl) => pl.rematchReady).map((pl) => pl.id)
		});
		if (this.players.length === 2 && this.players.every((pl) => pl.rematchReady)) {
			this.startMatch();
		}
	}

	applyInput(playerId, payload) {
		if (this.phase !== "playing") return;
		const p = this.getPlayer(playerId);
		if (!p || p.hp <= 0) return;

		if (this.antiCheat) {
			const opponents = this.players.filter((pl) => pl.id !== playerId && pl.hp > 0);
			const check = this.antiCheat.inspectInput(p, payload, opponents);
			if (check.verdict.action === "warn") {
				p.send(JSON.stringify({
					type: "anti_cheat_warning",
					reason: check.verdict.reason,
					strikes: check.verdict.strikes
				}));
			} else if (check.verdict.action === "kick") {
				if (p.kick) p.kick(check.verdict.reason);
				this.removePlayer(playerId, "disconnect");
				return;
			}
			if (!check.allow) return;
		}

		let moveX = Number(payload.moveX);
		let moveY = Number(payload.moveY);
		if (!Number.isFinite(moveX)) moveX = 0;
		if (!Number.isFinite(moveY)) moveY = 0;
		moveX = Math.max(-1, Math.min(1, moveX));
		moveY = Math.max(-1, Math.min(1, moveY));
		const mag = Math.hypot(moveX, moveY);
		if (mag > 1) {
			moveX /= mag;
			moveY /= mag;
		}

		const aim = Number(payload.aim);
		const safeAim = Number.isFinite(aim) ? aim : p.aim;
		const seq = Number.isInteger(payload.seq) && payload.seq >= 0 ? payload.seq : p.input.seq;

		p.input = {
			moveX,
			moveY,
			aim: safeAim,
			firing: Boolean(payload.firing),
			seq
		};
		p.aim = safeAim;
		this.lastActivityAt = Date.now();
	}

	selectWeapon(playerId, weaponId) {
		if (this.phase !== "playing") return;
		const p = this.getPlayer(playerId);
		if (!p || p.hp <= 0) return;
		if (typeof weaponId !== "string" || !Object.prototype.hasOwnProperty.call(WEAPONS, weaponId)) return;
		if (this.antiCheat) {
			const check = this.antiCheat.inspectWeaponSwitch(p);
			if (check.verdict.action === "kick") {
				if (p.kick) p.kick(check.verdict.reason);
				this.removePlayer(playerId, "disconnect");
				return;
			}
			if (!check.allow) return;
		}
		if (p.activeWeapon !== weaponId) {
			p.activeWeapon = weaponId;
			p.fireCooldown = Math.min(p.fireCooldown, 0.12);
			this.emitEvent({ kind: "weapon_equip", playerId: p.id, weaponId });
		}
	}

	handleChat(playerId, rawText) {
		const p = this.getPlayer(playerId);
		if (!p) return { error: "Not in room." };
		const text = sanitizeChatText(rawText);
		if (!text) return { error: "Empty message." };

		const now = Date.now();
		p.chatTimestamps = p.chatTimestamps.filter((t) => now - t < CHAT_WINDOW_MS);
		if (p.chatTimestamps.length >= CHAT_MAX_PER_WINDOW) {
			return { error: "Slow down — sending messages too fast." };
		}
		p.chatTimestamps.push(now);
		this.lastActivityAt = now;

		const msg = {
			id: this.nextChatId++,
			system: false,
			playerId: p.id,
			slot: p.slot,
			nickname: p.nickname,
			text,
			ts: now
		};
		this.chatHistory.push(msg);
		if (this.chatHistory.length > MAX_CHAT_HISTORY) this.chatHistory.shift();
		this.broadcast({ type: "chat", msg });
		return { ok: true };
	}

	pushSystemChat(text) {
		const msg = {
			id: this.nextChatId++,
			system: true,
			playerId: null,
			slot: -1,
			nickname: "SYSTEM",
			text,
			ts: Date.now()
		};
		this.chatHistory.push(msg);
		if (this.chatHistory.length > MAX_CHAT_HISTORY) this.chatHistory.shift();
		this.broadcast({ type: "chat", msg });
	}

	startMatch() {
		this.stopLoop();
		this.phase = "playing";
		this.lastResult = null;
		this.tickCount = 0;
		this.elapsedSec = 0;
		this.bullets = [];
		this.events = [];
		this.lastSnapshotSeq = 0;

		for (const p of this.players) {
			const spawn = DUEL_SPAWNS[p.slot] || DUEL_SPAWNS[0];
			p.ready = false;
			p.rematchReady = false;
			p.x = spawn.x;
			p.y = spawn.y;
			p.aim = spawn.aim;
			p.walkDist = 0;
			p.hp = PLAYER_MAX_HP;
			p.maxHp = PLAYER_MAX_HP;
			p.damageDealt = 0;
			p.activeWeapon = "pistol";
			p.unlockedWeapons = [...WEAPON_ORDER];
			p.fireCooldown = 0.25;
			p.muzzleFlashTimer = 0;
			p.hurtFlash = 0;
			p.recoil = 0;
			p.spawnInvuln = SPAWN_INVULN_SEC;
			p.input = { moveX: 0, moveY: 0, aim: spawn.aim, firing: false, seq: p.input.seq };
		}

		this.lastActivityAt = Date.now();
		this.pushSystemChat("1v1 Duel started! Eliminate your opponent to win.");
		this.broadcast({
			type: "match_start",
			roomCode: this.code,
			players: this.serializeLobbyPlayers(),
			snapshot: this.buildSnapshot()
		});

		this.tickHandle = setInterval(() => {
			this.step(TICK_DT);
		}, Math.round(1000 / TICK_RATE));
	}

	stopLoop() {
		if (this.tickHandle !== null) {
			clearInterval(this.tickHandle);
			this.tickHandle = null;
		}
	}

	dispose() {
		this.stopLoop();
	}

	emitEvent(ev) {
		if (this.events.length < MAX_EVENTS_PER_SNAPSHOT) {
			this.events.push(ev);
		}
	}

	step(dt) {
		if (this.phase !== "playing") return;
		this.tickCount += 1;
		this.elapsedSec += dt;

		this.updatePlayers(dt);
		this.updateBullets(dt);

		// Authoritative winner check after all tick damage resolves.
		if (this.players.length >= 2) {
			const dead = this.players.filter((p) => p.hp <= 0);
			if (dead.length === this.players.length) {
				this.finishMatch(null, "draw");
				return;
			}
			if (dead.length === 1) {
				const winner = this.players.find((p) => p.hp > 0);
				this.finishMatch(winner, "eliminated");
				return;
			}
		}

		if (this.tickCount % SNAPSHOT_INTERVAL_TICKS === 0) {
			this.broadcast({ type: "snapshot", snapshot: this.buildSnapshot() });
		}
	}

	updatePlayers(dt) {
		for (const p of this.players) {
			if (p.hp <= 0) continue;
			p.fireCooldown = Math.max(0, p.fireCooldown - dt);
			p.muzzleFlashTimer = Math.max(0, p.muzzleFlashTimer - dt);
			p.hurtFlash = Math.max(0, p.hurtFlash - dt);
			p.recoil = Math.max(0, p.recoil - dt * 28);
			p.spawnInvuln = Math.max(0, p.spawnInvuln - dt);

			const dx = p.input.moveX * PLAYER_SPEED * dt;
			const dy = p.input.moveY * PLAYER_SPEED * dt;
			p.x += dx;
			p.y += dy;
			p.walkDist += Math.hypot(dx, dy);

			for (const obs of ARENA_OBSTACLES) {
				const res = resolveCircleRectCollision(p.x, p.y, PLAYER_RADIUS, obs);
				p.x = res.x;
				p.y = res.y;
			}
			const clamped = clampToArena(p.x, p.y, PLAYER_RADIUS);
			p.x = clamped.x;
			p.y = clamped.y;

			if (p.input.firing && p.fireCooldown <= 0) {
				this.fireWeapon(p);
			}
		}

		// Prevent players from stacking directly on top of one another.
		if (this.players.length === 2) {
			const a = this.players[0];
			const b = this.players[1];
			if (a.hp > 0 && b.hp > 0) {
				const dx = b.x - a.x;
				const dy = b.y - a.y;
				const minDist = PLAYER_RADIUS * 2;
				const dist = Math.hypot(dx, dy);
				if (dist < minDist) {
					const nx = dist > 0.01 ? dx / dist : 1;
					const ny = dist > 0.01 ? dy / dist : 0;
					const push = (minDist - dist) * 0.5;
					a.x -= nx * push;
					a.y -= ny * push;
					b.x += nx * push;
					b.y += ny * push;
					for (const p of [a, b]) {
						for (const obs of ARENA_OBSTACLES) {
							const res = resolveCircleRectCollision(p.x, p.y, PLAYER_RADIUS, obs);
							p.x = res.x;
							p.y = res.y;
						}
						const clamped = clampToArena(p.x, p.y, PLAYER_RADIUS);
						p.x = clamped.x;
						p.y = clamped.y;
					}
				}
			}
		}
	}

	fireWeapon(p) {
		const spec = WEAPONS[p.activeWeapon];
		p.fireCooldown = spec.fireInterval;
		const barrelDist = 20;
		const muzzleX = p.x + Math.cos(p.aim) * barrelDist;
		const muzzleY = p.y + Math.sin(p.aim) * barrelDist;

		for (let i = 0; i < spec.pellets; i++) {
			if (this.bullets.length >= MAX_BULLETS) this.bullets.shift();
			const spreadOffset =
				spec.pellets === 1
					? (this.rng() - 0.5) * spec.spreadRad
					: (i / (spec.pellets - 1) - 0.5) * spec.spreadRad + (this.rng() - 0.5) * 0.04;
			const angle = p.aim + spreadOffset;
			this.bullets.push({
				id: this.nextEntityId++,
				ownerId: p.id,
				weaponId: spec.id,
				x: muzzleX,
				y: muzzleY,
				vx: Math.cos(angle) * spec.projectileSpeed,
				vy: Math.sin(angle) * spec.projectileSpeed,
				pvpDamage: spec.pvpDamage,
				pvpSplashDamage: spec.pvpSplashDamage || 0,
				pierceLeft: spec.pierce,
				radius: spec.bulletRadius,
				color: spec.bulletColor,
				splashRadius: spec.splashRadius || 0,
				isPlasma: (spec.splashRadius || 0) > 0,
				life: 1.15,
				hitPlayerIds: new Set()
			});
		}

		p.recoil = spec.recoil;
		p.muzzleFlashTimer = spec.id === "plasma" ? 0.08 : 0.055;
		this.emitEvent({
			kind: "shoot",
			playerId: p.id,
			weaponId: spec.id,
			x: round1(muzzleX),
			y: round1(muzzleY),
			aim: round2(p.aim)
		});
	}

	detonateSplash(x, y, pvpSplashDamage, splashRadius, ownerId, primaryPlayerId) {
		this.emitEvent({
			kind: "shockwave",
			x: round1(x),
			y: round1(y),
			radius: splashRadius,
			color: "#38f8ff",
			life: 0.26
		});
		if (pvpSplashDamage > 0) {
			for (const pl of this.players) {
				if (pl.id === ownerId || pl.id === primaryPlayerId || pl.hp <= 0) continue;
				const dx = pl.x - x;
				const dy = pl.y - y;
				const dist = Math.hypot(dx, dy);
				if (dist <= splashRadius + PLAYER_RADIUS) {
					this.damagePlayer(pl, pvpSplashDamage, ownerId);
				}
			}
		}
	}

	updateBullets(dt) {
		for (let i = this.bullets.length - 1; i >= 0; i--) {
			const b = this.bullets[i];
			const stepDist = Math.hypot(b.vx * dt, b.vy * dt);
			const substeps = Math.max(1, Math.ceil(stepDist / 8));
			const subDt = dt / substeps;
			let alive = true;

			for (let s = 0; s < substeps && alive; s++) {
				b.x += b.vx * subDt;
				b.y += b.vy * subDt;

				if (b.x < 24 || b.x > ARENA_WIDTH - 24 || b.y < 24 || b.y > ARENA_HEIGHT - 24) {
					if (b.isPlasma && b.splashRadius > 0) {
						this.detonateSplash(b.x, b.y, b.pvpSplashDamage, b.splashRadius, b.ownerId, null);
					} else {
						this.emitEvent({ kind: "spark", x: round1(b.x), y: round1(b.y), color: "#94a3b8" });
					}
					alive = false;
					break;
				}

				for (const obs of ARENA_OBSTACLES) {
					if (pointHitsRect(b.x, b.y, b.radius, obs)) {
						if (b.isPlasma && b.splashRadius > 0) {
							this.detonateSplash(b.x, b.y, b.pvpSplashDamage, b.splashRadius, b.ownerId, null);
						} else {
							this.emitEvent({ kind: "spark", x: round1(b.x), y: round1(b.y), color: "#cbd5e1" });
						}
						alive = false;
						break;
					}
				}
				if (!alive) break;

				// Check opponent player hit (server-authoritative PvP).
				for (const pl of this.players) {
					if (pl.id === b.ownerId || pl.hp <= 0 || b.hitPlayerIds.has(pl.id)) continue;
					const dx = pl.x - b.x;
					const dy = pl.y - b.y;
					const r = PLAYER_RADIUS + b.radius;
					if (dx * dx + dy * dy <= r * r) {
						b.hitPlayerIds.add(pl.id);
						this.damagePlayer(pl, b.pvpDamage, b.ownerId);
						if (b.isPlasma && b.splashRadius > 0) {
							this.detonateSplash(b.x, b.y, b.pvpSplashDamage, b.splashRadius, b.ownerId, pl.id);
						}
						b.pierceLeft -= 1;
						if (b.pierceLeft <= 0) {
							alive = false;
							break;
						}
					}
				}
			}

			b.life -= dt;
			if (!alive || b.life <= 0) {
				if (alive && b.life <= 0 && b.isPlasma && b.splashRadius > 0) {
					this.detonateSplash(b.x, b.y, b.pvpSplashDamage, b.splashRadius, b.ownerId, null);
				}
				this.bullets.splice(i, 1);
			}
		}
	}

	damagePlayer(target, amount, attackerId = null) {
		if (target.hp <= 0 || target.spawnInvuln > 0) return false;
		const dmg = Math.max(1, Math.round(amount));
		target.hp = Math.max(0, target.hp - dmg);
		target.hurtFlash = 0.22;
		if (attackerId) {
			const attacker = this.getPlayer(attackerId);
			if (attacker) attacker.damageDealt += dmg;
		}
		this.emitEvent({
			kind: "player_hurt",
			targetId: target.id,
			amount: dmg,
			x: round1(target.x),
			y: round1(target.y)
		});
		return true;
	}

	finishMatch(winner, reason) {
		this.stopLoop();
		this.phase = "ended";
		this.lastActivityAt = Date.now();
		for (const p of this.players) {
			p.rematchReady = false;
			p.input.firing = false;
		}
		this.lastResult = {
			winnerId: winner ? winner.id : null,
			winnerName: winner ? winner.nickname : null,
			reason, // "eliminated" | "disconnect" | "draw"
			durationSec: Math.floor(this.elapsedSec),
			players: this.players.map((p) => ({
				id: p.id,
				slot: p.slot,
				nickname: p.nickname,
				hp: Math.round(p.hp),
				maxHp: p.maxHp,
				damageDealt: Math.round(p.damageDealt)
			}))
		};
		if (reason === "eliminated" && winner) {
			this.pushSystemChat(`${winner.nickname} won the 1v1 duel!`);
		} else if (reason === "draw") {
			this.pushSystemChat("Match ended in a draw!");
		}
		if (this.onMatchComplete) {
			for (const p of this.players) {
				if (!p.accountId) continue;
				const won = Boolean(winner && p.id === winner.id);
				const draw = !winner;
				this.onMatchComplete(p.accountId, {
					won,
					draw,
					kills: won && reason !== "draw" ? 1 : 0,
					deaths: !won && !draw ? 1 : 0,
					damageDealt: p.damageDealt
				});
			}
		}
		this.broadcast({
			type: "match_end",
			result: this.lastResult,
			snapshot: this.buildSnapshot()
		});
	}

	serializeLobbyPlayers() {
		return this.players.map((p) => ({
			id: p.id,
			slot: p.slot,
			nickname: p.nickname,
			ready: p.ready,
			isHost: p.id === this.hostId
		}));
	}

	broadcastLobby() {
		this.broadcast({
			type: "lobby",
			roomCode: this.code,
			phase: this.phase,
			hostId: this.hostId,
			players: this.serializeLobbyPlayers(),
			chat: this.chatHistory
		});
	}

	buildSnapshot() {
		const events = this.events;
		this.events = [];
		this.lastSnapshotSeq += 1;

		return {
			seq: this.lastSnapshotSeq,
			elapsedSec: Math.floor(this.elapsedSec),
			players: this.players.map((p) => ({
				id: p.id,
				slot: p.slot,
				nickname: p.nickname,
				skinColor: p.skinColor,
				x: round1(p.x),
				y: round1(p.y),
				aim: round2(p.aim),
				walkDist: round1(p.walkDist),
				hp: Math.round(p.hp),
				maxHp: p.maxHp,
				damageDealt: Math.round(p.damageDealt),
				activeWeapon: p.activeWeapon,
				unlockedWeapons: p.unlockedWeapons,
				hurtFlash: round2(p.hurtFlash),
				muzzleFlash: round2(p.muzzleFlashTimer),
				recoil: round1(p.recoil),
				invuln: p.spawnInvuln > 0 ? 1 : 0,
				inputSeq: p.input.seq
			})),
			bullets: this.bullets.map((b) => ({
				id: b.id,
				x: round1(b.x),
				y: round1(b.y),
				vx: Math.round(b.vx),
				vy: Math.round(b.vy),
				r: b.radius,
				c: b.color,
				pl: b.isPlasma ? 1 : 0
			})),
			events
		};
	}

	broadcast(message) {
		const raw = JSON.stringify(message);
		for (const p of this.players) {
			p.send(raw);
		}
	}
}

module.exports = {
	DuelRoom,
	TICK_RATE,
	TICK_DT
};
