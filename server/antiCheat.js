"use strict";

// Server-side anti-cheat: detects tampered payloads, speed hacks, packet flooding,
// weapon-switch spam, forbidden/cheat commands, and inhuman aim-snap patterns.
const FORBIDDEN_INPUT_FIELDS = [
	"hp",
	"maxHp",
	"damage",
	"damageDealt",
	"x",
	"y",
	"kills",
	"coins",
	"winner",
	"winnerId",
	"ownerMode",
	"godMode",
	"admin",
	"level",
	"xp",
	"invuln",
	"spawnInvuln"
];

const WARN_THRESHOLD = 6;
const KICK_THRESHOLD = 12;
const TEMP_BAN_MS = 5 * 60 * 1000;
const MAX_INPUTS_PER_SEC = 90;
const MAX_WEAPON_SWAPS_PER_2SEC = 20;
const STRIKE_DECAY_MS = 12000;

class AntiCheatEngine {
	constructor(db = null) {
		this.db = db;
		this.trackers = new Map(); // playerId -> tracker
		this.totalFlags = 0;
		this.totalKicks = 0;
	}

	getOrCreate(playerId) {
		let tr = this.trackers.get(playerId);
		if (!tr) {
			tr = {
				strikes: 0,
				lastStrikeAt: 0,
				lastWarnAt: 0,
				inputTimestamps: [],
				swapTimestamps: [],
				aimSnapTimestamps: [],
				lastAim: null
			};
			this.trackers.set(playerId, tr);
		}
		return tr;
	}

	remove(playerId) {
		this.trackers.delete(playerId);
	}

	flag(player, reason, severity = 1, details = {}) {
		const now = Date.now();
		const tr = this.getOrCreate(player.id);
		if (tr.lastStrikeAt > 0 && now - tr.lastStrikeAt >= STRIKE_DECAY_MS) {
			const decaySteps = Math.floor((now - tr.lastStrikeAt) / STRIKE_DECAY_MS);
			tr.strikes = Math.max(0, tr.strikes - decaySteps);
		}
		tr.strikes += severity;
		tr.lastStrikeAt = now;
		this.totalFlags += 1;

		if (this.db) {
			try {
				this.db.logAntiCheat({
					accountId: player.accountId || null,
					playerId: player.id,
					nickname: player.nickname || "guest",
					reason,
					severity,
					details,
					banMs: tr.strikes >= KICK_THRESHOLD ? TEMP_BAN_MS : 0
				});
			} catch {
				// Never crash game loop if logging fails
			}
		}

		if (tr.strikes >= KICK_THRESHOLD) {
			this.totalKicks += 1;
			return { action: "kick", reason, strikes: tr.strikes };
		}
		if (tr.strikes >= WARN_THRESHOLD && now - tr.lastWarnAt > 2000) {
			tr.lastWarnAt = now;
			return { action: "warn", reason, strikes: tr.strikes };
		}
		return { action: "none", reason, strikes: tr.strikes };
	}

	inspectInput(player, payload, opponents = []) {
		const now = Date.now();
		const tr = this.getOrCreate(player.id);

		// 1. Packet flood check
		tr.inputTimestamps = tr.inputTimestamps.filter((t) => now - t < 1000);
		tr.inputTimestamps.push(now);
		if (tr.inputTimestamps.length > MAX_INPUTS_PER_SEC) {
			return {
				allow: false,
				verdict: this.flag(player, "packet_flood", 2, { rate: tr.inputTimestamps.length })
			};
		}

		// 2. Tampered / injected fields check
		for (const key of FORBIDDEN_INPUT_FIELDS) {
			if (Object.prototype.hasOwnProperty.call(payload, key)) {
				const verdict = this.flag(player, "tampered_payload", 3, { field: key });
				if (verdict.action === "kick") return { allow: false, verdict };
				return { allow: true, verdict };
			}
		}

		// 3. Invalid number / NaN / Infinity injection
		const mx = Number(payload.moveX);
		const my = Number(payload.moveY);
		const aim = Number(payload.aim);
		if (!Number.isFinite(mx) || !Number.isFinite(my) || (payload.aim !== undefined && !Number.isFinite(aim))) {
			const verdict = this.flag(player, "invalid_input_number", 2, {
				moveX: String(payload.moveX),
				moveY: String(payload.moveY)
			});
			return { allow: false, verdict };
		}

		// 4. Speed-hack input vector check (> unit length)
		const mag = Math.hypot(mx, my);
		if (Math.abs(mx) > 1.15 || Math.abs(my) > 1.15 || mag > 1.25) {
			const verdict = this.flag(player, "speed_hack_input", 2, { mag: Number(mag.toFixed(2)) });
			return { allow: true, verdict };
		}

		// 5. Aim-snap heuristic (large instant angular flip landing directly on an enemy)
		if (Number.isFinite(aim) && tr.lastAim !== null && opponents.length > 0) {
			let delta = Math.abs(aim - tr.lastAim);
			while (delta > Math.PI) delta = Math.abs(delta - Math.PI * 2);
			if (delta > 2.65) {
				const lockedOn = opponents.some((op) => {
					if (!op || op.hp <= 0) return false;
					const targetAngle = Math.atan2(op.y - player.y, op.x - player.x);
					let err = Math.abs(aim - targetAngle);
					while (err > Math.PI) err = Math.abs(err - Math.PI * 2);
					return err < 0.04;
				});
				if (lockedOn) {
					tr.aimSnapTimestamps = tr.aimSnapTimestamps.filter((t) => now - t < 10000);
					tr.aimSnapTimestamps.push(now);
					if (tr.aimSnapTimestamps.length >= 5) {
						tr.aimSnapTimestamps = [];
						const verdict = this.flag(player, "aim_snap_bot", 2, { delta: Number(delta.toFixed(2)) });
						return { allow: true, verdict };
					}
				}
			}
		}
		if (Number.isFinite(aim)) tr.lastAim = aim;

		return { allow: true, verdict: { action: "none" } };
	}

	inspectWeaponSwitch(player) {
		const now = Date.now();
		const tr = this.getOrCreate(player.id);
		tr.swapTimestamps = tr.swapTimestamps.filter((t) => now - t < 2000);
		tr.swapTimestamps.push(now);
		if (tr.swapTimestamps.length > MAX_WEAPON_SWAPS_PER_2SEC) {
			return {
				allow: false,
				verdict: this.flag(player, "weapon_swap_spam", 1, { count: tr.swapTimestamps.length })
			};
		}
		return { allow: true, verdict: { action: "none" } };
	}

	inspectForbiddenCommand(player, commandType) {
		return this.flag(player, "forbidden_command", 3, { type: String(commandType).slice(0, 32) });
	}

	getStats() {
		return {
			totalFlags: this.totalFlags,
			totalKicks: this.totalKicks,
			warnThreshold: WARN_THRESHOLD,
			kickThreshold: KICK_THRESHOLD,
			checks: [
				"tampered_payload",
				"speed_hack_input",
				"invalid_input_number",
				"packet_flood",
				"weapon_swap_spam",
				"aim_snap_bot",
				"forbidden_command"
			]
		};
	}
}

module.exports = {
	AntiCheatEngine,
	FORBIDDEN_INPUT_FIELDS,
	WARN_THRESHOLD,
	KICK_THRESHOLD
};
