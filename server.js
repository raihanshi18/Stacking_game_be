const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const os = require('os');

const app = express();
app.use(express.json());

// ─── CORS ─────────────────────────────
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ─── Utils ────────────────────────────
const getLocalIP = () => {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const i of nets[name]) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return '127.0.0.1';
};

const getRoomId = () => getLocalIP().split('.').pop();

const generatePlayerId = () => Math.random().toString(36).substring(2, 10);

const getRoomPlayers = (id) =>
  (rooms[id]?.players ?? []).map(p => ({
    id: p.id,
    username: p.username,
    score: p.score,
    isReady: p.isReady,
  }));

const broadcast = (roomId, msg) => {
  const data = JSON.stringify(msg);
  for (const [ws, info] of wsClients) {
    if (info.roomId === roomId && ws.readyState === WebSocket.OPEN) {
      ws.send(data);
    }
  }
};

// ─── State ────────────────────────────
const rooms = {};
const wsClients = new Map();

// ─── REST ─────────────────────────────
app.get('/room-id', (req, res) => {
  res.json({ roomId: getRoomId(), serverIp: getLocalIP() });
});

app.post('/create-room', (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'username required' });

  const roomId = getRoomId();

  if (rooms[roomId] && ['waiting','playing','countdown'].includes(rooms[roomId].status)) {
    return res.status(409).json({ error: `Room ${roomId} sudah ada`, roomId });
  }

  const playerId = generatePlayerId();
  rooms[roomId] = {
    id: roomId,
    host: playerId,
    players: [{ id: playerId, username, score: 0, isReady: false }],
    status: 'waiting',
  };

  console.log(`[ROOM] Created: ${roomId}`);
  res.json({ roomId, playerId });
});

app.post('/join-room', (req, res) => {
  const { username, roomId } = req.body;
  if (!username || !roomId) return res.status(400).json({ error: 'username & roomId required' });

  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Room tidak ditemukan' });
  if (room.status !== 'waiting') return res.status(400).json({ error: 'Game sudah dimulai' });
  if (room.players.length >= 4) return res.status(400).json({ error: 'Room penuh' });

  const playerId = generatePlayerId();
  room.players.push({ id: playerId, username, score: 0, isReady: false });

  res.json({ roomId, playerId });
});

app.get('/room/:roomId', (req, res) => {
  const room = rooms[req.params.roomId];
  if (!room) return res.status(404).json({ error: 'Room tidak ditemukan' });

  res.json({
    roomId: room.id,
    status: room.status,
    playerCount: room.players.length,
    players: getRoomPlayers(room.id),
  });
});

// ─── WebSocket ────────────────────────
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    const { type, roomId, playerId, username } = msg;
    const room = rooms[roomId];

    switch (type) {

      case 'JOIN_ROOM': {
        if (!room) return ws.send(JSON.stringify({ type: 'ERROR', message: 'Room tidak ditemukan' }));

        let player = room.players.find(p => p.id === playerId);

        if (!player && username) {
          player = room.players.find(p => p.username === username);

          if (player) player.id = playerId || player.id;
          else if (room.allowedUsernames?.includes(username)) {
            const id = playerId || generatePlayerId();
            player = { id, username, score: 0, isReady: false };
            room.players.push(player);
          }
        }

        if (!player) return ws.send(JSON.stringify({ type: 'ERROR', message: 'Player tidak dikenal' }));

        if (player._disconnectTimer) {
          clearTimeout(player._disconnectTimer);
          delete player._disconnectTimer;
        }

        wsClients.set(ws, { roomId, playerId: player.id, username: player.username });

        ws.send(JSON.stringify({
          type: 'ROOM_JOINED',
          roomId,
          playerId: player.id,
          isHost: room.host === player.id,
          players: getRoomPlayers(roomId),
        }));

        broadcast(roomId, { type: 'PLAYER_LIST', players: getRoomPlayers(roomId) });
        break;
      }

      case 'START_GAME': {
        if (!room || room.host !== playerId || room.status !== 'waiting') return;

        room.status = 'countdown';
        room.players.forEach(p => p.score = 0);

        broadcast(roomId, { type: 'COUNTDOWN_START' });

        let count = 3;
        const timer = setInterval(() => {
          broadcast(roomId, { type: 'COUNTDOWN_TICK', value: count-- });
          if (count < 0) {
            clearInterval(timer);
            room.status = 'playing';
            broadcast(roomId, { type: 'GAME_START' });
          }
        }, 1000);
        break;
      }

      case 'SCORE_UPDATE': {
        if (!room || room.status !== 'playing') return;

        const player = room.players.find(p => p.id === playerId);
        if (player) player.score = msg.score ?? 0;

        broadcast(roomId, {
          type: 'LEADERBOARD',
          players: getRoomPlayers(roomId).sort((a, b) => b.score - a.score),
        });
        break;
      }

      case 'PLAYER_GAME_OVER': {
        if (!room) return;

        const player = room.players.find(p => p.id === playerId);
        if (player) {
          player.score = msg.score ?? player.score;
          player.isReady = true;
        }

        broadcast(roomId, {
          type: 'PLAYER_FINISHED',
          playerId,
          username: player?.username,
          score: player?.score,
        });

        if (room.players.every(p => p.isReady)) {
          room.status = 'finished';
          const leaderboard = [...room.players]
            .sort((a, b) => b.score - a.score)
            .map((p, i) => ({ rank: i + 1, username: p.username, score: p.score }));

          broadcast(roomId, { type: 'GAME_OVER', leaderboard });
        }
        break;
      }

      case 'RESET_ROOM': {
        if (!room || room.host !== playerId) return;

        room.status = 'waiting';
        room.players.forEach(p => { p.score = 0; p.isReady = false; });
        room.allowedUsernames = room.players.map(p => p.username);

        broadcast(roomId, { type: 'ROOM_RESET', players: getRoomPlayers(roomId) });
        break;
      }

      case 'LEAVE_ROOM': {
        if (!room) return;

        room.players = room.players.filter(p => p.id !== playerId);
        broadcast(roomId, { type: 'PLAYER_LEFT', playerId, players: getRoomPlayers(roomId) });

        if (!room.players.length) delete rooms[roomId];
        break;
      }

      case 'PING':
        ws.send(JSON.stringify({ type: 'PONG' }));
        break;
    }
  });

  ws.on('close', () => {
    const info = wsClients.get(ws);
    if (info) wsClients.delete(ws);
  });
});

// ─── Start ────────────────────────────
const PORT = process.env.PORT || 3000;

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log(`🚀 Server: http://${ip}:${PORT}`);
  console.log(`WS: ws://${ip}:${PORT} | Room: ${getRoomId()}`);
});