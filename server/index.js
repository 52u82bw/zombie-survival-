"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const {
	ROOM_CODE_LENGTH,
	ROOM_CODE_ALPHABET,
	SKINS,
	SKIN_ORDER,
	sanitizeNickname,
	sanitizeRoomCode
} = require("../shared/rules");
const { GameDatabase } = require("./db");
const { AntiCheatEngine } = require("./antiCheat");
const { DuelRoom } = require("./duelRoom");
const { Matchmaker } = require("./matchmaker");

const MAX_ROOMS = 200;
const MAX_PAYLOAD_BYTES = 4096;
const MAX_JSON_BODY = 16384;
const HEARTBEAT_MS = 25000;

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".webp": "image/webp"
};

function generateRoomCode(existingRooms) {
	for (let attempt = 0; attempt < 100; attempt++) {
		let code = "";
		for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
			code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
		}
		if (!existingRooms.has(code)) return code;
	}
	throw new Error("Could not allocate a unique room code");
}

function sendJson(ws, obj) {
	if (ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(obj));
	}
}

const ITCH_FRAME_ANCESTORS = "frame-ancestors 'self' https://itch.io https://*.itch.io https://itch.zone https://*.itch.zone";

function respondJson(res, status, obj, extraHeaders = {}) {
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"X-Content-Type-Options": "nosniff",
		...extraHeaders
	});
	res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_JSON_BODY) {
				req.destroy();
				reject(new Error("Payload too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				reject(new Error("Invalid JSON"));
			}
		});
		req.on("error", reject);
	});
}

function extractBearerToken(req) {
	const auth = req.headers.authorization || "";
	if (typeof auth === "string" && auth.startsWith("Bearer ")) {
		return auth.slice(7).trim();
	}
	return "";
}

function createGameServer(options = {}) {
	const publicDir = path.resolve(options.publicDir || path.join(__dirname, "..", "public"));
	const db = options.db || new GameDatabase(options.dbPath);
	const antiCheat = new AntiCheatEngine(db);
	const rooms = new Map();
	const clients = new Map(); // ws -> state

	const onMatchComplete = (accountId, result) => {
		return db.recordMatchResult(accountId, result);
	};

	const matchmaker = new Matchmaker({
		maxPlayers: options.maxMatchPlayers,
		minPlayers: options.minMatchPlayers,
		countdownSec: options.countdownSec,
		antiCheat,
		onMatchComplete,
		rng: options.rng
	});

	async function handleApiRequest(req, res, pathname, method) {
		try {
			if (pathname === "/api/auth/register" && method === "POST") {
				const body = await readJsonBody(req);
				const result = db.register(body.username, body.password);
				if (result.error) return respondJson(res, 400, { error: result.error });
				return respondJson(res, 201, result);
			}
			if (pathname === "/api/auth/login" && method === "POST") {
				const body = await readJsonBody(req);
				const result = db.login(body.username, body.password);
				if (result.error) return respondJson(res, 401, { error: result.error });
				return respondJson(res, 200, result);
			}
			if (pathname === "/api/auth/logout" && method === "POST") {
				db.logout(extractBearerToken(req));
				return respondJson(res, 200, { ok: true });
			}
			if (pathname === "/api/me" && method === "GET") {
				const acct = db.getAccountByToken(extractBearerToken(req));
				if (!acct) return respondJson(res, 401, { error: "Not signed in." });
				return respondJson(res, 200, { profile: db.getProfile(acct.id) });
			}
			if (pathname === "/api/shop" && method === "GET") {
				return respondJson(res, 200, {
					items: SKIN_ORDER.map((id) => SKINS[id])
				});
			}
			if (pathname === "/api/shop/buy" && method === "POST") {
				const acct = db.getAccountByToken(extractBearerToken(req));
				if (!acct) return respondJson(res, 401, { error: "Sign in to buy items." });
				const body = await readJsonBody(req);
				const result = db.buyItem(acct.id, body.itemId);
				if (result.error) return respondJson(res, 400, { error: result.error });
				return respondJson(res, 200, result);
			}
			if (pathname === "/api/inventory/equip" && method === "POST") {
				const acct = db.getAccountByToken(extractBearerToken(req));
				if (!acct) return respondJson(res, 401, { error: "Sign in to equip items." });
				const body = await readJsonBody(req);
				const result = db.equipItem(acct.id, body.itemId);
				if (result.error) return respondJson(res, 400, { error: result.error });
				return respondJson(res, 200, result);
			}
			if (pathname === "/api/progress/solo" && method === "POST") {
				const acct = db.getAccountByToken(extractBearerToken(req));
				if (!acct) return respondJson(res, 401, { error: "Not signed in." });
				const body = await readJsonBody(req);
				const saved = db.recordSoloProgress(acct.id, body);
				return respondJson(res, 200, saved);
			}
			if (pathname === "/api/leaderboard" && method === "GET") {
				return respondJson(res, 200, { entries: db.getLeaderboard(10) });
			}
			if (pathname === "/api/matchmaking/status" && method === "GET") {
				return respondJson(res, 200, matchmaker.getStatus());
			}
			if (pathname === "/api/anticheat/status" && method === "GET") {
				return respondJson(res, 200, {
					...antiCheat.getStats(),
					logged: db.getAntiCheatSummary()
				});
			}
			return respondJson(res, 404, { error: "API endpoint not found." });
		} catch (err) {
			return respondJson(res, 400, { error: err.message || "Bad request." });
		}
	}

	const httpServer = http.createServer((req, res) => {
		const method = req.method || "GET";
		const parsedUrl = new URL(req.url || "/", "http://localhost");
		let pathname = "/";
		try {
			pathname = decodeURIComponent(parsedUrl.pathname);
		} catch {
			res.writeHead(400);
			res.end("Bad Request");
			return;
		}

		if (pathname.startsWith("/api/")) {
			handleApiRequest(req, res, pathname, method);
			return;
		}

		if (pathname === "/health") {
			const corsHeaders = {
				"Access-Control-Allow-Origin": "*",
				"Access-Control-Allow-Methods": "GET, HEAD, OPTIONS"
			};
			if (method === "OPTIONS") {
				res.writeHead(204, corsHeaders);
				res.end();
				return;
			}
			if (method !== "GET" && method !== "HEAD") {
				res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Method Not Allowed");
				return;
			}
			return respondJson(res, 200, {
				ok: true,
				rooms: rooms.size,
				players: clients.size,
				matchmaking: matchmaker.getStatus(),
				antiCheatFlags: antiCheat.totalFlags
			}, corsHeaders);
		}

		if (method !== "GET" && method !== "HEAD") {
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Method Not Allowed");
			return;
		}

		if (pathname === "/favicon.ico") {
			res.writeHead(204);
			res.end();
			return;
		}

		const requestedPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
		const resolvedPath = path.resolve(publicDir, requestedPath);
		if (resolvedPath !== publicDir && !resolvedPath.startsWith(publicDir + path.sep)) {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Forbidden");
			return;
		}

		fs.stat(resolvedPath, (err, stat) => {
			if (err || !stat.isFile()) {
				res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Not Found");
				return;
			}
			const ext = path.extname(resolvedPath).toLowerCase();
			const contentType = MIME_TYPES[ext] || "application/octet-stream";
			res.writeHead(200, {
				"Content-Type": contentType,
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": ITCH_FRAME_ANCESTORS,
				"Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300"
			});
			if (method === "HEAD") {
				res.end();
				return;
			}
			fs.createReadStream(resolvedPath).pipe(res);
		});
	});

	const wss = new WebSocketServer({
		server: httpServer,
		path: "/ws",
		maxPayload: MAX_PAYLOAD_BYTES
	});

	function leaveEverything(state, reason = "left") {
		matchmaker.dequeue(state.id);
		if (state.brMatchId) {
			const br = matchmaker.getMatch(state.brMatchId);
			state.brMatchId = null;
			if (br) br.removePlayer(state.id);
		}
		if (state.roomCode) {
			const room = rooms.get(state.roomCode);
			state.roomCode = null;
			if (room) room.removePlayer(state.id, reason);
		}
	}

	const onEmptyRoom = (code) => {
		const room = rooms.get(code);
		if (room) {
			room.dispose();
			rooms.delete(code);
		}
	};

	wss.on("connection", (ws) => {
		const state = {
			id: crypto.randomUUID(),
			accountId: null,
			username: null,
			skinId: "skin_teal",
			roomCode: null,
			brMatchId: null
		};
		ws.isAlive = true;
		clients.set(ws, state);

		const kickSocket = (reason) => {
			sendJson(ws, { type: "anti_cheat_kick", reason });
			try { ws.close(4008, "Anti-cheat violation"); } catch {}
		};

		ws.on("pong", () => {
			ws.isAlive = true;
		});

		sendJson(ws, { type: "welcome", playerId: state.id });

		ws.on("message", (data, isBinary) => {
			if (isBinary) return;
			let msg;
			try {
				msg = JSON.parse(data.toString("utf8"));
			} catch {
				sendJson(ws, { type: "error", message: "Invalid message format." });
				return;
			}
			if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

			switch (msg.type) {
				case "auth": {
					const acct = db.getAccountByToken(typeof msg.token === "string" ? msg.token : "");
					if (!acct) {
						state.accountId = null;
						state.username = null;
						sendJson(ws, { type: "auth_result", ok: false, error: "Invalid or expired session." });
						return;
					}
					if (acct.banned_until > Date.now()) {
						sendJson(ws, { type: "auth_result", ok: false, error: "Account temporarily suspended." });
						return;
					}
					const profile = db.getProfile(acct.id);
					state.accountId = acct.id;
					state.username = acct.username;
					state.skinId = (profile && profile.progress.equippedSkin) || "skin_teal";
					sendJson(ws, { type: "auth_result", ok: true, profile });
					break;
				}
				case "create_room": {
					const nickname = sanitizeNickname(msg.nickname || state.username || "");
					if (!nickname) {
						sendJson(ws, { type: "error", message: "Enter a nickname (1–16 characters)." });
						return;
					}
					if (rooms.size >= MAX_ROOMS && !state.roomCode) {
						sendJson(ws, { type: "error", message: "Server is busy. Try again shortly." });
						return;
					}
					leaveEverything(state, "left");
					const code = generateRoomCode(rooms);
					const room = new DuelRoom(code, onEmptyRoom, {
						rng: options.rng,
						antiCheat,
						onMatchComplete
					});
					rooms.set(code, room);
					const sendRaw = (raw) => {
						if (ws.readyState === WebSocket.OPEN) ws.send(raw);
					};
					const skinDef = SKINS[state.skinId] || SKINS.skin_teal;
					const res = room.addPlayer(state.id, nickname, sendRaw, {
						accountId: state.accountId,
						skinColor: skinDef.color,
						kick: kickSocket
					});
					if (res.error) {
						rooms.delete(code);
						sendJson(ws, { type: "error", message: res.error });
						return;
					}
					state.roomCode = code;
					sendJson(ws, {
						type: "room_joined",
						roomCode: code,
						playerId: state.id,
						slot: res.player.slot,
						isHost: true
					});
					break;
				}
				case "join_room": {
					const code = sanitizeRoomCode(msg.code);
					if (!code) {
						sendJson(ws, { type: "error", message: "Enter a valid 6-character room code." });
						return;
					}
					const nickname = sanitizeNickname(msg.nickname || state.username || "");
					if (!nickname) {
						sendJson(ws, { type: "error", message: "Enter a nickname (1–16 characters)." });
						return;
					}
					const room = rooms.get(code);
					if (!room) {
						sendJson(ws, { type: "error", message: "Room not found. Check the code or invite link." });
						return;
					}
					if (state.roomCode === code) return;
					if (room.isFull()) {
						sendJson(ws, { type: "error", message: "That room is already full (2/2 players)." });
						return;
					}
					if (room.phase !== "lobby") {
						sendJson(ws, { type: "error", message: "That match has already started." });
						return;
					}
					leaveEverything(state, "left");
					const sendRaw = (raw) => {
						if (ws.readyState === WebSocket.OPEN) ws.send(raw);
					};
					const skinDef = SKINS[state.skinId] || SKINS.skin_coral;
					const res = room.addPlayer(state.id, nickname, sendRaw, {
						accountId: state.accountId,
						skinColor: state.accountId ? skinDef.color : "#ff8a5b",
						kick: kickSocket
					});
					if (res.error) {
						sendJson(ws, { type: "error", message: res.error });
						return;
					}
					state.roomCode = code;
					sendJson(ws, {
						type: "room_joined",
						roomCode: code,
						playerId: state.id,
						slot: res.player.slot,
						isHost: room.hostId === state.id
					});
					break;
				}
				case "leave_room": {
					leaveEverything(state, "left");
					sendJson(ws, { type: "room_left" });
					break;
				}
				case "queue_join": {
					const nickname = sanitizeNickname(msg.nickname || state.username || "");
					if (!nickname) {
						sendJson(ws, { type: "error", message: "Enter a nickname (1–16 characters)." });
						return;
					}
					if (state.accountId) {
						const prof = db.getProfile(state.accountId);
						if (prof && prof.bannedUntil > Date.now()) {
							sendJson(ws, { type: "error", message: "Account temporarily suspended by anti-cheat." });
							return;
						}
						if (prof) state.skinId = prof.progress.equippedSkin || "skin_teal";
					}
					leaveEverything(state, "left");
					const sendRaw = (raw) => {
						if (ws.readyState === WebSocket.OPEN) ws.send(raw);
					};
					const qRes = matchmaker.enqueue({
						id: state.id,
						accountId: state.accountId,
						nickname,
						skinId: state.skinId,
						send: sendRaw,
						kick: kickSocket,
						onMatched: (matchId) => {
							state.brMatchId = matchId;
						}
					});
					if (qRes.error) sendJson(ws, { type: "error", message: qRes.error });
					break;
				}
				case "queue_leave": {
					matchmaker.dequeue(state.id);
					if (state.brMatchId) {
						const br = matchmaker.getMatch(state.brMatchId);
						state.brMatchId = null;
						if (br) br.removePlayer(state.id);
					}
					sendJson(ws, { type: "queue_left" });
					break;
				}
				case "ready": {
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (room) room.setReady(state.id, msg.ready);
					break;
				}
				case "start": {
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (!room) return;
					const res = room.requestStart(state.id);
					if (res.error) sendJson(ws, { type: "error", message: res.error });
					break;
				}
				case "rematch": {
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (room) room.requestRematch(state.id);
					break;
				}
				case "input": {
					if (state.brMatchId) {
						const br = matchmaker.getMatch(state.brMatchId);
						if (br) br.applyInput(state.id, msg);
						return;
					}
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (room) room.applyInput(state.id, msg);
					break;
				}
				case "weapon": {
					if (state.brMatchId) {
						const br = matchmaker.getMatch(state.brMatchId);
						if (br) br.selectWeapon(state.id, msg.weaponId);
						return;
					}
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (room) room.selectWeapon(state.id, msg.weaponId);
					break;
				}
				case "chat": {
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (!room) return;
					const res = room.handleChat(state.id, msg.text);
					if (res.error) sendJson(ws, { type: "error", message: res.error });
					break;
				}
				case "ping": {
					sendJson(ws, { type: "pong", ts: Number(msg.ts) || Date.now(), serverTime: Date.now() });
					break;
				}
				default: {
					// Record unknown/cheat command attempts in anti-cheat engine
					const verdict = antiCheat.inspectForbiddenCommand(
						{ id: state.id, accountId: state.accountId, nickname: state.username || "guest" },
						msg.type
					);
					if (verdict.action === "warn") {
						sendJson(ws, { type: "anti_cheat_warning", reason: verdict.reason, strikes: verdict.strikes });
					} else if (verdict.action === "kick") {
						kickSocket(verdict.reason);
					}
					break;
				}
			}
		});

		ws.on("close", () => {
			leaveEverything(state, "disconnect");
			antiCheat.remove(state.id);
			clients.delete(ws);
		});

		ws.on("error", () => {
			leaveEverything(state, "disconnect");
			antiCheat.remove(state.id);
			clients.delete(ws);
		});
	});

	const heartbeat = setInterval(() => {
		for (const ws of wss.clients) {
			if (!ws.isAlive) {
				ws.terminate();
				continue;
			}
			ws.isAlive = false;
			ws.ping();
		}
	}, HEARTBEAT_MS);

	async function listen(port = Number(process.env.PORT) || 3000, host = "0.0.0.0") {
		await new Promise((resolve, reject) => {
			httpServer.once("error", reject);
			httpServer.listen(port, host, () => {
				httpServer.removeListener("error", reject);
				resolve();
			});
		});
		return httpServer.address();
	}

	async function close() {
		clearInterval(heartbeat);
		matchmaker.dispose();
		for (const room of rooms.values()) room.dispose();
		rooms.clear();
		for (const ws of wss.clients) ws.terminate();
		await new Promise((resolve) => wss.close(() => resolve()));
		await new Promise((resolve) => httpServer.close(() => resolve()));
		if (!options.db) db.close();
	}

	return { httpServer, wss, rooms, db, antiCheat, matchmaker, listen, close };
}

if (require.main === module) {
	const port = Number(process.env.PORT) || 3000;
	const srv = createGameServer();
	srv.listen(port).then((addr) => {
		const actualPort = typeof addr === "object" && addr ? addr.port : port;
		console.log(`Zombie Survival: Last Night server running at http://localhost:${actualPort}`);
	});
}

module.exports = { createGameServer };
