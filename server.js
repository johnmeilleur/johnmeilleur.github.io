"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = Number(process.env.PORT) || 8765;
const HOST = "0.0.0.0";
const ROOT_DIR = __dirname;
const INDEX_PATH = path.join(ROOT_DIR, "index.html");
const DATA_PATH = path.join(ROOT_DIR, "friends-data.json");
const ONLINE_TTL_MS = 18000;

let store = { players: {}, requests: [], friendships: [] };
let fightRequests = [];
const FIGHT_TTL_MS = 90000;
const sseClients = new Set();

function loadStore() {
  try {
    if (fs.existsSync(DATA_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
      if (parsed && typeof parsed === "object") {
        store.players = parsed.players && typeof parsed.players === "object" ? parsed.players : {};
        store.requests = Array.isArray(parsed.requests) ? parsed.requests : [];
        store.friendships = Array.isArray(parsed.friendships) ? parsed.friendships : [];
      }
    }
  } catch (err) {
    console.warn("Could not load friends-data.json, starting fresh:", err.message);
  }
}

let saveTimer = null;
function saveStore(immediate = false) {
  const write = () => {
    saveTimer = null;
    try {
      const tmp = DATA_PATH + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
      fs.renameSync(tmp, DATA_PATH);
    } catch (err) {
      console.error("Failed to save friends-data.json:", err.message);
    }
  };
  if (immediate) {
    if (saveTimer) clearTimeout(saveTimer);
    write();
  } else if (!saveTimer) {
    saveTimer = setTimeout(write, 250);
  }
}

function getLanUrls() {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const list of Object.values(nets)) {
    if (!Array.isArray(list)) continue;
    for (const net of list) {
      if (net.family === "IPv4" && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    }
  }
  const ipRank = url => {
    if (url.includes("://192.168.")) return 0;
    if (url.includes("://10.")) return 1;
    if (/\/\/172\.(1[6-9]|2\d|3[01])\./.test(url)) return 2;
    return 3;
  };
  urls.sort((a, b) => ipRank(a) - ipRank(b));
  return urls;
}

function cleanName(raw) {
  return String(raw || "").trim().replace(/\s+/g, " ").slice(0, 14);
}

function cleanHero(raw) {
  return String(raw || "astra").trim().slice(0, 24) || "astra";
}

function isOnline(player) {
  return Boolean(player && Date.now() - (player.lastSeen || 0) < ONLINE_TTL_MS);
}

function hasFriendship(a, b) {
  return store.friendships.some(pair => (pair[0] === a && pair[1] === b) || (pair[0] === b && pair[1] === a));
}

function addFriendship(a, b) {
  if (!a || !b || a === b || hasFriendship(a, b)) return;
  store.friendships.push([a, b]);
}

function removeFriendship(a, b) {
  store.friendships = store.friendships.filter(pair => !((pair[0] === a && pair[1] === b) || (pair[0] === b && pair[1] === a)));
}

function getRelation(meId, otherId) {
  if (!meId || !otherId) return "none";
  if (hasFriendship(meId, otherId)) return "friend";
  if (store.requests.some(r => r.fromId === otherId && r.toId === meId)) return "incoming";
  if (store.requests.some(r => r.fromId === meId && r.toId === otherId)) return "outgoing";
  return "none";
}

function broadcastEvent(eventName, targetIds, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data || { ts: Date.now() })}\n\n`;
  for (const client of sseClients) {
    if (targetIds && client.playerId && !targetIds.includes(client.playerId)) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastUpdate(targetIds) {
  broadcastEvent("update", targetIds, { ts: Date.now() });
}

function pruneFightRequests() {
  const now = Date.now();
  fightRequests = fightRequests.filter(r => {
    if (r.status === "pending") return now - r.createdAt < FIGHT_TTL_MS;
    return now - (r.resolvedAt || r.createdAt) < 15000;
  });
}

function enrichFightRequest(r) {
  const fromP = store.players[r.fromId];
  const toP = store.players[r.toId];
  return {
    id: r.id,
    fromId: r.fromId,
    fromName: fromP ? fromP.name : r.fromName || "Player",
    fromHero: fromP ? (fromP.hero || "astra") : (r.fromHero || "astra"),
    toId: r.toId,
    toName: toP ? toP.name : r.toName || "Player",
    toHero: toP ? (toP.hero || "astra") : (r.toHero || "astra"),
    map: r.map || "meadow",
    status: r.status,
    createdAt: r.createdAt
  };
}

function getFightRequestsFor(meId) {
  pruneFightRequests();
  if (!meId) return { incoming: [], outgoing: [] };
  const incoming = [];
  const outgoing = [];
  for (const r of fightRequests) {
    if (r.status !== "pending") continue;
    if (r.toId === meId) incoming.push(enrichFightRequest(r));
    else if (r.fromId === meId) outgoing.push(enrichFightRequest(r));
  }
  return { incoming, outgoing };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 32 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function handlePlayersQuery(urlObj, res) {
  const meId = String(urlObj.searchParams.get("me") || "").trim();
  const query = String(urlObj.searchParams.get("q") || "").trim().toLowerCase();
  const allPlayers = Object.values(store.players);

  let friendCount = 0;
  let incomingCount = 0;
  const results = [];

  for (const p of allPlayers) {
    if (p.id === meId) continue;
    const relation = getRelation(meId, p.id);
    if (relation === "friend") friendCount++;
    if (relation === "incoming") incomingCount++;

    if (query) {
      const nameMatch = p.name.toLowerCase().includes(query);
      const heroMatch = (p.hero || "").toLowerCase().includes(query);
      if (!nameMatch && !heroMatch) continue;
    }

    results.push({
      id: p.id,
      name: p.name,
      hero: p.hero || "astra",
      online: isOnline(p),
      inMatch: Boolean(p.inMatch) && isOnline(p),
      lastSeen: p.lastSeen || 0,
      relation
    });
  }

  const rank = item => {
    if (item.relation === "incoming") return 0;
    if (item.relation === "friend" && item.online) return 1;
    if (item.relation === "friend") return 2;
    if (item.relation === "outgoing") return 3;
    if (item.online) return 4;
    return 5;
  };
  results.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    return a.name.localeCompare(b.name);
  });

  const incomingRequests = [];
  for (const r of store.requests) {
    if (r.toId !== meId) continue;
    const fromP = store.players[r.fromId];
    if (!fromP) continue;
    incomingRequests.push({
      id: fromP.id,
      name: fromP.name,
      hero: fromP.hero || "astra",
      online: isOnline(fromP)
    });
  }

  sendJson(res, 200, {
    players: results,
    incomingRequests,
    counts: {
      friends: friendCount,
      incoming: incomingCount,
      totalPlayers: allPlayers.length
    },
    fightRequests: getFightRequestsFor(meId),
    lanUrls: getLanUrls()
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    fs.readFile(INDEX_PATH, (err, data) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Could not read index.html");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(data);
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/events") {
    const playerId = String(urlObj.searchParams.get("playerId") || "").trim();
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    const client = { res, playerId };
    sseClients.add(client);
    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(client);
      }
    }, 15000);
    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients.delete(client);
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/players") {
    handlePlayersQuery(urlObj, res);
    return;
  }

  if (req.method === "POST" && pathname === "/api/register") {
    try {
      const body = await readJsonBody(req);
      const name = cleanName(body.name);
      if (!name) return sendJson(res, 400, { error: "Enter a player name first." });

      let id = typeof body.id === "string" && body.id.trim() ? body.id.trim().slice(0, 64) : "";
      if (!id) id = crypto.randomUUID();

      const conflict = Object.values(store.players).find(
        p => p.id !== id && p.name.toLowerCase() === name.toLowerCase()
      );
      if (conflict) {
        return sendJson(res, 409, { error: `The name "${name}" is already taken by another player.` });
      }

      const existing = store.players[id];
      const now = Date.now();
      store.players[id] = {
        id,
        name,
        hero: cleanHero(body.hero || (existing && existing.hero)),
        inMatch: Boolean(body.inMatch),
        createdAt: existing ? existing.createdAt : now,
        lastSeen: now
      };
      saveStore();
      broadcastUpdate(null);
      return sendJson(res, 200, { player: store.players[id], lanUrls: getLanUrls() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/heartbeat") {
    try {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const player = store.players[id];
      if (!player) return sendJson(res, 404, { error: "Player not registered" });
      const wasOnline = isOnline(player);
      const prevHero = player.hero;
      const prevInMatch = Boolean(player.inMatch);
      player.lastSeen = Date.now();
      if (body.hero) player.hero = cleanHero(body.hero);
      if (typeof body.inMatch === "boolean") player.inMatch = body.inMatch;
      if (!wasOnline || prevHero !== player.hero || prevInMatch !== player.inMatch) {
        broadcastUpdate(null);
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/friends/request") {
    try {
      const body = await readJsonBody(req);
      const fromId = String(body.fromId || "").trim();
      const toId = String(body.toId || "").trim();
      if (!fromId || !toId || fromId === toId) {
        return sendJson(res, 400, { error: "Invalid player IDs" });
      }
      if (!store.players[fromId] || !store.players[toId]) {
        return sendJson(res, 404, { error: "Player not found" });
      }
      if (hasFriendship(fromId, toId)) {
        return sendJson(res, 200, { status: "friend" });
      }
      // If the other player already requested us, auto-accept into a mutual friendship!
      const reverseIdx = store.requests.findIndex(r => r.fromId === toId && r.toId === fromId);
      if (reverseIdx !== -1) {
        store.requests.splice(reverseIdx, 1);
        addFriendship(fromId, toId);
        saveStore(true);
        broadcastUpdate([fromId, toId]);
        return sendJson(res, 200, { status: "friend" });
      }
      const already = store.requests.some(r => r.fromId === fromId && r.toId === toId);
      if (!already) {
        store.requests.push({
          id: crypto.randomUUID(),
          fromId,
          toId,
          createdAt: Date.now()
        });
        saveStore(true);
        const fromP = store.players[fromId];
        broadcastEvent("friend_request", [toId], {
          fromId,
          fromName: fromP ? fromP.name : "Player",
          fromHero: fromP ? (fromP.hero || "astra") : "astra"
        });
        broadcastUpdate([fromId, toId]);
      }
      return sendJson(res, 200, { status: "outgoing" });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/friends/respond") {
    try {
      const body = await readJsonBody(req);
      const playerId = String(body.playerId || "").trim();
      const fromId = String(body.fromId || "").trim();
      const action = String(body.action || "").trim();
      if (!playerId || !fromId || (action !== "accept" && action !== "decline")) {
        return sendJson(res, 400, { error: "Invalid response" });
      }
      const idx = store.requests.findIndex(r => r.fromId === fromId && r.toId === playerId);
      if (idx !== -1) store.requests.splice(idx, 1);
      if (action === "accept" && store.players[playerId] && store.players[fromId]) {
        addFriendship(playerId, fromId);
      }
      saveStore(true);
      const responder = store.players[playerId];
      broadcastEvent("friend_update", [fromId], {
        action,
        byId: playerId,
        byName: responder ? responder.name : "Player",
        byHero: responder ? (responder.hero || "astra") : "astra"
      });
      broadcastUpdate([playerId, fromId]);
      return sendJson(res, 200, { ok: true, status: action === "accept" ? "friend" : "none" });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/friends/remove") {
    try {
      const body = await readJsonBody(req);
      const playerId = String(body.playerId || "").trim();
      const otherId = String(body.otherId || "").trim();
      if (!playerId || !otherId) return sendJson(res, 400, { error: "Invalid player IDs" });
      removeFriendship(playerId, otherId);
      store.requests = store.requests.filter(
        r => !((r.fromId === playerId && r.toId === otherId) || (r.fromId === otherId && r.toId === playerId))
      );
      saveStore(true);
      broadcastUpdate([playerId, otherId]);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/fights/request") {
    try {
      const body = await readJsonBody(req);
      const fromId = String(body.fromId || "").trim();
      const toId = String(body.toId || "").trim();
      const map = String(body.map || "meadow").trim().slice(0, 24) || "meadow";
      if (!fromId || !toId || fromId === toId) {
        return sendJson(res, 400, { error: "Invalid player IDs" });
      }
      if (!store.players[fromId] || !store.players[toId]) {
        return sendJson(res, 404, { error: "Player not found" });
      }
      if (!hasFriendship(fromId, toId)) {
        return sendJson(res, 403, { error: "You must be friends first to send a fight request." });
      }
      pruneFightRequests();
      fightRequests = fightRequests.filter(
        r => !(r.status === "pending" && r.fromId === fromId && r.toId === toId)
      );
      const reqObj = {
        id: crypto.randomUUID(),
        fromId,
        toId,
        fromName: store.players[fromId].name,
        fromHero: store.players[fromId].hero || "astra",
        toName: store.players[toId].name,
        toHero: store.players[toId].hero || "astra",
        map,
        status: "pending",
        createdAt: Date.now()
      };
      fightRequests.push(reqObj);
      const enriched = enrichFightRequest(reqObj);
      broadcastEvent("fight_request", [toId], enriched);
      broadcastUpdate([fromId, toId]);
      return sendJson(res, 200, { ok: true, request: enriched });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/fights/respond") {
    try {
      const body = await readJsonBody(req);
      const playerId = String(body.playerId || "").trim();
      const requestId = String(body.requestId || "").trim();
      const action = String(body.action || "").trim();
      if (!playerId || !requestId || (action !== "accept" && action !== "decline")) {
        return sendJson(res, 400, { error: "Invalid fight response" });
      }
      pruneFightRequests();
      const reqObj = fightRequests.find(r => r.id === requestId && r.toId === playerId && r.status === "pending");
      if (!reqObj) {
        return sendJson(res, 404, { error: "Fight request expired or not found" });
      }
      reqObj.status = action === "accept" ? "accepted" : "declined";
      reqObj.resolvedAt = Date.now();
      const enriched = enrichFightRequest(reqObj);
      broadcastEvent("fight_update", [reqObj.fromId, reqObj.toId], enriched);
      broadcastUpdate([reqObj.fromId, reqObj.toId]);
      return sendJson(res, 200, { ok: true, request: enriched });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

loadStore();

server.listen(PORT, HOST, () => {
  console.log(`Starfall Showdown server running:`);
  console.log(`  Local: http://127.0.0.1:${PORT}`);
  for (const u of getLanUrls()) {
    console.log(`  Wi-Fi: ${u}`);
  }
});
