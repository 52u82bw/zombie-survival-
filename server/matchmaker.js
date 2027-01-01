"use strict";

const crypto = require("crypto");
const { BR_MAX_PLAYERS } = require("../shared/rules");
const { BattleRoyaleRoom } = require("./battleRoyaleRoom");

class Matchmaker {
	constructor(options = {}) {
		this.maxPlayers = Math.max(2, Math.min(BR_MAX_PLAYERS, Number(options.maxPlayers) || BR_MAX_PLAYERS));
		this.minPlayers = Math.max(
			2,
			Math.min(this.maxPlayers, Number(options.minPlayers || process.env.MATCH_MIN_PLAYERS) || 2)
		);
		this.countdownSec = Math.max(
			1,
			Math.min(60, Number(options.countdownSec || process.env.MATCH_COUNTDOWN_SEC) || 12)
		);
		this.antiCheat = options.antiCheat || null;
		this.onMatchComplete = options.onMatchComplete || null;
		this.rng = options.rng || Math.random;

		this.queue = [];
		this.queuedById = new Map();
		this.matches = new Map(); // matchId -> BattleRoyaleRoom
		this.countdownLeft = 0;
		this.countdownTimer = null;
	}

	enqueue(entry) {
		if (this.queuedById.has(entry.id)) {
			return { ok: true, count: this.queue.length };
		}
		if (entry.accountId) {
			const dup = this.queue.find((q) => q.accountId && q.accountId === entry.accountId);
			if (dup) return { error: "Account is already in matchmaking queue." };
		}
		this.queue.push(entry);
		this.queuedById.set(entry.id, entry);

		if (this.queue.length >= this.maxPlayers) {
			this.launchMatch();
		} else if (this.queue.length >= this.minPlayers && this.countdownTimer === null) {
			this.startCountdown();
		} else {
			this.broadcastQueueStatus();
		}
		return { ok: true, count: this.queue.length };
	}

	dequeue(playerId) {
		if (!this.queuedById.has(playerId)) return false;
		this.queuedById.delete(playerId);
		this.queue = this.queue.filter((q) => q.id !== playerId);
		if (this.queue.length < this.minPlayers && this.countdownTimer !== null) {
			clearInterval(this.countdownTimer);
			this.countdownTimer = null;
			this.countdownLeft = 0;
		}
		this.broadcastQueueStatus();
		return true;
	}

	startCountdown() {
		this.countdownLeft = this.countdownSec;
		this.broadcastQueueStatus();
		this.countdownTimer = setInterval(() => {
			this.countdownLeft -= 1;
			if (this.queue.length < this.minPlayers) {
				clearInterval(this.countdownTimer);
				this.countdownTimer = null;
				this.countdownLeft = 0;
				this.broadcastQueueStatus();
				return;
			}
			if (this.countdownLeft <= 0 || this.queue.length >= this.maxPlayers) {
				this.launchMatch();
				return;
			}
			this.broadcastQueueStatus();
		}, 1000);
	}

	launchMatch() {
		if (this.countdownTimer !== null) {
			clearInterval(this.countdownTimer);
			this.countdownTimer = null;
		}
		this.countdownLeft = 0;
		if (this.queue.length < this.minPlayers) return null;

		const batch = this.queue.splice(0, this.maxPlayers);
		for (const q of batch) this.queuedById.delete(q.id);

		const matchId = `BR-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
		const room = new BattleRoyaleRoom(matchId, batch, {
			antiCheat: this.antiCheat,
			onMatchComplete: this.onMatchComplete,
			rng: this.rng,
			onEmpty: (id) => {
				const existing = this.matches.get(id);
				if (existing) {
					existing.dispose();
					this.matches.delete(id);
				}
			}
		});
		this.matches.set(matchId, room);
		room.start();

		for (const q of batch) {
			if (q.onMatched) q.onMatched(matchId);
		}

		// If overflow players remain in queue (e.g. >100 queued), immediately continue arranging next match
		if (this.queue.length >= this.minPlayers) {
			this.startCountdown();
		} else {
			this.broadcastQueueStatus();
		}
		return room;
	}

	broadcastQueueStatus() {
		const payload = JSON.stringify({
			type: "queue_status",
			count: this.queue.length,
			maxPlayers: this.maxPlayers,
			minPlayers: this.minPlayers,
			countdownSec: this.countdownLeft
		});
		for (const q of this.queue) {
			q.send(payload);
		}
	}

	getMatch(matchId) {
		return this.matches.get(matchId) || null;
	}

	getStatus() {
		return {
			queued: this.queue.length,
			maxPlayers: this.maxPlayers,
			minPlayers: this.minPlayers,
			countdownSec: this.countdownLeft,
			activeMatches: this.matches.size
		};
	}

	dispose() {
		if (this.countdownTimer !== null) {
			clearInterval(this.countdownTimer);
			this.countdownTimer = null;
		}
		for (const match of this.matches.values()) match.dispose();
		this.matches.clear();
		this.queue = [];
		this.queuedById.clear();
	}
}

module.exports = { Matchmaker };
