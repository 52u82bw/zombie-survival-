"use strict";

// Shared arena, weapon, Battle Royale layout, skin catalog, XP, and collision helpers.
// Single-player zombie survival keeps its own complete zombie/wave rules in public/assets/index-gkmirzoD.js.
const ARENA_WIDTH = 1600;
const ARENA_HEIGHT = 1200;
const BR_ARENA_WIDTH = 3600;
const BR_ARENA_HEIGHT = 2700;
const BR_MAX_PLAYERS = 100;

const PLAYER_RADIUS = 16;
const PLAYER_SPEED = 188;
const PLAYER_MAX_HP = 100;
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
		pvpDamage: 14,
		fireInterval: 0.27,
		pellets: 1,
		spreadRad: 0.04,
		projectileSpeed: 640,
		pierce: 1,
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
		pvpDamage: 9,
		fireInterval: 0.66,
		pellets: 5,
		spreadRad: 0.34,
		projectileSpeed: 560,
		pierce: 1,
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
		pvpDamage: 9,
		fireInterval: 0.11,
		pellets: 1,
		spreadRad: 0.12,
		projectileSpeed: 680,
		pierce: 1,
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
		pvpDamage: 28,
		fireInterval: 0.44,
		pellets: 1,
		spreadRad: 0.015,
		projectileSpeed: 880,
		pierce: 3,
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
		pvpDamage: 26,
		fireInterval: 0.42,
		pellets: 1,
		spreadRad: 0.02,
		projectileSpeed: 620,
		pierce: 1,
		splashRadius: 76,
		pvpSplashDamage: 16,
		recoil: 6,
		muzzleColor: "#38f8ff",
		bulletColor: "#7cf7ff",
		bulletRadius: 6
	},
	sniper: {
		id: "sniper",
		keyHint: "6",
		name: "Sniper",
		pvpDamage: 65,
		fireInterval: 1.1,
		pellets: 1,
		spreadRad: 0.005,
		projectileSpeed: 1300,
		pierce: 8,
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
		pvpDamage: 45,
		fireInterval: 1.25,
		pellets: 1,
		spreadRad: 0.005,
		projectileSpeed: 430,
		pierce: 1,
		splashRadius: 130,
		pvpSplashDamage: 28,
		recoil: 7,
		muzzleColor: "#ff8a2b",
		bulletColor: "#ff8a2b",
		bulletRadius: 7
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

// Cosmetic-only skins (zero gameplay stat changes, fair PvP).
const SKINS = {
	skin_teal: { id: "skin_teal", name: "Teal Ranger", color: "#67c8c0", cost: 0 },
	skin_coral: { id: "skin_coral", name: "Ember Scout", color: "#ff8a5b", cost: 0 },
	skin_gold: { id: "skin_gold", name: "Gilded Guard", color: "#ffd166", cost: 80 },
	skin_crimson: { id: "skin_crimson", name: "Crimson Ops", color: "#ff5c77", cost: 120 },
	skin_emerald: { id: "skin_emerald", name: "Night Viper", color: "#4ade80", cost: 160 },
	skin_violet: { id: "skin_violet", name: "Void Striker", color: "#c084fc", cost: 220 }
};

const SKIN_ORDER = Object.keys(SKINS);

// Deterministic Battle Royale cover layout matching server & client identically.
function generateBrObstacles() {
	const obs = [];
	const cols = 6;
	const rows = 4;
	const cellW = BR_ARENA_WIDTH / cols;
	const cellH = BR_ARENA_HEIGHT / rows;
	for (let r = 0; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			const cx = Math.round(c * cellW + cellW / 2);
			const cy = Math.round(r * cellH + cellH / 2);
			const hash = (r * 13 + c * 7 + r * c * 3) % 4;
			if (hash === 0) {
				obs.push({ x: cx - 56, y: cy - 29, w: 112, h: 58, kind: "car" });
			} else if (hash === 1) {
				obs.push({ x: cx - 48, y: cy - 18, w: 96, h: 36, kind: "barricade" });
			} else if (hash === 2) {
				obs.push({ x: cx - 27, y: cy - 27, w: 54, h: 54, kind: "crate" });
			} else {
				obs.push({ x: cx - 10, y: cy - 10, w: 20, h: 20, kind: "lamp" });
			}
			// Secondary corner cover crate for richer firefights
			const ox = cx + ((c % 2 === 0) ? 140 : -194);
			const oy = cy + ((r % 2 === 0) ? 110 : -164);
			if (ox > 120 && ox < BR_ARENA_WIDTH - 174 && oy > 120 && oy < BR_ARENA_HEIGHT - 174) {
				obs.push({ x: ox, y: oy, w: 54, h: 54, kind: "crate" });
			}
		}
	}
	return obs;
}

const BR_OBSTACLES = generateBrObstacles();

function generateBrSpawns(count = BR_MAX_PLAYERS, obstacles = BR_OBSTACLES) {
	const spawns = [];
	const cx = BR_ARENA_WIDTH / 2;
	const cy = BR_ARENA_HEIGHT / 2;
	const rings = [
		{ n: 12, rx: 480, ry: 360 },
		{ n: 24, rx: 900, ry: 680 },
		{ n: 32, rx: 1300, ry: 960 },
		{ n: 32, rx: 1620, ry: 1180 }
	];
	for (const ring of rings) {
		for (let i = 0; i < ring.n && spawns.length < count; i++) {
			const angle = (i / ring.n) * Math.PI * 2 + (ring.rx % 7) * 0.1;
			let sx = cx + Math.cos(angle) * ring.rx;
			let sy = cy + Math.sin(angle) * ring.ry;
			const clamped = clampToArena(sx, sy, PLAYER_RADIUS, BR_ARENA_WIDTH, BR_ARENA_HEIGHT);
			sx = clamped.x;
			sy = clamped.y;
			for (const obs of obstacles) {
				const res = resolveCircleRectCollision(sx, sy, PLAYER_RADIUS + 18, obs);
				sx = res.x;
				sy = res.y;
			}
			const finalPos = clampToArena(sx, sy, PLAYER_RADIUS, BR_ARENA_WIDTH, BR_ARENA_HEIGHT);
			spawns.push({
				x: Math.round(finalPos.x),
				y: Math.round(finalPos.y),
				aim: Number(Math.atan2(cy - finalPos.y, cx - finalPos.x).toFixed(2))
			});
		}
	}
	return spawns;
}

function xpForNextLevel(level) {
	const lvl = Math.max(1, Math.floor(level));
	return 100 + (lvl - 1) * 50;
}

function computeLevelProgress(level, xp) {
	let lvl = Math.max(1, Math.floor(level));
	let rem = Math.max(0, Math.floor(xp));
	while (rem >= xpForNextLevel(lvl)) {
		rem -= xpForNextLevel(lvl);
		lvl += 1;
	}
	return { level: lvl, xp: rem, nextLevelXp: xpForNextLevel(lvl) };
}

function computeMatchRewards({ won, draw, kills = 0, damageDealt = 0 }) {
	const safeKills = Math.max(0, Math.floor(kills));
	const safeDmg = Math.max(0, Math.floor(damageDealt));
	const xp =
		20 +
		safeKills * 15 +
		Math.floor(safeDmg / 25) +
		(won ? 80 : draw ? 30 : 0);
	const coins =
		10 +
		safeKills * 8 +
		(won ? 40 : draw ? 15 : 0);
	return { xp, coins };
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

function sanitizeUsername(raw) {
	if (typeof raw !== "string") return "";
	const clean = raw.trim();
	if (!/^[a-zA-Z0-9_-]{3,16}$/.test(clean)) return "";
	return clean;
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
	BR_ARENA_WIDTH,
	BR_ARENA_HEIGHT,
	BR_MAX_PLAYERS,
	PLAYER_RADIUS,
	PLAYER_SPEED,
	PLAYER_MAX_HP,
	ROOM_CODE_LENGTH,
	ROOM_CODE_ALPHABET,
	DUEL_SPAWNS,
	WEAPON_ORDER,
	WEAPONS,
	ARENA_OBSTACLES,
	BR_OBSTACLES,
	SKINS,
	SKIN_ORDER,
	generateBrObstacles,
	generateBrSpawns,
	xpForNextLevel,
	computeLevelProgress,
	computeMatchRewards,
	resolveCircleRectCollision,
	pointHitsRect,
	clampToArena,
	sanitizeNickname,
	sanitizeUsername,
	sanitizeRoomCode,
	sanitizeChatText
};
