"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const {
	ROOM_CODE_LENGTH,
	ROOM_CODE_ALPHABET,
	sanitizeNickname,
	sanitizeRoomCode
} = require("../shared/rules");
const { DuelRoom } = require("./duelRoom");

const MAX_ROOMS = 200;
const MAX_PAYLOAD_BYTES = 4096;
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

function createGameServer(options = {}) {
	const publicDir = path.resolve(options.publicDir || path.join(__dirname, "..", "public"));
	const rooms = new Map();
	const clients = new Map(); // ws -> { id, roomCode }

	const httpServer = http.createServer((req, res) => {
		const method = req.method || "GET";
		if (method !== "GET" && method !== "HEAD") {
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Method Not Allowed");
			return;
		}

		const parsedUrl = new URL(req.url || "/", "http://localhost");
		let pathname = "/";
		try {
			pathname = decodeURIComponent(parsedUrl.pathname);
		} catch {
			res.writeHead(400);
			res.end("Bad Request");
			return;
		}

		if (pathname === "/health") {
			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				"X-Content-Type-Options": "nosniff"
			});
			res.end(
				JSON.stringify({
					ok: true,
					rooms: rooms.size,
					players: clients.size
				})
			);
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

	function leaveCurrentRoom(state, reason = "left") {
		if (!state.roomCode) return;
		const room = rooms.get(state.roomCode);
		state.roomCode = null;
		if (room) {
			room.removePlayer(state.id, reason);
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
			roomCode: null
		};
		ws.isAlive = true;
		clients.set(ws, state);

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
				case "create_room": {
					const nickname = sanitizeNickname(msg.nickname);
					if (!nickname) {
						sendJson(ws, { type: "error", message: "Enter a nickname (1–16 characters)." });
						return;
					}
					if (rooms.size >= MAX_ROOMS && !state.roomCode) {
						sendJson(ws, { type: "error", message: "Server is busy. Try again shortly." });
						return;
					}
					leaveCurrentRoom(state, "left");
					const code = generateRoomCode(rooms);
					const room = new DuelRoom(code, onEmptyRoom, { rng: options.rng });
					rooms.set(code, room);
					const sendRaw = (raw) => {
						if (ws.readyState === WebSocket.OPEN) ws.send(raw);
					};
					const res = room.addPlayer(state.id, nickname, sendRaw);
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
					const nickname = sanitizeNickname(msg.nickname);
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
					leaveCurrentRoom(state, "left");
					const sendRaw = (raw) => {
						if (ws.readyState === WebSocket.OPEN) ws.send(raw);
					};
					const res = room.addPlayer(state.id, nickname, sendRaw);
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
					leaveCurrentRoom(state, "left");
					sendJson(ws, { type: "room_left" });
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
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (room) room.applyInput(state.id, msg);
					break;
				}
				case "weapon": {
					if (!state.roomCode) return;
					const room = rooms.get(state.roomCode);
					if (room) room.selectOrBuyWeapon(state.id, msg.weaponId);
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
					sendJson(ws, { type: "pong", ts: Number(msg.ts) || Date.now() });
					break;
				}
				default:
					// Unknown message types (including any spoofed cheat/owner commands) are silently ignored.
					break;
			}
		});

		ws.on("close", () => {
			leaveCurrentRoom(state, "disconnect");
			clients.delete(ws);
		});

		ws.on("error", () => {
			leaveCurrentRoom(state, "disconnect");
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
		for (const room of rooms.values()) room.dispose();
		rooms.clear();
		for (const ws of wss.clients) ws.terminate();
		await new Promise((resolve) => wss.close(() => resolve()));
		await new Promise((resolve) => httpServer.close(() => resolve()));
	}

	return { httpServer, wss, rooms, listen, close };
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
