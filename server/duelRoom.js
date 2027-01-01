"use strict";

const {
	ARENA_WIDTH,
	ARENA_HEIGHT,
	PLAYER_RADIUS,
	PLAYER_SPEED,
	PLAYER_MAX_HP,
	PLAYER_MAGNET_RADIUS,
	DUEL_SPAWNS,
	WEAPONS,
	ZOMBIE_SPECS,
	ARENA_OBSTACLES,
	getWaveConfig,
	pickZombieKind,
	resolveCircleRectCollision,
	pointHitsRect,
	clampToArena,
	sanitizeChatText
} = require("../shared/rules");

const TICK_RATE = 60;
const TICK_DT = 1 / TICK_RATE;
const SNAPSHOT_INTERVAL_TICKS = 3; // 20 Hz state snapshots
const SPAWN_INVULN_SEC = 1.5;
const ZOMBIE_HIT_INVULN_SEC = 0.45;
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
		this.wave = 1;
		this.waveZombiesToSpawn = 0;
		this.waveSpawnTimer = 1.15;
		this.waveClearDelay = 0;
		this.waveBanner = null;
		this.waveBannerTimer = 0;
		this.activeAttackTokens = 0;

		this.zombies = [];
		this.bullets = [];
		this.enemyProjectiles = [];
		this.acidPools = [];
		this.pickups = [];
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

	addPlayer(id, nickname, send) {
		if (this.isFull()) return { error: "Room is full (2/2 players)." };
		if (this.phase !== "lobby") return { error: "Match already in progress." };
		const usedSlots = new Set(this.players.map((p) => p.slot));
		const slot = usedSlots.has(0) ? 1 : 0;
		const spawn = DUEL_SPAWNS[slot];
		const player = {
			id,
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
			coins: 0,
			kills: 0,
			damageDealt: 0,
			activeWeapon: "pistol",
			unlockedWeapons: ["pistol"],
			fireCooldown: 0,
			muzzleFlashTimer: 0,
			hurtFlash: 0,
			recoil: 0,
			spawnInvuln: 0,
			zombieInvuln: 0,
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

	selectOrBuyWeapon(playerId, weaponId) {
		if (this.phase !== "playing") return;
		const p = this.getPlayer(playerId);
		if (!p || p.hp <= 0) return;
		if (typeof weaponId !== "string" || !Object.prototype.hasOwnProperty.call(WEAPONS, weaponId)) return;
		const spec = WEAPONS[weaponId];
		if (p.unlockedWeapons.includes(weaponId)) {
			if (p.activeWeapon !== weaponId) {
				p.activeWeapon = weaponId;
				p.fireCooldown = Math.min(p.fireCooldown, 0.12);
				this.emitEvent({ kind: "weapon_equip", playerId: p.id, weaponId });
			}
			return;
		}
		if (p.coins < spec.cost) return;
		p.coins -= spec.cost;
		p.unlockedWeapons = [...p.unlockedWeapons, weaponId];
		p.activeWeapon = weaponId;
		p.fireCooldown = Math.min(p.fireCooldown, 0.12);
		this.emitEvent({
			kind: "weapon_unlock",
			playerId: p.id,
			weaponId,
			x: round1(p.x),
			y: round1(p.y - 26),
			text: `${spec.name.toUpperCase()} UNLOCKED`,
			color: "#ffd166"
		});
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
		this.wave = 1;
		this.zombies = [];
		this.bullets = [];
		this.enemyProjectiles = [];
		this.acidPools = [];
		this.pickups = [];
		this.events = [];
		this.activeAttackTokens = 0;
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
			p.coins = 0;
			p.kills = 0;
			p.damageDealt = 0;
			p.activeWeapon = "pistol";
			p.unlockedWeapons = ["pistol"];
			p.fireCooldown = 0.25;
			p.muzzleFlashTimer = 0;
			p.hurtFlash = 0;
			p.recoil = 0;
			p.spawnInvuln = SPAWN_INVULN_SEC;
			p.zombieInvuln = 0;
			p.input = { moveX: 0, moveY: 0, aim: spawn.aim, firing: false, seq: p.input.seq };
		}

		this.startWave(1);
		this.lastActivityAt = Date.now();
		this.pushSystemChat("Duel started! Last survivor standing wins.");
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

	startWave(waveNum) {
		this.wave = waveNum;
		const cfg = getWaveConfig(waveNum);
		this.waveZombiesToSpawn = cfg.totalZombies;
		this.waveSpawnTimer = waveNum === 1 ? 1.25 : 0.85;
		this.waveClearDelay = 0;
		const introHint =
			waveNum === 2 ? " · RUNNERS" :
			waveNum === 3 ? " · ACID SPITTERS" :
			waveNum === 4 ? " · BRUTES" :
			waveNum === 5 ? " · BOOMERS" : "";
		this.waveBanner = `WAVE ${waveNum}${introHint}`;
		this.waveBannerTimer = 2.5;
		this.emitEvent({ kind: "wave_start", wave: waveNum, banner: this.waveBanner });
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

		if (this.waveBannerTimer > 0) {
			this.waveBannerTimer -= dt;
			if (this.waveBannerTimer <= 0) this.waveBanner = null;
		}

		this.updatePlayers(dt);
		this.updateBullets(dt);
		this.updateWaveSpawner(dt);
		this.updateZombies(dt);
		this.updateEnemyProjectiles(dt);
		this.updateAcidPools(dt);
		this.updatePickups(dt);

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
			p.zombieInvuln = Math.max(0, p.zombieInvuln - dt);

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
				damage: spec.damage,
				pvpDamage: spec.pvpDamage,
				pvpSplashDamage: spec.pvpSplashDamage || 0,
				pierceLeft: spec.pierce,
				knockback: spec.knockback,
				radius: spec.bulletRadius,
				color: spec.bulletColor,
				splashRadius: spec.splashRadius || 0,
				isPlasma: (spec.splashRadius || 0) > 0,
				life: 1.15,
				hitZombieIds: new Set(),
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

	detonateSplash(x, y, baseDamage, pvpSplashDamage, splashRadius, ownerId, primaryZombieId, primaryPlayerId) {
		this.emitEvent({
			kind: "shockwave",
			x: round1(x),
			y: round1(y),
			radius: splashRadius,
			color: "#38f8ff",
			life: 0.26
		});
		const splashZombieDmg = Math.round(baseDamage * 0.65);
		for (const z of this.zombies) {
			if (z.id === primaryZombieId || z.aiState === "ko") continue;
			const dx = z.x - x;
			const dy = z.y - y;
			const dist = Math.hypot(dx, dy);
			if (dist <= splashRadius + z.radius) {
				const push = dist > 1 ? 190 / dist : 1;
				this.damageZombie(z, splashZombieDmg, dx * push, dy * push, ownerId);
			}
		}
		if (pvpSplashDamage > 0) {
			for (const pl of this.players) {
				if (pl.id === ownerId || pl.id === primaryPlayerId || pl.hp <= 0) continue;
				const dx = pl.x - x;
				const dy = pl.y - y;
				const dist = Math.hypot(dx, dy);
				if (dist <= splashRadius + PLAYER_RADIUS) {
					this.damagePlayer(pl, pvpSplashDamage, "pvp", ownerId);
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
						this.detonateSplash(b.x, b.y, b.damage, b.pvpSplashDamage, b.splashRadius, b.ownerId, -1, null);
					} else {
						this.emitEvent({ kind: "spark", x: round1(b.x), y: round1(b.y), color: "#94a3b8" });
					}
					alive = false;
					break;
				}

				for (const obs of ARENA_OBSTACLES) {
					if (pointHitsRect(b.x, b.y, b.radius, obs)) {
						if (b.isPlasma && b.splashRadius > 0) {
							this.detonateSplash(b.x, b.y, b.damage, b.pvpSplashDamage, b.splashRadius, b.ownerId, -1, null);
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
						this.damagePlayer(pl, b.pvpDamage, "pvp", b.ownerId);
						if (b.isPlasma && b.splashRadius > 0) {
							this.detonateSplash(b.x, b.y, b.damage, b.pvpSplashDamage, b.splashRadius, b.ownerId, -1, pl.id);
						}
						b.pierceLeft -= 1;
						if (b.pierceLeft <= 0) {
							alive = false;
							break;
						}
					}
				}
				if (!alive) break;

				// Check zombie hits.
				for (const z of this.zombies) {
					if (z.aiState === "ko" || b.hitZombieIds.has(z.id)) continue;
					const dx = z.x - b.x;
					const dy = z.y - b.y;
					const r = z.radius + b.radius;
					if (dx * dx + dy * dy <= r * r) {
						b.hitZombieIds.add(z.id);
						const dirLen = Math.hypot(b.vx, b.vy) || 1;
						this.damageZombie(
							z,
							b.damage,
							(b.vx / dirLen) * b.knockback,
							(b.vy / dirLen) * b.knockback,
							b.ownerId
						);
						if (b.isPlasma && b.splashRadius > 0) {
							this.detonateSplash(b.x, b.y, b.damage, b.pvpSplashDamage, b.splashRadius, b.ownerId, z.id, null);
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
					this.detonateSplash(b.x, b.y, b.damage, b.pvpSplashDamage, b.splashRadius, b.ownerId, -1, null);
				}
				this.bullets.splice(i, 1);
			}
		}
	}

	damagePlayer(target, amount, source, attackerId = null) {
		if (target.hp <= 0 || target.spawnInvuln > 0) return false;
		if (source === "zombie" && target.zombieInvuln > 0) return false;
		const dmg = Math.max(1, Math.round(amount));
		target.hp = Math.max(0, target.hp - dmg);
		target.hurtFlash = 0.22;
		if (source === "zombie") {
			target.zombieInvuln = ZOMBIE_HIT_INVULN_SEC;
		}
		if (attackerId) {
			const attacker = this.getPlayer(attackerId);
			if (attacker) attacker.damageDealt += dmg;
		}
		this.emitEvent({
			kind: "player_hurt",
			targetId: target.id,
			amount: dmg,
			source,
			x: round1(target.x),
			y: round1(target.y)
		});
		return true;
	}

	damageZombie(z, amount, kbX, kbY, attackerId = null) {
		if (z.aiState === "ko") return;
		const spec = ZOMBIE_SPECS[z.kind];
		z.hp -= amount;
		z.hitFlash = 0.065;
		const kbFactor = 1 - spec.knockbackResist;
		z.kbVx += kbX * kbFactor;
		z.kbVy += kbY * kbFactor;
		this.emitEvent({
			kind: "zombie_hit",
			x: round1(z.x),
			y: round1(z.y),
			color: z.kind === "spitter" ? "#84cc16" : "#b91c1c"
		});

		if (z.hp <= 0 && !z.dying) {
			z.dying = true;
			if (z.hasToken) {
				z.hasToken = false;
				this.activeAttackTokens = Math.max(0, this.activeAttackTokens - 1);
			}
			if (z.kind === "exploder" && z.aiState !== "windup") {
				this.triggerExploderBlast(z);
			}
			z.aiState = "ko";
			z.aiTimer = 0.34;
			z.koRot = (this.rng() < 0.5 ? -1 : 1) * (0.9 + this.rng() * 0.6);

			if (attackerId) {
				const attacker = this.getPlayer(attackerId);
				if (attacker) attacker.kills += 1;
			}

			this.emitEvent({
				kind: "zombie_kill",
				zombieKind: z.kind,
				x: round1(z.x),
				y: round1(z.y)
			});

			const coinVal =
				spec.coinDropMin + Math.floor(this.rng() * (spec.coinDropMax - spec.coinDropMin + 1));
			const coinCount = coinVal >= 8 ? 3 : coinVal >= 5 ? 2 : 1;
			const perCoin = Math.max(1, Math.round(coinVal / coinCount));
			for (let i = 0; i < coinCount; i++) {
				const a = this.rng() * Math.PI * 2;
				const spd = 45 + this.rng() * 55;
				this.pickups.push({
					id: this.nextEntityId++,
					x: z.x,
					y: z.y,
					vx: Math.cos(a) * spd,
					vy: Math.sin(a) * spd,
					kind: "coin",
					value: perCoin,
					life: 18,
					bobPhase: this.rng() * Math.PI * 2
				});
			}

			if (this.rng() < 0.065) {
				this.pickups.push({
					id: this.nextEntityId++,
					x: z.x,
					y: z.y,
					vx: (this.rng() - 0.5) * 40,
					vy: (this.rng() - 0.5) * 40,
					kind: "medkit",
					value: 25,
					life: 20,
					bobPhase: this.rng() * Math.PI * 2
				});
			}
		}
	}

	triggerExploderBlast(z) {
		if (z.exploded) return;
		z.exploded = true;
		const blastRadius = 96;
		this.emitEvent({ kind: "explosion", x: round1(z.x), y: round1(z.y), radius: blastRadius });

		for (const pl of this.players) {
			if (pl.hp <= 0) continue;
			const dx = pl.x - z.x;
			const dy = pl.y - z.y;
			if (dx * dx + dy * dy <= 112 * 112) {
				this.damagePlayer(pl, ZOMBIE_SPECS.exploder.damage, "zombie", null);
			}
		}
		for (const other of this.zombies) {
			if (other.id === z.id || other.aiState === "ko") continue;
			const dx = other.x - z.x;
			const dy = other.y - z.y;
			const dist = Math.hypot(dx, dy);
			if (dist <= blastRadius + other.radius) {
				const push = dist > 1 ? 260 / dist : 1;
				this.damageZombie(other, 55, dx * push, dy * push, null);
			}
		}
	}

	findNearestLivingPlayer(x, y) {
		let best = null;
		let bestDistSq = Infinity;
		for (const p of this.players) {
			if (p.hp <= 0) continue;
			const dx = p.x - x;
			const dy = p.y - y;
			const dSq = dx * dx + dy * dy;
			if (dSq < bestDistSq) {
				bestDistSq = dSq;
				best = p;
			}
		}
		return best;
	}

	spawnZombie() {
		const cfg = getWaveConfig(this.wave);
		const kind = pickZombieKind(cfg.weights, this.rng());
		const spec = ZOMBIE_SPECS[kind];
		let sx = 64;
		let sy = 64;
		for (let tries = 0; tries < 12; tries++) {
			const edge = Math.floor(this.rng() * 4);
			if (edge === 0) {
				sx = 60 + this.rng() * (ARENA_WIDTH - 120);
				sy = 54;
			} else if (edge === 1) {
				sx = 60 + this.rng() * (ARENA_WIDTH - 120);
				sy = ARENA_HEIGHT - 54;
			} else if (edge === 2) {
				sx = 54;
				sy = 60 + this.rng() * (ARENA_HEIGHT - 120);
			} else {
				sx = ARENA_WIDTH - 54;
				sy = 60 + this.rng() * (ARENA_HEIGHT - 120);
			}
			const farFromAll = this.players.every((p) => {
				const dx = sx - p.x;
				const dy = sy - p.y;
				return dx * dx + dy * dy >= 260 * 260;
			});
			if (farFromAll) break;
		}
		const maxHp = Math.round(spec.hp * cfg.hpMultiplier);
		const target = this.findNearestLivingPlayer(sx, sy);
		this.zombies.push({
			id: this.nextEntityId++,
			kind,
			x: sx,
			y: sy,
			vx: 0,
			vy: 0,
			kbVx: 0,
			kbVy: 0,
			hp: maxHp,
			maxHp,
			speed: spec.speed * cfg.speedMultiplier,
			radius: spec.radius,
			damage: spec.damage,
			facing: target ? Math.atan2(target.y - sy, target.x - sx) : 0,
			walkDist: this.rng() * 60,
			hitFlash: 0,
			attackCooldown: 0.4 + this.rng() * 0.4,
			aiState: "move",
			aiTimer: 0,
			aiDuration: 0,
			hasToken: false,
			flankDir: this.rng() < 0.5 ? -1 : 1,
			chargeDirX: 1,
			chargeDirY: 0,
			targetX: target ? target.x : ARENA_WIDTH / 2,
			targetY: target ? target.y : ARENA_HEIGHT / 2,
			koRot: 0,
			dying: false,
			exploded: false
		});
	}

	updateWaveSpawner(dt) {
		const cfg = getWaveConfig(this.wave);
		const livingZombies = this.zombies.filter((z) => z.aiState !== "ko").length;
		if (this.waveZombiesToSpawn > 0) {
			this.waveSpawnTimer -= dt;
			if (this.waveSpawnTimer <= 0 && livingZombies < cfg.maxConcurrent) {
				this.spawnZombie();
				this.waveZombiesToSpawn -= 1;
				this.waveSpawnTimer = cfg.spawnInterval * (0.85 + this.rng() * 0.3);
			}
		} else if (livingZombies === 0) {
			this.waveClearDelay += dt;
			if (this.waveClearDelay >= 1.8) {
				this.startWave(this.wave + 1);
			}
		}
	}

	updateZombies(dt) {
		for (let i = this.zombies.length - 1; i >= 0; i--) {
			const z = this.zombies[i];
			z.hitFlash = Math.max(0, z.hitFlash - dt);
			z.attackCooldown = Math.max(0, z.attackCooldown - dt);

			if (z.aiState === "ko") {
				z.x += z.kbVx * dt;
				z.y += z.kbVy * dt;
				z.kbVx *= Math.exp(-8 * dt);
				z.kbVy *= Math.exp(-8 * dt);
				z.aiTimer -= dt;
				if (z.aiTimer <= 0) this.zombies.splice(i, 1);
				continue;
			}

			const target = this.findNearestLivingPlayer(z.x, z.y);
			if (!target) continue;

			const toPx = target.x - z.x;
			const toPy = target.y - z.y;
			const dist = Math.hypot(toPx, toPy) || 1;
			const nx = toPx / dist;
			const ny = toPy / dist;
			const spec = ZOMBIE_SPECS[z.kind];
			let desiredVx = 0;
			let desiredVy = 0;

			if (spec.policy === "chase") {
				const sway = Math.sin(z.walkDist * 0.11 + z.id) * 0.16;
				const angle = Math.atan2(ny, nx) + sway;
				desiredVx = Math.cos(angle) * z.speed;
				desiredVy = Math.sin(angle) * z.speed;
				z.facing = angle;
			} else if (spec.policy === "flank") {
				const flankFactor = dist > 95 && dist < 310 ? 0.55 * z.flankDir : 0;
				const fx = nx - ny * flankFactor;
				const fy = ny + nx * flankFactor;
				const flen = Math.hypot(fx, fy) || 1;
				desiredVx = (fx / flen) * z.speed;
				desiredVy = (fy / flen) * z.speed;
				z.facing = Math.atan2(desiredVy, desiredVx);
			} else if (spec.policy === "kite") {
				z.facing = Math.atan2(ny, nx);
				if (z.aiState === "windup") {
					z.aiTimer -= dt;
					if (z.aiTimer <= 0) {
						this.launchSpitterAcid(z);
						z.aiState = "move";
						z.attackCooldown = 2.6;
						if (z.hasToken) {
							z.hasToken = false;
							this.activeAttackTokens = Math.max(0, this.activeAttackTokens - 1);
						}
					}
				} else {
					if (dist < 165) {
						desiredVx = -nx * z.speed * 0.85;
						desiredVy = -ny * z.speed * 0.85;
					} else if (dist > 265) {
						desiredVx = nx * z.speed;
						desiredVy = ny * z.speed;
					} else {
						desiredVx = -ny * z.speed * 0.65 * z.flankDir;
						desiredVy = nx * z.speed * 0.65 * z.flankDir;
					}
					if (dist <= 310 && z.attackCooldown <= 0 && this.activeAttackTokens < 3) {
						z.aiState = "windup";
						z.aiDuration = 0.58;
						z.aiTimer = 0.58;
						z.targetX = target.x;
						z.targetY = target.y;
						z.hasToken = true;
						this.activeAttackTokens += 1;
						this.emitEvent({ kind: "telegraph", sound: "spit" });
					}
				}
			} else if (spec.policy === "charge") {
				if (z.aiState === "windup") {
					z.aiTimer -= dt;
					z.facing = Math.atan2(z.chargeDirY, z.chargeDirX);
					if (z.aiTimer <= 0) {
						z.aiState = "active";
						z.aiDuration = 0.55;
						z.aiTimer = 0.55;
					}
				} else if (z.aiState === "active") {
					desiredVx = z.chargeDirX * z.speed * 4.1;
					desiredVy = z.chargeDirY * z.speed * 4.1;
					z.aiTimer -= dt;
					if (z.aiTimer <= 0) {
						z.aiState = "move";
						z.attackCooldown = 2.4;
						if (z.hasToken) {
							z.hasToken = false;
							this.activeAttackTokens = Math.max(0, this.activeAttackTokens - 1);
						}
					}
				} else {
					desiredVx = nx * z.speed;
					desiredVy = ny * z.speed;
					z.facing = Math.atan2(ny, nx);
					if (dist <= 270 && dist >= 70 && z.attackCooldown <= 0 && this.activeAttackTokens < 3) {
						z.aiState = "windup";
						z.aiDuration = 0.55;
						z.aiTimer = 0.55;
						z.chargeDirX = nx;
						z.chargeDirY = ny;
						z.hasToken = true;
						this.activeAttackTokens += 1;
						this.emitEvent({ kind: "telegraph", sound: "charge" });
					}
				}
			} else if (spec.policy === "detonate") {
				z.facing = Math.atan2(ny, nx);
				if (z.aiState === "windup") {
					desiredVx = nx * z.speed * 0.25;
					desiredVy = ny * z.speed * 0.25;
					z.aiTimer -= dt;
					if (z.aiTimer <= 0) {
						if (z.hasToken) {
							z.hasToken = false;
							this.activeAttackTokens = Math.max(0, this.activeAttackTokens - 1);
						}
						this.triggerExploderBlast(z);
						z.aiState = "ko";
						z.aiTimer = 0.1;
						continue;
					}
				} else {
					desiredVx = nx * z.speed;
					desiredVy = ny * z.speed;
					if (dist <= 72) {
						z.aiState = "windup";
						z.aiDuration = 0.55;
						z.aiTimer = 0.55;
						this.emitEvent({ kind: "telegraph", sound: "detonate" });
					}
				}
			}

			let sepX = 0;
			let sepY = 0;
			for (let j = 0; j < this.zombies.length; j++) {
				if (i === j) continue;
				const other = this.zombies[j];
				if (other.aiState === "ko") continue;
				const sx = z.x - other.x;
				const sy = z.y - other.y;
				const minSep = z.radius + other.radius + 2;
				const dSq = sx * sx + sy * sy;
				if (dSq > 0.01 && dSq < minSep * minSep) {
					const d = Math.sqrt(dSq);
					const push = (minSep - d) / minSep;
					sepX += (sx / d) * push * 90;
					sepY += (sy / d) * push * 90;
				}
			}

			z.vx = desiredVx + sepX + z.kbVx;
			z.vy = desiredVy + sepY + z.kbVy;
			z.kbVx *= Math.exp(-9 * dt);
			z.kbVy *= Math.exp(-9 * dt);
			const stepX = z.vx * dt;
			const stepY = z.vy * dt;
			z.x += stepX;
			z.y += stepY;
			z.walkDist += Math.hypot(stepX, stepY);

			for (const obs of ARENA_OBSTACLES) {
				const res = resolveCircleRectCollision(z.x, z.y, z.radius, obs);
				if (res.collided && z.kind === "brute" && z.aiState === "active") {
					z.aiTimer = 0;
					this.emitEvent({ kind: "spark", x: round1(z.x), y: round1(z.y), color: "#94a3b8" });
				}
				z.x = res.x;
				z.y = res.y;
			}
			const clamped = clampToArena(z.x, z.y, z.radius);
			z.x = clamped.x;
			z.y = clamped.y;

			if (z.kind !== "exploder" && z.attackCooldown <= 0) {
				for (const pl of this.players) {
					if (pl.hp <= 0) continue;
					const pdx = pl.x - z.x;
					const pdy = pl.y - z.y;
					const hitDist = z.radius + PLAYER_RADIUS - 2;
					if (pdx * pdx + pdy * pdy <= hitDist * hitDist) {
						z.attackCooldown = 0.72;
						const away = Math.hypot(z.x - pl.x, z.y - pl.y) || 1;
						z.kbVx += ((z.x - pl.x) / away) * 360;
						z.kbVy += ((z.y - pl.y) / away) * 360;
						this.damagePlayer(pl, z.damage, "zombie", null);
						break;
					}
				}
			}
		}
	}

	launchSpitterAcid(z) {
		const dx = z.targetX - z.x;
		const dy = z.targetY - z.y;
		const travelTime = Math.min(1.2, Math.max(0.28, (Math.hypot(dx, dy) || 1) / 290));
		this.enemyProjectiles.push({
			x: z.x,
			y: z.y,
			vx: dx / travelTime,
			vy: dy / travelTime,
			targetX: z.targetX,
			targetY: z.targetY,
			life: travelTime,
			damage: ZOMBIE_SPECS.spitter.damage
		});
	}

	updateEnemyProjectiles(dt) {
		for (let i = this.enemyProjectiles.length - 1; i >= 0; i--) {
			const ep = this.enemyProjectiles[i];
			ep.x += ep.vx * dt;
			ep.y += ep.vy * dt;
			ep.life -= dt;

			let hitAny = false;
			for (const pl of this.players) {
				if (pl.hp <= 0) continue;
				const pdx = pl.x - ep.x;
				const pdy = pl.y - ep.y;
				if (pdx * pdx + pdy * pdy <= 529) {
					hitAny = true;
					this.damagePlayer(pl, ep.damage, "zombie", null);
					break;
				}
			}

			if (hitAny || ep.life <= 0) {
				this.acidPools.push({
					x: ep.x,
					y: ep.y,
					radius: 34,
					life: 3.6,
					maxLife: 3.6,
					tickTimer: 0.15
				});
				this.emitEvent({ kind: "spark", x: round1(ep.x), y: round1(ep.y), color: "#84cc16" });
				this.enemyProjectiles.splice(i, 1);
			}
		}
	}

	updateAcidPools(dt) {
		for (let i = this.acidPools.length - 1; i >= 0; i--) {
			const pool = this.acidPools[i];
			pool.life -= dt;
			pool.tickTimer -= dt;
			if (pool.life <= 0) {
				this.acidPools.splice(i, 1);
				continue;
			}
			if (pool.tickTimer <= 0) {
				let ticked = false;
				for (const pl of this.players) {
					if (pl.hp <= 0) continue;
					const dx = pl.x - pool.x;
					const dy = pl.y - pool.y;
					if (dx * dx + dy * dy <= (pool.radius + PLAYER_RADIUS - 4) ** 2) {
						this.damagePlayer(pl, 7, "zombie", null);
						ticked = true;
					}
				}
				if (ticked) pool.tickTimer = 0.55;
			}
		}
	}

	updatePickups(dt) {
		for (let i = this.pickups.length - 1; i >= 0; i--) {
			const pk = this.pickups[i];
			pk.life -= dt;
			pk.bobPhase += dt * 6;
			if (pk.life <= 0) {
				this.pickups.splice(i, 1);
				continue;
			}
			pk.x += pk.vx * dt;
			pk.y += pk.vy * dt;
			pk.vx *= Math.exp(-6 * dt);
			pk.vy *= Math.exp(-6 * dt);

			const collector = this.findNearestLivingPlayer(pk.x, pk.y);
			if (!collector) continue;
			const dx = collector.x - pk.x;
			const dy = collector.y - pk.y;
			const dist = Math.hypot(dx, dy) || 1;
			if (dist < PLAYER_MAGNET_RADIUS) {
				const pull = 340 * (1 - dist / PLAYER_MAGNET_RADIUS) + 140;
				pk.x += (dx / dist) * pull * dt;
				pk.y += (dy / dist) * pull * dt;
			}
			if (dist <= 30) {
				if (pk.kind === "coin") {
					collector.coins += pk.value;
					this.emitEvent({
						kind: "pickup",
						pickupKind: "coin",
						playerId: collector.id,
						x: round1(pk.x),
						y: round1(pk.y - 10),
						text: `+${pk.value}`,
						color: "#ffd166"
					});
				} else if (pk.kind === "medkit") {
					const prev = collector.hp;
					collector.hp = Math.min(collector.maxHp, collector.hp + pk.value);
					const gained = Math.round(collector.hp - prev);
					this.emitEvent({
						kind: "pickup",
						pickupKind: "medkit",
						playerId: collector.id,
						x: round1(pk.x),
						y: round1(pk.y - 12),
						text: gained > 0 ? `+${gained} HP` : "FULL HP",
						color: "#4ade80"
					});
				}
				this.pickups.splice(i, 1);
			}
		}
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
			wave: this.wave,
			durationSec: Math.floor(this.elapsedSec),
			players: this.players.map((p) => ({
				id: p.id,
				slot: p.slot,
				nickname: p.nickname,
				hp: Math.round(p.hp),
				maxHp: p.maxHp,
				kills: p.kills,
				damageDealt: Math.round(p.damageDealt),
				coins: p.coins
			}))
		};
		if (reason === "eliminated" && winner) {
			this.pushSystemChat(`${winner.nickname} won the duel!`);
		} else if (reason === "draw") {
			this.pushSystemChat("Match ended in a draw!");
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
		const livingZombies = this.zombies.filter((z) => z.aiState !== "ko").length;
		const events = this.events;
		this.events = [];
		this.lastSnapshotSeq += 1;

		return {
			seq: this.lastSnapshotSeq,
			wave: this.wave,
			elapsedSec: Math.floor(this.elapsedSec),
			zombiesRemaining: livingZombies + this.waveZombiesToSpawn,
			waveBanner: this.waveBanner,
			players: this.players.map((p) => ({
				id: p.id,
				slot: p.slot,
				nickname: p.nickname,
				x: round1(p.x),
				y: round1(p.y),
				aim: round2(p.aim),
				walkDist: round1(p.walkDist),
				hp: Math.round(p.hp),
				maxHp: p.maxHp,
				coins: p.coins,
				kills: p.kills,
				damageDealt: Math.round(p.damageDealt),
				activeWeapon: p.activeWeapon,
				unlockedWeapons: p.unlockedWeapons,
				hurtFlash: round2(p.hurtFlash),
				muzzleFlash: round2(p.muzzleFlashTimer),
				recoil: round1(p.recoil),
				invuln: p.spawnInvuln > 0 ? 1 : 0,
				inputSeq: p.input.seq
			})),
			zombies: this.zombies.map((z) => ({
				id: z.id,
				kind: z.kind,
				x: round1(z.x),
				y: round1(z.y),
				facing: round2(z.facing),
				walkDist: round1(z.walkDist),
				hp: Math.max(0, Math.round(z.hp)),
				maxHp: z.maxHp,
				radius: z.radius,
				aiState: z.aiState,
				aiTimer: round2(z.aiTimer),
				aiDuration: round2(z.aiDuration),
				targetX: round1(z.targetX),
				targetY: round1(z.targetY),
				chargeDirX: round2(z.chargeDirX),
				chargeDirY: round2(z.chargeDirY),
				hitFlash: round2(z.hitFlash),
				koRot: round2(z.koRot)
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
			enemyProjectiles: this.enemyProjectiles.map((ep) => ({
				x: round1(ep.x),
				y: round1(ep.y),
				tx: round1(ep.targetX),
				ty: round1(ep.targetY)
			})),
			acidPools: this.acidPools.map((ap) => ({
				x: round1(ap.x),
				y: round1(ap.y),
				r: ap.radius,
				life: round2(ap.life)
			})),
			pickups: this.pickups.map((pk) => ({
				id: pk.id,
				kind: pk.kind,
				x: round1(pk.x),
				y: round1(pk.y),
				bob: round2(pk.bobPhase)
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
