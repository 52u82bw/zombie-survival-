"use strict";

// Exact shared constants and pure physics/wave helpers matching the original game bundle.
const ARENA_WIDTH = 1600;
const ARENA_HEIGHT = 1200;
const PLAYER_RADIUS = 16;
const PLAYER_SPEED = 188;
const PLAYER_MAX_HP = 100;
const PLAYER_MAGNET_RADIUS = 88;
const ROOM_CODE_LENGTH = 6;
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const DUEL_SPAWNS = [
	{ x: 420, y: 600, aim: 0 },
	{ x: 1180, y: 600, aim: Math.PI }
];

const WEAPON_ORDER = [
	"pistol",
	"shotgun",
	"smg",
	"rifle",
	"plasma",
	"sniper",
	"rocket"
];

const WEAPONS = {
	pistol: {
		id: "pistol",
		keyHint: "1",
		name: "M9 Pistol",
		role: "Balanced Sidearm",
		cost: 0,
		damage: 28,
		pvpDamage: 14,
		fireInterval: 0.27,
		pellets: 1,
		spreadRad: 0.04,
		projectileSpeed: 640,
		pierce: 1,
		knockback: 115,
		recoil: 2.8,
		muzzleColor: "#ffd166",
		bulletColor: "#ffe8a3",
		bulletRadius: 3.5,
		splashRadius: 0,
		pvpSplashDamage: 0
	},
	shotgun: {
		id: "shotgun",
		keyHint: "2",
		name: "Pump Shotgun",
		role: "5-Pellet Crowd Breaker",
		cost: 40,
		damage: 19,
		pvpDamage: 9,
		fireInterval: 0.66,
		pellets: 5,
		spreadRad: 0.34,
		projectileSpeed: 560,
		pierce: 1,
		knockback: 185,
		recoil: 6.5,
		muzzleColor: "#ff9f43",
		bulletColor: "#ffd68a",
		bulletRadius: 3.2,
		splashRadius: 0,
		pvpSplashDamage: 0
	},
	smg: {
		id: "smg",
		keyHint: "3",
		name: "Tactical SMG",
		role: "Rapid Swarm Shredder",
		cost: 85,
		damage: 18,
		pvpDamage: 9,
		fireInterval: 0.11,
		pellets: 1,
		spreadRad: 0.12,
		projectileSpeed: 680,
		pierce: 1,
		knockback: 72,
		recoil: 2.2,
		muzzleColor: "#ffcb6b",
		bulletColor: "#fff0b8",
		bulletRadius: 2.8,
		splashRadius: 0,
		pvpSplashDamage: 0
	},
	rifle: {
		id: "rifle",
		keyHint: "4",
		name: "Marksman Rifle",
		role: "Piercing High-Caliber",
		cost: 140,
		damage: 64,
		pvpDamage: 28,
		fireInterval: 0.44,
		pellets: 1,
		spreadRad: 0.015,
		projectileSpeed: 880,
		pierce: 3,
		knockback: 210,
		recoil: 5.4,
		muzzleColor: "#67c8c0",
		bulletColor: "#b7f5ef",
		bulletRadius: 4.2,
		splashRadius: 0,
		pvpSplashDamage: 0
	},
	plasma: {
		id: "plasma",
		keyHint: "5",
		name: "Plasma Cannon",
		role: "Splash Energy Blast",
		cost: 210,
		damage: 54,
		pvpDamage: 26,
		fireInterval: 0.42,
		pellets: 1,
		spreadRad: 0.02,
		projectileSpeed: 620,
		pierce: 1,
		splashRadius: 76,
		pvpSplashDamage: 16,
		knockback: 230,
		recoil: 6,
		muzzleColor: "#38f8ff",
		bulletColor: "#7cf7ff",
		bulletRadius: 6
	},
	sniper: {
		id: "sniper",
		keyHint: "6",
		name: "Sniper",
		role: "One Shot, Many Kills",
		cost: 260,
		damage: 220,
		pvpDamage: 65,
		fireInterval: 1.1,
		pellets: 1,
		spreadRad: 0.005,
		projectileSpeed: 1300,
		pierce: 8,
		knockback: 260,
		recoil: 7,
		muzzleColor: "#ffffff",
		bulletColor: "#ffffff",
		bulletRadius: 4,
		splashRadius: 0,
		pvpSplashDamage: 0
	},
	rocket: {
		id: "rocket",
		keyHint: "7",
		name: "Rocket",
		role: "Big Explosion",
		cost: 340,
		damage: 110,
		pvpDamage: 45,
		fireInterval: 1.25,
		pellets: 1,
		spreadRad: 0.005,
		projectileSpeed: 430,
		pierce: 1,
		splashRadius: 130,
		pvpSplashDamage: 28,
		knockback: 300,
		recoil: 7,
		muzzleColor: "#ff8a2b",
		bulletColor: "#ff8a2b",
		bulletRadius: 7
	}
};

const ZOMBIE_SPECS = {
	walker: {
		kind: "walker",
		name: "Walker",
		hp: 52,
		speed: 74,
		radius: 16,
		damage: 12,
		scoreValue: 20,
		coinDropMin: 2,
		coinDropMax: 4,
		knockbackResist: 0.1,
		policy: "chase"
	},
	runner: {
		kind: "runner",
		name: "Runner",
		hp: 36,
		speed: 126,
		radius: 14,
		damage: 10,
		scoreValue: 35,
		coinDropMin: 3,
		coinDropMax: 5,
		knockbackResist: 0,
		policy: "flank"
	},
	spitter: {
		kind: "spitter",
		name: "Acid Spitter",
		hp: 46,
		speed: 78,
		radius: 16,
		damage: 15,
		scoreValue: 45,
		coinDropMin: 4,
		coinDropMax: 7,
		knockbackResist: 0.15,
		policy: "kite"
	},
	brute: {
		kind: "brute",
		name: "Armored Brute",
		hp: 175,
		speed: 58,
		radius: 23,
		damage: 24,
		scoreValue: 90,
		coinDropMin: 8,
		coinDropMax: 13,
		knockbackResist: 0.72,
		policy: "charge"
	},
	exploder: {
		kind: "exploder",
		name: "Volatile Boomer",
		hp: 62,
		speed: 92,
		radius: 18,
		damage: 28,
		scoreValue: 65,
		coinDropMin: 6,
		coinDropMax: 9,
		knockbackResist: 0.2,
		policy: "detonate"
	}
};

const ARENA_OBSTACLES = [
	{ x: 430, y: 310, w: 20, h: 20, kind: "lamp" },
	{ x: 1150, y: 310, w: 20, h: 20, kind: "lamp" },
	{ x: 430, y: 870, w: 20, h: 20, kind: "lamp" },
	{ x: 1150, y: 870, w: 20, h: 20, kind: "lamp" },
	{ x: 240, y: 520, w: 112, h: 58, kind: "car" },
	{ x: 1248, y: 620, w: 112, h: 58, kind: "car" },
	{ x: 650, y: 270, w: 96, h: 36, kind: "barricade" },
	{ x: 860, y: 900, w: 96, h: 36, kind: "barricade" },
	{ x: 520, y: 690, w: 54, h: 54, kind: "crate" },
	{ x: 1030, y: 460, w: 54, h: 54, kind: "crate" },
	{ x: 310, y: 230, w: 54, h: 54, kind: "crate" },
	{ x: 1240, y: 920, w: 54, h: 54, kind: "crate" }
];

function getWaveConfig(waveNumber) {
	const wave = Math.max(1, Math.floor(waveNumber));
	return {
		wave,
		totalZombies: 8 + (wave - 1) * 5 + Math.floor(Math.max(0, wave - 3) * 1.5),
		spawnInterval: Math.max(0.38, 1.45 - (wave - 1) * 0.11),
		maxConcurrent: Math.min(26, 6 + wave * 2),
		hpMultiplier: 1 + (wave - 1) * 0.14,
		speedMultiplier: Math.min(1.42, 1 + (wave - 1) * 0.045),
		weights: {
			walker: Math.max(24, 100 - (wave - 1) * 10),
			runner: wave >= 2 ? Math.min(34, 16 + (wave - 2) * 5) : 0,
			spitter: wave >= 3 ? Math.min(22, 10 + (wave - 3) * 3) : 0,
			brute: wave >= 4 ? Math.min(16, 7 + (wave - 4) * 2.5) : 0,
			exploder: wave >= 5 ? Math.min(15, 7 + (wave - 5) * 2) : 0
		}
	};
}

function pickZombieKind(weights, rand01) {
	const kinds = ["walker", "runner", "spitter", "brute", "exploder"];
	let total = 0;
	for (const k of kinds) total += Math.max(0, weights[k]);
	if (total <= 0) return "walker";
	let cursor = Math.max(0, Math.min(0.999999, rand01)) * total;
	for (const k of kinds) {
		const w = Math.max(0, weights[k]);
		if (cursor < w) return k;
		cursor -= w;
	}
	return "walker";
}

function resolveCircleRectCollision(cx, cy, radius, rect) {
	const closestX = Math.max(rect.x, Math.min(cx, rect.x + rect.w));
	const closestY = Math.max(rect.y, Math.min(cy, rect.y + rect.h));
	const dx = cx - closestX;
	const dy = cy - closestY;
	const distSq = dx * dx + dy * dy;
	if (distSq >= radius * radius) return { x: cx, y: cy, collided: false };
	if (distSq > 1e-4) {
		const dist = Math.sqrt(distSq);
		const push = radius - dist;
		return {
			x: cx + (dx / dist) * push,
			y: cy + (dy / dist) * push,
			collided: true
		};
	}
	const leftPen = cx - rect.x;
	const rightPen = rect.x + rect.w - cx;
	const topPen = cy - rect.y;
	const bottomPen = rect.y + rect.h - cy;
	const minPen = Math.min(leftPen, rightPen, topPen, bottomPen);
	if (minPen === leftPen) return { x: rect.x - radius, y: cy, collided: true };
	if (minPen === rightPen) return { x: rect.x + rect.w + radius, y: cy, collided: true };
	if (minPen === topPen) return { x: cx, y: rect.y - radius, collided: true };
	return { x: cx, y: rect.y + rect.h + radius, collided: true };
}

function pointHitsRect(px, py, radius, rect) {
	const closestX = Math.max(rect.x, Math.min(px, rect.x + rect.w));
	const closestY = Math.max(rect.y, Math.min(py, rect.y + rect.h));
	const dx = px - closestX;
	const dy = py - closestY;
	return dx * dx + dy * dy <= radius * radius;
}

function clampToArena(x, y, radius, width = ARENA_WIDTH, height = ARENA_HEIGHT) {
	const pad = radius + 24;
	return {
		x: Math.max(pad, Math.min(width - pad, x)),
		y: Math.max(pad, Math.min(height - pad, y))
	};
}

function sanitizeNickname(raw) {
	if (typeof raw !== "string") return "";
	return raw
		.replace(/[\u0000-\u001F\u007F]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 16);
}

function sanitizeRoomCode(raw) {
	if (typeof raw !== "string") return "";
	const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
	if (cleaned.length !== ROOM_CODE_LENGTH) return "";
	for (let i = 0; i < cleaned.length; i++) {
		if (!ROOM_CODE_ALPHABET.includes(cleaned[i])) return "";
	}
	return cleaned;
}

function sanitizeChatText(raw) {
	if (typeof raw !== "string") return "";
	return raw
		.replace(/[\u0000-\u001F\u007F]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

module.exports = {
	ARENA_WIDTH,
	ARENA_HEIGHT,
	PLAYER_RADIUS,
	PLAYER_SPEED,
	PLAYER_MAX_HP,
	PLAYER_MAGNET_RADIUS,
	ROOM_CODE_LENGTH,
	ROOM_CODE_ALPHABET,
	DUEL_SPAWNS,
	WEAPON_ORDER,
	WEAPONS,
	ZOMBIE_SPECS,
	ARENA_OBSTACLES,
	getWaveConfig,
	pickZombieKind,
	resolveCircleRectCollision,
	pointHitsRect,
	clampToArena,
	sanitizeNickname,
	sanitizeRoomCode,
	sanitizeChatText
};
