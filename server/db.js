"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const {
	WEAPON_ORDER,
	SKINS,
	computeLevelProgress,
	computeMatchRewards,
	sanitizeUsername
} = require("../shared/rules");

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LEN = 6;
const MAX_PASSWORD_LEN = 72;

function hashPassword(password) {
	const salt = crypto.randomBytes(16).toString("hex");
	const hash = crypto.scryptSync(password, salt, 64).toString("hex");
	return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
	if (typeof stored !== "string" || !stored.includes(":")) return false;
	const [salt, expectedHex] = stored.split(":");
	if (!salt || !expectedHex) return false;
	const actual = crypto.scryptSync(password, salt, 64);
	const expected = Buffer.from(expectedHex, "hex");
	if (actual.length !== expected.length) return false;
	return crypto.timingSafeEqual(actual, expected);
}

function hashToken(token) {
	return crypto.createHash("sha256").update(token).digest("hex");
}

class GameDatabase {
	constructor(dbPath = process.env.DB_PATH || path.join(__dirname, "..", "data", "game.db")) {
		this.dbPath = dbPath;
		if (dbPath !== ":memory:") {
			fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.migrate();
	}

	migrate() {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS accounts (
				id TEXT PRIMARY KEY,
				username TEXT NOT NULL UNIQUE COLLATE NOCASE,
				password_hash TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				banned_until INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS sessions (
				token_hash TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS progress (
				account_id TEXT PRIMARY KEY,
				level INTEGER NOT NULL DEFAULT 1,
				xp INTEGER NOT NULL DEFAULT 0,
				coins INTEGER NOT NULL DEFAULT 0,
				equipped_skin TEXT NOT NULL DEFAULT 'skin_teal',
				equipped_weapon TEXT NOT NULL DEFAULT 'pistol',
				solo_best_score INTEGER NOT NULL DEFAULT 0,
				solo_best_wave INTEGER NOT NULL DEFAULT 1,
				solo_best_time_sec INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS stats (
				account_id TEXT PRIMARY KEY,
				matches_played INTEGER NOT NULL DEFAULT 0,
				wins INTEGER NOT NULL DEFAULT 0,
				losses INTEGER NOT NULL DEFAULT 0,
				draws INTEGER NOT NULL DEFAULT 0,
				kills INTEGER NOT NULL DEFAULT 0,
				deaths INTEGER NOT NULL DEFAULT 0,
				damage_dealt INTEGER NOT NULL DEFAULT 0,
				anti_cheat_flags INTEGER NOT NULL DEFAULT 0,
				FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS inventory (
				account_id TEXT NOT NULL,
				item_id TEXT NOT NULL,
				item_type TEXT NOT NULL,
				acquired_at INTEGER NOT NULL,
				PRIMARY KEY (account_id, item_id),
				FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS anti_cheat_logs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				account_id TEXT,
				player_id TEXT NOT NULL,
				nickname TEXT NOT NULL,
				reason TEXT NOT NULL,
				severity INTEGER NOT NULL,
				details TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
		`);
	}

	register(rawUsername, rawPassword) {
		const username = sanitizeUsername(rawUsername);
		if (!username) {
			return { error: "Username must be 3–16 letters, numbers, _ or -." };
		}
		if (typeof rawPassword !== "string" || rawPassword.length < MIN_PASSWORD_LEN || rawPassword.length > MAX_PASSWORD_LEN) {
			return { error: `Password must be ${MIN_PASSWORD_LEN}–${MAX_PASSWORD_LEN} characters.` };
		}
		const existing = this.db.prepare("SELECT id FROM accounts WHERE username = ?").get(username);
		if (existing) {
			return { error: "Username is already taken." };
		}

		const id = crypto.randomUUID();
		const now = Date.now();
		const pwHash = hashPassword(rawPassword);

		this.db.exec("BEGIN");
		try {
			this.db
				.prepare("INSERT INTO accounts (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)")
				.run(id, username, pwHash, now);
			this.db
				.prepare("INSERT INTO progress (account_id, level, xp, coins, equipped_skin, equipped_weapon, updated_at) VALUES (?, 1, 0, 0, 'skin_teal', 'pistol', ?)")
				.run(id, now);
			this.db
				.prepare("INSERT INTO stats (account_id) VALUES (?)")
				.run(id);
			const insItem = this.db.prepare("INSERT INTO inventory (account_id, item_id, item_type, acquired_at) VALUES (?, ?, ?, ?)");
			for (const wid of WEAPON_ORDER) {
				insItem.run(id, wid, "weapon", now);
			}
			insItem.run(id, "skin_teal", "skin", now);
			insItem.run(id, "skin_coral", "skin", now);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			if (String(err.message || "").includes("UNIQUE")) {
				return { error: "Username is already taken." };
			}
			throw err;
		}

		const token = this.createSession(id);
		return { token, profile: this.getProfile(id) };
	}

	login(rawUsername, rawPassword) {
		const username = sanitizeUsername(rawUsername);
		if (!username || typeof rawPassword !== "string") {
			return { error: "Invalid username or password." };
		}
		const row = this.db
			.prepare("SELECT id, username, password_hash, banned_until FROM accounts WHERE username = ?")
			.get(username);
		if (!row || !verifyPassword(rawPassword, row.password_hash)) {
			return { error: "Invalid username or password." };
		}
		if (row.banned_until > Date.now()) {
			const mins = Math.ceil((row.banned_until - Date.now()) / 60000);
			return { error: `Account temporarily suspended by anti-cheat (${mins}m remaining).` };
		}
		const token = this.createSession(row.id);
		return { token, profile: this.getProfile(row.id) };
	}

	createSession(accountId) {
		const token = crypto.randomBytes(32).toString("hex");
		const now = Date.now();
		this.db
			.prepare("INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
			.run(hashToken(token), accountId, now, now + SESSION_TTL_MS);
		return token;
	}

	logout(token) {
		if (typeof token !== "string" || !token) return;
		this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
	}

	getAccountByToken(token) {
		if (typeof token !== "string" || token.length < 16) return null;
		const now = Date.now();
		const row = this.db
			.prepare(`
				SELECT a.id, a.username, a.banned_until, s.expires_at
				FROM sessions s
				JOIN accounts a ON a.id = s.account_id
				WHERE s.token_hash = ?
			`)
			.get(hashToken(token));
		if (!row) return null;
		if (row.expires_at < now) {
			this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
			return null;
		}
		return row;
	}

	getProfile(accountId) {
		const acct = this.db
			.prepare("SELECT id, username, created_at, banned_until FROM accounts WHERE id = ?")
			.get(accountId);
		if (!acct) return null;
		const prog = this.db
			.prepare("SELECT * FROM progress WHERE account_id = ?")
			.get(accountId);
		const st = this.db
			.prepare("SELECT * FROM stats WHERE account_id = ?")
			.get(accountId);
		const inv = this.db
			.prepare("SELECT item_id, item_type, acquired_at FROM inventory WHERE account_id = ? ORDER BY item_type, acquired_at")
			.all(accountId);
		const lvl = computeLevelProgress(prog.level, prog.xp);
		return {
			id: acct.id,
			username: acct.username,
			createdAt: acct.created_at,
			bannedUntil: acct.banned_until,
			progress: {
				level: lvl.level,
				xp: lvl.xp,
				nextLevelXp: lvl.nextLevelXp,
				coins: prog.coins,
				equippedSkin: prog.equipped_skin,
				equippedWeapon: prog.equipped_weapon,
				soloBestScore: prog.solo_best_score,
				soloBestWave: prog.solo_best_wave,
				soloBestTimeSec: prog.solo_best_time_sec
			},
			stats: {
				matchesPlayed: st.matches_played,
				wins: st.wins,
				losses: st.losses,
				draws: st.draws,
				kills: st.kills,
				deaths: st.deaths,
				damageDealt: st.damage_dealt,
				antiCheatFlags: st.anti_cheat_flags
			},
			inventory: inv.map((r) => ({
				itemId: r.item_id,
				itemType: r.item_type,
				acquiredAt: r.acquired_at
			}))
		};
	}

	buyItem(accountId, itemId) {
		if (typeof itemId !== "string" || !Object.prototype.hasOwnProperty.call(SKINS, itemId)) {
			return { error: "Unknown shop item." };
		}
		const item = SKINS[itemId];
		const owned = this.db
			.prepare("SELECT item_id FROM inventory WHERE account_id = ? AND item_id = ?")
			.get(accountId, itemId);
		if (owned) {
			return { error: "Item already owned." };
		}
		const prog = this.db.prepare("SELECT coins FROM progress WHERE account_id = ?").get(accountId);
		if (!prog || prog.coins < item.cost) {
			return { error: `Need ${item.cost} coins.` };
		}
		const now = Date.now();
		this.db.exec("BEGIN");
		try {
			this.db
				.prepare("UPDATE progress SET coins = coins - ?, updated_at = ? WHERE account_id = ? AND coins >= ?")
				.run(item.cost, now, accountId, item.cost);
			this.db
				.prepare("INSERT INTO inventory (account_id, item_id, item_type, acquired_at) VALUES (?, ?, 'skin', ?)")
				.run(accountId, itemId, now);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return { profile: this.getProfile(accountId) };
	}

	equipItem(accountId, itemId) {
		if (typeof itemId !== "string") return { error: "Invalid item." };
		const owned = this.db
			.prepare("SELECT item_id, item_type FROM inventory WHERE account_id = ? AND item_id = ?")
			.get(accountId, itemId);
		if (!owned) return { error: "You do not own that item." };
		const now = Date.now();
		if (owned.item_type === "skin") {
			this.db
				.prepare("UPDATE progress SET equipped_skin = ?, updated_at = ? WHERE account_id = ?")
				.run(itemId, now, accountId);
		} else if (owned.item_type === "weapon") {
			this.db
				.prepare("UPDATE progress SET equipped_weapon = ?, updated_at = ? WHERE account_id = ?")
				.run(itemId, now, accountId);
		}
		return { profile: this.getProfile(accountId) };
	}

	recordMatchResult(accountId, { won = false, draw = false, kills = 0, deaths = 0, damageDealt = 0 }) {
		if (!accountId) return null;
		const prog = this.db.prepare("SELECT level, xp, coins FROM progress WHERE account_id = ?").get(accountId);
		if (!prog) return null;
		const rewards = computeMatchRewards({ won, draw, kills, damageDealt });
		const nextProg = computeLevelProgress(prog.level, prog.xp + rewards.xp);
		const now = Date.now();
		this.db.exec("BEGIN");
		try {
			this.db
				.prepare("UPDATE progress SET level = ?, xp = ?, coins = coins + ?, updated_at = ? WHERE account_id = ?")
				.run(nextProg.level, nextProg.xp, rewards.coins, now, accountId);
			this.db
				.prepare(`
					UPDATE stats SET
						matches_played = matches_played + 1,
						wins = wins + ?,
						losses = losses + ?,
						draws = draws + ?,
						kills = kills + ?,
						deaths = deaths + ?,
						damage_dealt = damage_dealt + ?
					WHERE account_id = ?
				`)
				.run(
					won ? 1 : 0,
					!won && !draw ? 1 : 0,
					draw ? 1 : 0,
					Math.max(0, Math.floor(kills)),
					Math.max(0, Math.floor(deaths)),
					Math.max(0, Math.floor(damageDealt)),
					accountId
				);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return { rewards, profile: this.getProfile(accountId) };
	}

	recordSoloProgress(accountId, { score = 0, wave = 1, elapsedSec = 0 }) {
		if (!accountId) return null;
		const safeScore = Math.max(0, Math.min(500000, Math.floor(Number(score) || 0)));
		const safeWave = Math.max(1, Math.min(200, Math.floor(Number(wave) || 1)));
		const safeTime = Math.max(0, Math.min(86400, Math.floor(Number(elapsedSec) || 0)));
		const xpBonus = Math.min(120, Math.floor(safeScore / 50));
		const coinBonus = Math.min(60, Math.floor(safeWave * 3));
		const prog = this.db.prepare("SELECT * FROM progress WHERE account_id = ?").get(accountId);
		if (!prog) return null;
		const nextLvl = computeLevelProgress(prog.level, prog.xp + xpBonus);
		this.db
			.prepare(`
				UPDATE progress SET
					level = ?,
					xp = ?,
					coins = coins + ?,
					solo_best_score = MAX(solo_best_score, ?),
					solo_best_wave = MAX(solo_best_wave, ?),
					solo_best_time_sec = MAX(solo_best_time_sec, ?),
					updated_at = ?
				WHERE account_id = ?
			`)
			.run(nextLvl.level, nextLvl.xp, coinBonus, safeScore, safeWave, safeTime, Date.now(), accountId);
		return { rewards: { xp: xpBonus, coins: coinBonus }, profile: this.getProfile(accountId) };
	}

	logAntiCheat({ accountId = null, playerId, nickname, reason, severity = 1, details = {}, banMs = 0 }) {
		const now = Date.now();
		this.db
			.prepare(`
				INSERT INTO anti_cheat_logs (account_id, player_id, nickname, reason, severity, details, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)
			`)
			.run(
				accountId,
				String(playerId || "unknown"),
				String(nickname || "unknown").slice(0, 16),
				String(reason || "unknown"),
				Math.max(1, Math.floor(severity)),
				JSON.stringify(details || {}),
				now
			);
		if (accountId) {
			this.db
				.prepare("UPDATE stats SET anti_cheat_flags = anti_cheat_flags + 1 WHERE account_id = ?")
				.run(accountId);
			if (banMs > 0) {
				this.db
					.prepare("UPDATE accounts SET banned_until = MAX(banned_until, ?) WHERE id = ?")
					.run(now + banMs, accountId);
			}
		}
	}

	getAntiCheatSummary() {
		const total = this.db.prepare("SELECT COUNT(*) AS count FROM anti_cheat_logs").get().count;
		const recent = this.db
			.prepare("SELECT reason, COUNT(*) AS count FROM anti_cheat_logs GROUP BY reason ORDER BY count DESC LIMIT 10")
			.all();
		return { totalFlags: total, byReason: recent };
	}

	getLeaderboard(limit = 10) {
		const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
		return this.db
			.prepare(`
				SELECT a.username, p.level, s.wins, s.kills, s.matches_played, s.damage_dealt
				FROM accounts a
				JOIN progress p ON p.account_id = a.id
				JOIN stats s ON s.account_id = a.id
				ORDER BY s.wins DESC, s.kills DESC, p.level DESC
				LIMIT ?
			`)
			.all(safeLimit)
			.map((r) => ({
				username: r.username,
				level: r.level,
				wins: r.wins,
				kills: r.kills,
				matchesPlayed: r.matches_played,
				damageDealt: r.damage_dealt
			}));
	}

	close() {
		this.db.close();
	}
}

module.exports = {
	GameDatabase,
	hashPassword,
	verifyPassword
};
