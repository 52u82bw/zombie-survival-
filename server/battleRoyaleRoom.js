"use strict";

const {
	BR_ARENA_WIDTH,
	BR_ARENA_HEIGHT,
	BR_MAX_PLAYERS,
	BR_OBSTACLES,
	PLAYER_RADIUS,
	PLAYER_SPEED,
	PLAYER_MAX_HP,
	WEAPON_ORDER,
	WEAPONS,
	SKINS,
	generateBrSpawns,
	resolveCircleRectCollision,
	pointHitsRect,
	clampToArena
} = require("../shared/rules");

const TICK_RATE = 60;
const TICK_DT = 1 / TICK_RATE;
const SNAPSHOT_INTERVAL_TICKS = 3; // 20 Hz snapshots
const SPAWN_INVULN_SEC = 2.0;
const AOI_RADIUS = 950;
const AOI_RADIUS_SQ = AOI_RADIUS * AOI_RADIUS;
const MAX_AOI_PLAYERS = 32;
const MAX_AOI_BULLETS = 80;
const MAX_AOI_EVENTS = 28;
const MAX_BULLETS = 400;
const GRID_CELL = 400;

function round1(n) {
	return Math.round(n * 10) / 10;
}

function round2(n) {
	return Math.round(n * 100) / 100;
}

function cellKey(cx, cy) {
	return `${cx},${cy}`;
}

class BattleRoyaleRoom {
	constructor(matchId, entries, options = {}) {
		this.matchId = matchId;
		this.onEmpty = options.onEmpty || null;
		this.onMatchComplete = options.onMatchComplete || null;
		this.antiCheat = options.antiCheat || null;
		this.rng = typeof options.rng === "function" ? options.rng : Math.random;

		this.phase = "playing"; // "playing" | "ended"
		this.tickHandle = null;
		this.tickCount = 0;
		this.elapsedSec = 0;
		this.lastSnapshotSeq = 0;
		this.nextEntityId = 1;

		this.zone = {
			cx: BR_ARENA_WIDTH / 2,
			cy: BR_ARENA_HEIGHT / 2,
			r: 2250,
			minR: 120,
			shrinkRate: 11.5, // ~3 min to reach final circle
			phase: 1,
			damageTick: 0
		};

		this.players = [];
		this.playerById = new Map();
		this.bullets = [];
		this.events = []; // { x, y, ... }
		this.radarBlips = []; // { x, y, ttl }
		this.spatialGrid = new Map();
		this.eliminationOrder = [];
		this.lastResult = null;
		this.totalPlayers = Math.min(BR_MAX_PLAYERS, entries.length);

		const spawns = generateBrSpawns(this.totalPlayers, BR_OBSTACLES);
		for (let i = 0; i < this.totalPlayers; i++) {
			const entry = entries[i];
			const sp = spawns[i % spawns.length];
			const skinDef = SKINS[entry.skinId] || SKINS.skin_teal;
			const player = {
				id: entry.id,
				accountId: entry.accountId || null,
				nickname: entry.nickname,
				skinId: skinDef.id,
				skinColor: skinDef.color,
				send: entry.send,
				kick: entry.kick || null,
				connected: true,
				x: sp.x,
				y: sp.y,
				aim: sp.aim,
				walkDist: 0,
				hp: PLAYER_MAX_HP,
				maxHp: PLAYER_MAX_HP,
				alive: true,
				placement: 0,
				kills: 0,
				damageDealt: 0,
				activeWeapon: "pistol",
				unlockedWeapons: [...WEAPON_ORDER],
				fireCooldown: 0.3,
				muzzleFlashTimer: 0,
				hurtFlash: 0,
				recoil: 0,
				spawnInvuln: SPAWN_INVULN_SEC,
				input: { moveX: 0, moveY: 0, aim: sp.aim, firing: false, seq: 0 }
			};
			this.players.push(player);
			this.playerById.set(player.id, player);
		}
	}

	start() {
		this.rebuildSpatialGrid();
		for (const p of this.players) {
			if (!p.connected) continue;
			p.send(JSON.stringify({
				type: "br_start",
				matchId: this.matchId,
				arenaW: BR_ARENA_WIDTH,
				arenaH: BR_ARENA_HEIGHT,
				totalPlayers: this.totalPlayers,
				snapshot: this.buildSnapshotFor(p)
			}));
		}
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
		if (this.antiCheat) {
			for (const p of this.players) this.antiCheat.remove(p.id);
		}
	}

	getPlayer(playerId) {
		return this.playerById.get(playerId) || null;
	}

	getAlivePlayers() {
		return this.players.filter((p) => p.alive && p.connected);
	}

	applyInput(playerId, payload) {
		if (this.phase !== "playing") return;
		const p = this.getPlayer(playerId);
		if (!p || !p.alive || !p.connected) return;

		if (this.antiCheat) {
			const nearby = this.queryNearbyPlayers(p.x, p.y, 650, p.id);
			const check = this.antiCheat.inspectInput(p, payload, nearby);
			if (check.verdict.action === "warn") {
				this.sendTo(p, {
					type: "anti_cheat_warning",
					reason: check.verdict.reason,
					strikes: check.verdict.strikes
				});
			} else if (check.verdict.action === "kick") {
				this.kickPlayer(p, check.verdict.reason);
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
		const mag = Math.hypot(moveX, mySafe(moveY));
		moveY = mySafe(moveY);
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
	}

	selectWeapon(playerId, weaponId) {
		if (this.phase !== "playing") return;
		const p = this.getPlayer(playerId);
		if (!p || !p.alive || !p.connected) return;
		if (typeof weaponId !== "string" || !Object.prototype.hasOwnProperty.call(WEAPONS, weaponId)) return;
		if (this.antiCheat) {
			const check = this.antiCheat.inspectWeaponSwitch(p);
			if (check.verdict.action === "kick") {
				this.kickPlayer(p, check.verdict.reason);
				return;
			}
			if (!check.allow) return;
		}
		if (p.activeWeapon !== weaponId) {
			p.activeWeapon = weaponId;
			p.fireCooldown = Math.min(p.fireCooldown, 0.12);
			this.emitEvent({ kind: "weapon_equip", playerId: p.id, weaponId, x: round1(p.x), y: round1(p.y) });
		}
	}

	kickPlayer(p, reason) {
		if (p.alive) {
			this.eliminatePlayer(p, null, "anti_cheat");
		}
		p.connected = false;
		if (p.kick) p.kick(reason);
		this.checkEndCondition();
	}

	removePlayer(playerId) {
		const p = this.getPlayer(playerId);
		if (!p) return;
		p.connected = false;
		if (this.phase === "playing" && p.alive) {
			this.eliminatePlayer(p, null, "disconnect");
		}
		const connectedCount = this.players.filter((pl) => pl.connected).length;
		if (connectedCount === 0) {
			this.stopLoop();
			if (this.onEmpty) this.onEmpty(this.matchId);
			return;
		}
		if (this.phase === "playing") {
			this.checkEndCondition();
		}
	}

	emitEvent(ev) {
		if (this.events.length < 240) {
			this.events.push(ev);
		}
	}

	rebuildSpatialGrid() {
		this.spatialGrid.clear();
		for (const p of this.players) {
			if (!p.alive || !p.connected) continue;
			const cx = Math.floor(p.x / GRID_CELL);
			const cy = Math.floor(p.y / GRID_CELL);
			const key = cellKey(cx, cy);
			let bucket = this.spatialGrid.get(key);
			if (!bucket) {
				bucket = [];
				this.spatialGrid.set(key, bucket);
			}
			bucket.push(p);
		}
	}

	queryNearbyPlayers(x, y, radius, excludeId = null) {
		const minCx = Math.floor((x - radius) / GRID_CELL);
		const maxCx = Math.floor((x + radius) / GRID_CELL);
		const minCy = Math.floor((y - radius) / GRID_CELL);
		const maxCy = Math.floor((y + radius) / GRID_CELL);
		const rSq = radius * radius;
		const out = [];
		for (let cy = minCy; cy <= maxCy; cy++) {
			for (let cx = minCx; cx <= maxCx; cx++) {
				const bucket = this.spatialGrid.get(cellKey(cx, cy));
				if (!bucket) continue;
				for (const p of bucket) {
					if (p.id === excludeId || !p.alive || !p.connected) continue;
					const dx = p.x - x;
					const dy = p.y - y;
					if (dx * dx + dy * dy <= rSq) out.push(p);
				}
			}
		}
		return out;
	}

	step(dt) {
		if (this.phase !== "playing") return;
		this.tickCount += 1;
		this.elapsedSec += dt;

		this.updateZone(dt);
		this.updatePlayers(dt);
		this.rebuildSpatialGrid();
		this.updateBullets(dt);
		this.updateRadar(dt);
		this.checkEndCondition();

		if (this.phase === "playing" && this.tickCount % SNAPSHOT_INTERVAL_TICKS === 0) {
			this.lastSnapshotSeq += 1;
			for (const p of this.players) {
				if (!p.connected) continue;
				this.sendTo(p, { type: "br_snapshot", snapshot: this.buildSnapshotFor(p) });
			}
			this.events = [];
		}
	}

	updateZone(dt) {
		if (this.zone.r > this.zone.minR) {
			this.zone.r = Math.max(this.zone.minR, this.zone.r - this.zone.shrinkRate * dt);
		}
		this.zone.phase = this.zone.r > 1600 ? 1 : this.zone.r > 1000 ? 2 : this.zone.r > 500 ? 3 : 4;
		this.zone.damageTick += dt;
		if (this.zone.damageTick >= 0.9) {
			this.zone.damageTick = 0;
			const zoneDmg = 3 + this.zone.phase * 2;
			for (const p of this.players) {
				if (!p.alive || !p.connected || p.spawnInvuln > 0) continue;
				const dist = Math.hypot(p.x - this.zone.cx, p.y - this.zone.cy);
				if (dist > this.zone.r) {
					this.damagePlayer(p, zoneDmg, null, "zone");
				}
			}
		}
	}

	updateRadar(dt) {
		for (let i = this.radarBlips.length - 1; i >= 0; i--) {
			this.radarBlips[i].ttl -= dt;
			if (this.radarBlips[i].ttl <= 0) this.radarBlips.splice(i, 1);
		}
	}

	updatePlayers(dt) {
		for (const p of this.players) {
			if (!p.alive || !p.connected) continue;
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

			for (const obs of BR_OBSTACLES) {
				const res = resolveCircleRectCollision(p.x, p.y, PLAYER_RADIUS, obs);
				p.x = res.x;
				p.y = res.y;
			}
			const clamped = clampToArena(p.x, p.y, PLAYER_RADIUS, BR_ARENA_WIDTH, BR_ARENA_HEIGHT);
			p.x = clamped.x;
			p.y = clamped.y;

			if (p.input.firing && p.fireCooldown <= 0) {
				this.fireWeapon(p);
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
		if (this.radarBlips.length < 40) {
			this.radarBlips.push({ x: Math.round(p.x), y: Math.round(p.y), ttl: 1.5, id: p.id });
		}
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
			const nearby = this.queryNearbyPlayers(x, y, splashRadius + PLAYER_RADIUS + 4, ownerId);
			for (const pl of nearby) {
				if (pl.id === primaryPlayerId) continue;
				const dist = Math.hypot(pl.x - x, pl.y - y);
				if (dist <= splashRadius + PLAYER_RADIUS) {
					this.damagePlayer(pl, pvpSplashDamage, ownerId, "pvp");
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

				if (b.x < 24 || b.x > BR_ARENA_WIDTH - 24 || b.y < 24 || b.y > BR_ARENA_HEIGHT - 24) {
					if (b.isPlasma && b.splashRadius > 0) {
						this.detonateSplash(b.x, b.y, b.pvpSplashDamage, b.splashRadius, b.ownerId, null);
					} else {
						this.emitEvent({ kind: "spark", x: round1(b.x), y: round1(b.y), color: "#94a3b8" });
					}
					alive = false;
					break;
				}

				for (const obs of BR_OBSTACLES) {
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

				const candidates = this.queryNearbyPlayers(b.x, b.y, PLAYER_RADIUS + b.radius + 4, b.ownerId);
				for (const pl of candidates) {
					if (b.hitPlayerIds.has(pl.id)) continue;
					const dx = pl.x - b.x;
					const dy = pl.y - b.y;
					const r = PLAYER_RADIUS + b.radius;
					if (dx * dx + dy * dy <= r * r) {
						b.hitPlayerIds.add(pl.id);
						this.damagePlayer(pl, b.pvpDamage, b.ownerId, "pvp");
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

	damagePlayer(target, amount, attackerId = null, source = "pvp") {
		if (!target.alive || target.spawnInvuln > 0) return false;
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
			source,
			x: round1(target.x),
			y: round1(target.y)
		});
		if (target.hp <= 0) {
			this.eliminatePlayer(target, attackerId, source);
		}
		return true;
	}

	eliminatePlayer(target, attackerId, source) {
		if (!target.alive) return;
		const aliveBefore = this.players.filter((p) => p.alive).length;
		target.alive = false;
		target.hp = 0;
		target.placement = aliveBefore;
		this.eliminationOrder.push(target.id);
		if (attackerId) {
			const attacker = this.getPlayer(attackerId);
			if (attacker) attacker.kills += 1;
		}
		this.emitEvent({
			kind: "player_ko",
			targetId: target.id,
			targetName: target.nickname,
			source,
			x: round1(target.x),
			y: round1(target.y)
		});
	}

	checkEndCondition() {
		if (this.phase !== "playing") return;
		const alive = this.players.filter((p) => p.alive && p.connected);
		if (alive.length <= 1) {
			const winner = alive.length === 1 ? alive[0] : null;
			if (winner) winner.placement = 1;
			this.finishMatch(winner, winner ? "victory" : "draw");
		}
	}

	finishMatch(winner, reason) {
		this.stopLoop();
		this.phase = "ended";
		this.lastResult = {
			matchId: this.matchId,
			winnerId: winner ? winner.id : null,
			winnerName: winner ? winner.nickname : null,
			reason,
			totalPlayers: this.totalPlayers,
			durationSec: Math.floor(this.elapsedSec),
			topPlayers: [...this.players]
				.sort((a, b) => (a.placement || 1) - (b.placement || 1))
				.slice(0, 10)
				.map((p) => ({
					id: p.id,
					nickname: p.nickname,
					placement: p.placement || 1,
					kills: p.kills,
					damageDealt: Math.round(p.damageDealt)
				}))
		};

		const rewardsByPlayer = new Map();
		if (this.onMatchComplete) {
			for (const p of this.players) {
				if (!p.accountId) continue;
				const won = Boolean(winner && p.id === winner.id);
				const draw = !winner;
				const saved = this.onMatchComplete(p.accountId, {
					won,
					draw,
					kills: p.kills,
					deaths: p.alive ? 0 : 1,
					damageDealt: p.damageDealt
				});
				if (saved) rewardsByPlayer.set(p.id, saved);
			}
		}

		for (const p of this.players) {
			if (!p.connected) continue;
			const saved = rewardsByPlayer.get(p.id) || null;
			this.sendTo(p, {
				type: "br_end",
				result: {
					...this.lastResult,
					myPlacement: p.placement || (winner && winner.id === p.id ? 1 : this.totalPlayers),
					myKills: p.kills,
					myDamage: Math.round(p.damageDealt),
					rewards: saved ? saved.rewards : null,
					profile: saved ? saved.profile : null
				}
			});
		}
	}

	buildSnapshotFor(viewer) {
		const center = viewer.alive
			? viewer
			: this.getAlivePlayers()[0] || viewer;
		const vx = center.x;
		const vy = center.y;

		const nearbyPlayers = this.players
			.filter((p) => p.alive && p.connected)
			.map((p) => ({
				p,
				dSq: (p.x - vx) ** 2 + (p.y - vy) ** 2
			}))
			.filter((it) => it.p.id === viewer.id || it.dSq <= AOI_RADIUS_SQ)
			.sort((a, b) => a.dSq - b.dSq)
			.slice(0, MAX_AOI_PLAYERS)
			.map(({ p }) => ({
				id: p.id,
				nickname: p.nickname,
				skinColor: p.skinColor,
				x: round1(p.x),
				y: round1(p.y),
				aim: round2(p.aim),
				walkDist: round1(p.walkDist),
				hp: Math.round(p.hp),
				maxHp: p.maxHp,
				activeWeapon: p.activeWeapon,
				hurtFlash: round2(p.hurtFlash),
				muzzleFlash: round2(p.muzzleFlashTimer),
				recoil: round1(p.recoil),
				invuln: p.spawnInvuln > 0 ? 1 : 0,
				kills: p.kills,
				damageDealt: Math.round(p.damageDealt)
			}));

		const nearbyBullets = this.bullets
			.filter((b) => (b.x - vx) ** 2 + (b.y - vy) ** 2 <= AOI_RADIUS_SQ)
			.slice(0, MAX_AOI_BULLETS)
			.map((b) => ({
				id: b.id,
				x: round1(b.x),
				y: round1(b.y),
				vx: Math.round(b.vx),
				vy: Math.round(b.vy),
				r: b.radius,
				c: b.color,
				pl: b.isPlasma ? 1 : 0
			}));

		const nearbyEvents = this.events
			.filter((ev) => ev.x === undefined || (ev.x - vx) ** 2 + (ev.y - vy) ** 2 <= AOI_RADIUS_SQ)
			.slice(0, MAX_AOI_EVENTS);

		const aliveCount = this.players.filter((p) => p.alive && p.connected).length;
		return {
			seq: this.lastSnapshotSeq,
			elapsedSec: Math.floor(this.elapsedSec),
			aliveCount,
			totalPlayers: this.totalPlayers,
			arenaW: BR_ARENA_WIDTH,
			arenaH: BR_ARENA_HEIGHT,
			zone: {
				cx: Math.round(this.zone.cx),
				cy: Math.round(this.zone.cy),
				r: Math.round(this.zone.r),
				phase: this.zone.phase
			},
			me: {
				hp: Math.round(viewer.hp),
				maxHp: viewer.maxHp,
				alive: viewer.alive,
				kills: viewer.kills,
				damageDealt: Math.round(viewer.damageDealt),
				activeWeapon: viewer.activeWeapon,
				placement: viewer.placement || 0
			},
			radar: this.radarBlips.filter((b) => b.id !== viewer.id).slice(0, 16).map((b) => [b.x, b.y]),
			players: nearbyPlayers,
			bullets: nearbyBullets,
			events: nearbyEvents
		};
	}

	sendTo(player, obj) {
		if (player && player.connected) {
			player.send(JSON.stringify(obj));
		}
	}
}

function mySafe(val) {
	return Number.isFinite(val) ? val : 0;
}

module.exports = {
	BattleRoyaleRoom,
	TICK_RATE,
	TICK_DT,
	AOI_RADIUS
};
