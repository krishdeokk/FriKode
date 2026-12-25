/**
 * FriKode Zero-Backend Yjs Sync Provider (MQTT over WSS + BroadcastChannel)
 *
 * Replaces the unreliable public y-websocket demo server (demos.yjs.dev, which
 * frequently returns 504) for static deployments such as GitHub Pages.
 *
 * Connects over standard WSS using MQTT 3.1.1 with automatic broker failover:
 *   1. wss://broker.emqx.io:8084/mqtt
 *   2. wss://broker.hivemq.com:8884/mqtt
 *
 * Exposes the subset of WebsocketProvider's API used by FriKode & y-codemirror:
 *   - provider.awareness (clientID, getLocalState, setLocalState, setLocalStateField, getStates, on, off)
 *   - provider.synced
 *   - provider.on("sync" | "synced" | "status" | "connection-error" | "connection-close", fn)
 *   - provider.connect() / disconnect() / destroy()
 */

import * as Y from "../vendor/yjs.bundle.mjs";

const DEFAULT_BROKERS = [
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker.hivemq.com:8884/mqtt",
];

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

const TOPIC_PREFIX = "frikode/v1/";
const KEEP_ALIVE_SEC = 30;
const PING_INTERVAL_MS = 20000;
const AWARENESS_HEARTBEAT_MS = 12000;
const AWARENESS_TIMEOUT_MS = 35000;
const INITIAL_SYNC_GRACE_MS = 900;

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder("utf-8");

function encodeRemainingLength(length) {
  const bytes = [];
  let x = length;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return bytes;
}

function encodeMqttString(str) {
  const utf8 = utf8Enc.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

function concatBytes(...arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function buildMqttPacket(fixedHeaderByte, body) {
  const rem = encodeRemainingLength(body.length);
  const out = new Uint8Array(1 + rem.length + body.length);
  out[0] = fixedHeaderByte;
  out.set(rem, 1);
  out.set(body, 1 + rem.length);
  return out;
}

function buildConnectPacket(clientId) {
  const varHeader = concatBytes(
    encodeMqttString("MQTT"),
    new Uint8Array([0x04, 0x02, (KEEP_ALIVE_SEC >> 8) & 0xff, KEEP_ALIVE_SEC & 0xff])
  );
  const payload = encodeMqttString(clientId);
  return buildMqttPacket(0x10, concatBytes(varHeader, payload));
}

function buildSubscribePacket(packetId, topic) {
  const body = concatBytes(
    new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]),
    encodeMqttString(topic),
    new Uint8Array([0x00])
  );
  return buildMqttPacket(0x82, body);
}

function buildPublishPacket(topic, payloadStr) {
  const body = concatBytes(encodeMqttString(topic), utf8Enc.encode(payloadStr));
  return buildMqttPacket(0x30, body);
}

const PKT_PINGREQ = new Uint8Array([0xc0, 0x00]);
const PKT_DISCONNECT = new Uint8Array([0xe0, 0x00]);

function sanitizeTopicSegment(roomName) {
  return String(roomName || "default")
    .trim()
    .replace(/[#+\0\r\n]+/g, "_")
    .replace(/\s+/g, "_");
}

function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function base64ToUint8(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

class SimpleEmitter {
  constructor() {
    this._listeners = new Map();
  }

  on(event, fn) {
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(fn);
    return this;
  }

  off(event, fn) {
    const set = this._listeners.get(event);
    if (set) set.delete(fn);
    return this;
  }

  emit(event, args = []) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(...args);
      } catch (err) {
        console.warn(`[FriKode Relay] Listener error on "${event}":`, err);
      }
    }
  }

  destroy() {
    this._listeners.clear();
  }
}

export class RelayAwareness extends SimpleEmitter {
  constructor(doc) {
    super();
    this.doc = doc;
    this.clientID = doc.clientID;
    this.states = new Map();
    this.meta = new Map();
    this.states.set(this.clientID, {});
    this.meta.set(this.clientID, { clock: 0, lastUpdated: Date.now() });
  }

  getLocalState() {
    return this.states.get(this.clientID) || null;
  }

  getStates() {
    return this.states;
  }

  setLocalState(state) {
    const prev = this.states.get(this.clientID);
    const meta = this.meta.get(this.clientID) || { clock: 0, lastUpdated: Date.now() };
    meta.clock += 1;
    meta.lastUpdated = Date.now();
    this.meta.set(this.clientID, meta);

    if (state === null) {
      this.states.delete(this.clientID);
      if (prev !== undefined) {
        const diff = { added: [], updated: [], removed: [this.clientID] };
        this.emit("update", [diff, "local"]);
        this.emit("change", [diff, "local"]);
      }
      return;
    }

    const isNew = prev === undefined;
    this.states.set(this.clientID, state);
    const diff = {
      added: isNew ? [this.clientID] : [],
      updated: isNew ? [] : [this.clientID],
      removed: [],
    };
    this.emit("update", [diff, "local"]);
    this.emit("change", [diff, "local"]);
  }

  setLocalStateField(field, value) {
    const current = this.getLocalState();
    const next = current ? { ...current } : {};
    next[field] = value;
    this.setLocalState(next);
  }

  applyRemoteState(clientId, state, clock = 0) {
    if (clientId === this.clientID) return;
    const now = Date.now();
    const prevMeta = this.meta.get(clientId);

    if (state === null || state === undefined) {
      if (this.states.has(clientId)) {
        this.states.delete(clientId);
        this.meta.set(clientId, { clock: Math.max(clock, prevMeta?.clock || 0), lastUpdated: now });
        const diff = { added: [], updated: [], removed: [clientId] };
        this.emit("update", [diff, "remote"]);
        this.emit("change", [diff, "remote"]);
      }
      return;
    }

    const prevState = this.states.get(clientId);
    const prevClock = prevMeta?.clock || 0;
    // Ignore stale out-of-order awareness updates (e.g. slow MQTT arriving after fast WebRTC)
    if (prevState !== undefined && clock > 0 && prevClock > 0 && clock < prevClock) {
      return;
    }
    const prevJson = prevState ? JSON.stringify(prevState) : null;
    const nextJson = JSON.stringify(state);
    this.states.set(clientId, state);
    this.meta.set(clientId, { clock: Math.max(clock, prevClock), lastUpdated: now });

    if (prevState === undefined) {
      const diff = { added: [clientId], updated: [], removed: [] };
      this.emit("update", [diff, "remote"]);
      this.emit("change", [diff, "remote"]);
    } else if (prevJson !== nextJson) {
      const diff = { added: [], updated: [clientId], removed: [] };
      this.emit("update", [diff, "remote"]);
      this.emit("change", [diff, "remote"]);
    }
  }

  pruneStale(timeoutMs = AWARENESS_TIMEOUT_MS) {
    const now = Date.now();
    const removed = [];
    for (const [cid, meta] of this.meta.entries()) {
      if (cid === this.clientID) continue;
      if (this.states.has(cid) && now - meta.lastUpdated > timeoutMs) {
        this.states.delete(cid);
        removed.push(cid);
      }
    }
    if (removed.length > 0) {
      const diff = { added: [], updated: [], removed };
      this.emit("update", [diff, "remote"]);
      this.emit("change", [diff, "remote"]);
    }
  }

  clearRemoteStates() {
    const removed = [];
    for (const cid of Array.from(this.states.keys())) {
      if (cid !== this.clientID) {
        this.states.delete(cid);
        removed.push(cid);
      }
    }
    if (removed.length > 0) {
      const diff = { added: [], updated: [], removed };
      this.emit("update", [diff, "remote"]);
      this.emit("change", [diff, "remote"]);
    }
  }
}

export class MqttYjsProvider extends SimpleEmitter {
  constructor(roomName, doc, { brokers = DEFAULT_BROKERS, connect = true, maxBackoffTime = 3000, enableP2P = true } = {}) {
    super();
    this.roomname = roomName;
    this.topic = `${TOPIC_PREFIX}${sanitizeTopicSegment(roomName)}`;
    this.doc = doc;
    this.brokers = brokers.slice();
    this.brokerIndex = 0;
    this.maxBackoffTime = maxBackoffTime;
    this.enableP2P = enableP2P;
    this.awareness = new RelayAwareness(doc);

    this.ws = null;
    this.wsconnected = false;
    this.subscribed = false;
    this.shouldConnect = connect;
    this._synced = false;
    this._destroyed = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._heartbeatTimer = null;
    this._syncGraceTimer = null;
    this._rxBuffer = new Uint8Array(0);
    this._packetId = 1;
    this._bc = null;
    this._peerClientId = `fk_${Math.random().toString(36).slice(2, 10)}_${doc.clientID}`;
    this._rtcPeers = new Map(); // remoteClientId -> { pc, dc, pendingIce, open }
    this._knownPeers = new Set(); // remote doc.clientIDs seen in this room

    this._onDocUpdate = (update, origin) => {
      if (origin === this || this._destroyed) return;
      // Piggyback local awareness so text & cursor arrive in the exact same frame
      this._publishFast({
        t: "upd",
        sid: this.doc.clientID,
        u: uint8ToBase64(update),
        a: this.awareness.getLocalState(),
        c: this._getLocalClock(),
      });
    };
    this.doc.on("update", this._onDocUpdate);

    this._onAwarenessUpdate = (_diff, origin) => {
      if (origin !== "local" || this._destroyed) return;
      this._broadcastLocalAwareness();
    };
    this.awareness.on("update", this._onAwarenessUpdate);

    this._onUnload = () => {
      try {
        this._publish({ t: "aw", sid: this.doc.clientID, a: null, c: this._getLocalClock() });
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(PKT_DISCONNECT);
        }
      } catch (_) {}
    };
    if (typeof window !== "undefined") {
      window.addEventListener("beforeunload", this._onUnload);
      window.addEventListener("unload", this._onUnload);
    }

    if (connect) this.connect();
  }

  get synced() {
    return this._synced;
  }

  set synced(val) {
    if (this._synced !== val) {
      this._synced = val;
      this.emit("synced", [val]);
      this.emit("sync", [val]);
    }
  }

  _getLocalClock() {
    return this.awareness.meta.get(this.doc.clientID)?.clock || 0;
  }

  _connectBroadcastChannel() {
    if (this._bc || typeof BroadcastChannel === "undefined") return;
    try {
      this._bc = new BroadcastChannel(`frikode-yjs-${this.topic}`);
      this._bc.onmessage = (ev) => {
        if (ev && ev.data) this._handleMessage(ev.data);
      };
    } catch (_) {}
  }

  _disconnectBroadcastChannel() {
    if (this._bc) {
      try {
        this._bc.close();
      } catch (_) {}
      this._bc = null;
    }
  }

  _publish(msgObj) {
    const payload = JSON.stringify(msgObj);
    if (this._bc) {
      try {
        this._bc.postMessage(payload);
      } catch (_) {}
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.subscribed) {
      try {
        this.ws.send(buildPublishPacket(this.topic, payload));
      } catch (err) {
        console.warn("[FriKode Relay] Publish failed:", err);
      }
    }
  }

  _publishFast(msgObj) {
    const payload = JSON.stringify(msgObj);
    if (this._bc) {
      try {
        this._bc.postMessage(payload);
      } catch (_) {}
    }
    let openDcCount = 0;
    const openPeerIds = new Set();
    for (const [remoteId, entry] of this._rtcPeers.entries()) {
      if (entry.dc && entry.dc.readyState === "open") {
        try {
          entry.dc.send(payload);
          openDcCount++;
          openPeerIds.add(remoteId);
        } catch (_) {}
      }
    }
    // Only fall back to MQTT when no P2P channel covers every known remote peer
    let needsMqtt = openDcCount === 0;
    if (!needsMqtt) {
      for (const knownId of this._knownPeers) {
        if (!openPeerIds.has(knownId)) {
          needsMqtt = true;
          break;
        }
      }
    }
    if (needsMqtt && this.ws && this.ws.readyState === WebSocket.OPEN && this.subscribed) {
      try {
        this.ws.send(buildPublishPacket(this.topic, payload));
      } catch (err) {
        console.warn("[FriKode Relay] Publish failed:", err);
      }
    }
  }

  _broadcastLocalAwareness() {
    const localState = this.awareness.getLocalState();
    this._publishFast({
      t: "aw",
      sid: this.doc.clientID,
      a: localState,
      c: this._getLocalClock(),
    });
  }

  _ensureRtcPeer(remoteId, isOfferer) {
    if (!this.enableP2P || typeof RTCPeerConnection === "undefined" || this._destroyed || remoteId === this.doc.clientID) {
      return null;
    }
    const existing = this._rtcPeers.get(remoteId);
    if (existing) {
      return existing;
    }
    let pc;
    try {
      pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    } catch (_) {
      return null;
    }
    const entry = { pc, dc: null, pendingIce: [], open: false };
    this._rtcPeers.set(remoteId, entry);

    const attachChannel = (dc) => {
      entry.dc = dc;
      dc.onopen = () => {
        entry.open = true;
        // Send a fresh state sync over the fast direct channel
        try {
          const fullUpdate = Y.encodeStateAsUpdate(this.doc);
          dc.send(JSON.stringify({
            t: "sync_res",
            sid: this.doc.clientID,
            to: remoteId,
            u: uint8ToBase64(fullUpdate),
            a: this.awareness.getLocalState(),
            c: this._getLocalClock(),
          }));
        } catch (_) {}
      };
      dc.onmessage = (ev) => {
        if (ev && ev.data) this._handleMessage(ev.data);
      };
      dc.onclose = () => {
        entry.open = false;
        if (entry.dc === dc) entry.dc = null;
      };
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate && !this._destroyed) {
        this._publish({
          t: "rtc_ice",
          sid: this.doc.clientID,
          to: remoteId,
          cand: ev.candidate,
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this._closeRtcPeer(remoteId);
      }
    };

    if (isOfferer) {
      try {
        const dc = pc.createDataChannel("frikode-yjs", { ordered: true });
        attachChannel(dc);
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() => {
            if (!this._destroyed && pc.localDescription) {
              this._publish({
                t: "rtc_offer",
                sid: this.doc.clientID,
                to: remoteId,
                sdp: pc.localDescription,
              });
            }
          })
          .catch(() => this._closeRtcPeer(remoteId));
      } catch (_) {
        this._closeRtcPeer(remoteId);
        return null;
      }
    } else {
      pc.ondatachannel = (ev) => {
        if (ev.channel) attachChannel(ev.channel);
      };
    }

    return entry;
  }

  _closeRtcPeer(remoteId) {
    const entry = this._rtcPeers.get(remoteId);
    if (!entry) return;
    this._rtcPeers.delete(remoteId);
    try {
      if (entry.dc) entry.dc.close();
    } catch (_) {}
    try {
      if (entry.pc) entry.pc.close();
    } catch (_) {}
  }

  _closeAllRtcPeers() {
    for (const remoteId of Array.from(this._rtcPeers.keys())) {
      this._closeRtcPeer(remoteId);
    }
  }

  _flushPendingIce(entry) {
    if (!entry || !entry.pc || !entry.pc.remoteDescription) return;
    while (entry.pendingIce.length > 0) {
      const cand = entry.pendingIce.shift();
      entry.pc.addIceCandidate(cand).catch(() => {});
    }
  }

  sendSignal(payload) {
    this._publish({
      t: "sig",
      sid: this.doc.clientID,
      p: payload,
    });
  }

  _requestSync() {
    this._publish({
      t: "sync_req",
      sid: this.doc.clientID,
      a: this.awareness.getLocalState(),
      c: this._getLocalClock(),
    });
  }

  _handleMessage(rawPayload) {
    if (this._destroyed) return;
    let msg;
    try {
      msg = typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload;
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.sid === this.doc.clientID) return;
    this._knownPeers.add(msg.sid);

    if (msg.t === "rtc_offer" && msg.to === this.doc.clientID && msg.sdp) {
      const entry = this._ensureRtcPeer(msg.sid, false);
      if (entry) {
        entry.pc.setRemoteDescription(msg.sdp)
          .then(() => {
            this._flushPendingIce(entry);
            return entry.pc.createAnswer();
          })
          .then((answer) => entry.pc.setLocalDescription(answer))
          .then(() => {
            if (!this._destroyed && entry.pc.localDescription) {
              this._publish({
                t: "rtc_answer",
                sid: this.doc.clientID,
                to: msg.sid,
                sdp: entry.pc.localDescription,
              });
            }
          })
          .catch(() => this._closeRtcPeer(msg.sid));
      }
      return;
    }

    if (msg.t === "rtc_answer" && msg.to === this.doc.clientID && msg.sdp) {
      const entry = this._rtcPeers.get(msg.sid);
      if (entry && entry.pc.signalingState === "have-local-offer") {
        entry.pc.setRemoteDescription(msg.sdp)
          .then(() => this._flushPendingIce(entry))
          .catch(() => this._closeRtcPeer(msg.sid));
      }
      return;
    }

    if (msg.t === "rtc_ice" && msg.to === this.doc.clientID && msg.cand) {
      const entry = this._rtcPeers.get(msg.sid) || this._ensureRtcPeer(msg.sid, false);
      if (entry) {
        if (entry.pc.remoteDescription) {
          entry.pc.addIceCandidate(msg.cand).catch(() => {});
        } else {
          entry.pendingIce.push(msg.cand);
        }
      }
      return;
    }

    if (msg.t === "sync_req") {
      if (msg.a !== undefined) {
        this.awareness.applyRemoteState(msg.sid, msg.a, msg.c || 0);
      }
      if (this.doc.clientID > msg.sid) {
        this._ensureRtcPeer(msg.sid, true);
      }
      try {
        const fullUpdate = Y.encodeStateAsUpdate(this.doc);
        this._publish({
          t: "sync_res",
          sid: this.doc.clientID,
          to: msg.sid,
          u: uint8ToBase64(fullUpdate),
          a: this.awareness.getLocalState(),
          c: this._getLocalClock(),
        });
      } catch (err) {
        console.warn("[FriKode Relay] Failed to encode sync_res:", err);
      }
      return;
    }

    if (msg.t === "sync_res") {
      // Apply document state BEFORE awareness so cursor positions resolve immediately
      if (msg.u) {
        try {
          Y.applyUpdate(this.doc, base64ToUint8(msg.u), this);
        } catch (err) {
          console.warn("[FriKode Relay] Failed to apply sync_res:", err);
        }
      }
      if (msg.a !== undefined) {
        this.awareness.applyRemoteState(msg.sid, msg.a, msg.c || 0);
      }
      if (this.doc.clientID > msg.sid) {
        this._ensureRtcPeer(msg.sid, true);
      }
      if (this._syncGraceTimer) {
        clearTimeout(this._syncGraceTimer);
        this._syncGraceTimer = null;
      }
      if (!this.synced) {
        this.synced = true;
      }
      return;
    }

    if (msg.t === "upd" && msg.u) {
      // Apply text update BEFORE cursor awareness so the caret lands on the exact new character
      try {
        Y.applyUpdate(this.doc, base64ToUint8(msg.u), this);
      } catch (err) {
        console.warn("[FriKode Relay] Failed to apply update:", err);
      }
      if (msg.a !== undefined) {
        this.awareness.applyRemoteState(msg.sid, msg.a, msg.c || 0);
      }
      const peerState = this.awareness.getStates().get(msg.sid);
      this.emit("remote-activity", [{ clientId: msg.sid, state: peerState }]);
      return;
    }

    if (msg.t === "aw") {
      this.awareness.applyRemoteState(msg.sid, msg.a, msg.c || 0);
      if (msg.a === null) {
        this._knownPeers.delete(msg.sid);
        this._closeRtcPeer(msg.sid);
      }
      return;
    }

    if (msg.t === "sig" && msg.p !== undefined) {
      this.emit("signal", [msg.p, msg.sid]);
    }
  }

  _consumeRxBytes(chunk) {
    this._rxBuffer = concatBytes(this._rxBuffer, chunk);
    while (this._rxBuffer.length >= 2) {
      const header = this._rxBuffer[0];
      const pktType = header & 0xf0;

      // Decode MQTT variable-byte remaining length
      let multiplier = 1;
      let remLen = 0;
      let idx = 1;
      let complete = false;
      while (idx < this._rxBuffer.length && idx <= 4) {
        const encoded = this._rxBuffer[idx++];
        remLen += (encoded & 0x7f) * multiplier;
        if ((encoded & 0x80) === 0) {
          complete = true;
          break;
        }
        multiplier *= 128;
      }
      if (!complete) return;

      const totalLen = idx + remLen;
      if (this._rxBuffer.length < totalLen) return;

      const body = this._rxBuffer.subarray(idx, totalLen);
      this._rxBuffer = this._rxBuffer.subarray(totalLen);

      if (pktType === 0x20) {
        // CONNACK
        const returnCode = body.length >= 2 ? body[1] : 1;
        if (returnCode === 0) {
          const pid = this._packetId++;
          if (this._packetId > 65000) this._packetId = 1;
          try {
            this.ws.send(buildSubscribePacket(pid, this.topic));
          } catch (_) {}
        } else {
          console.warn("[FriKode Relay] MQTT CONNACK rejected:", returnCode);
          if (this.ws) this.ws.close();
        }
      } else if (pktType === 0x90) {
        // SUBACK
        if (!this.subscribed) {
          this.subscribed = true;
          this.wsconnected = true;
          this._reconnectAttempts = 0;
          this.emit("status", [{ status: "connected" }]);
          this._broadcastLocalAwareness();
          this._requestSync();
          if (this._syncGraceTimer) clearTimeout(this._syncGraceTimer);
          this._syncGraceTimer = setTimeout(() => {
            this._syncGraceTimer = null;
            if (!this._destroyed && !this.synced) {
              this.synced = true;
            }
          }, INITIAL_SYNC_GRACE_MS);
        }
      } else if (pktType === 0x30) {
        // PUBLISH
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        const qos = (header >> 1) & 0x03;
        let payloadStart = 2 + topicLen + (qos > 0 ? 2 : 0);
        if (payloadStart > body.length) continue;
        const payloadBytes = body.subarray(payloadStart);
        const payloadStr = utf8Dec.decode(payloadBytes);
        this._handleMessage(payloadStr);
      }
      // 0xD0 PINGRESP is ignored safely
    }
  }

  _clearTimers() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._syncGraceTimer) {
      clearTimeout(this._syncGraceTimer);
      this._syncGraceTimer = null;
    }
  }

  _openSocket() {
    if (this._destroyed || !this.shouldConnect || this.ws) return;
    const brokerUrl = this.brokers[this.brokerIndex % this.brokers.length];
    this._rxBuffer = new Uint8Array(0);
    this.subscribed = false;

    let ws;
    try {
      ws = new WebSocket(brokerUrl, ["mqtt"]);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      this.emit("connection-error", [err, this]);
      this._scheduleReconnect(true);
      return;
    }

    this.ws = ws;
    this.emit("status", [{ status: "connecting" }]);

    ws.onopen = () => {
      if (this.ws !== ws || this._destroyed) {
        ws.close();
        return;
      }
      try {
        const cid = `${this._peerClientId}_${Math.floor(Math.random() * 9999)}`;
        ws.send(buildConnectPacket(cid));
      } catch (_) {}

      if (this._pingTimer) clearInterval(this._pingTimer);
      this._pingTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(PKT_PINGREQ);
          } catch (_) {}
        }
      }, PING_INTERVAL_MS);

      if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = setInterval(() => {
        this.awareness.pruneStale();
        if (this.subscribed) {
          this._broadcastLocalAwareness();
        }
      }, AWARENESS_HEARTBEAT_MS);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || this._destroyed) return;
      if (ev.data instanceof ArrayBuffer) {
        this._consumeRxBytes(new Uint8Array(ev.data));
      }
    };

    ws.onerror = (err) => {
      this.emit("connection-error", [err, this]);
    };

    ws.onclose = (ev) => {
      this.emit("connection-close", [ev, this]);
      if (this.ws !== ws) return;
      this.ws = null;
      this.subscribed = false;
      if (this._pingTimer) {
        clearInterval(this._pingTimer);
        this._pingTimer = null;
      }
      if (this._heartbeatTimer) {
        clearInterval(this._heartbeatTimer);
        this._heartbeatTimer = null;
      }
      if (this.wsconnected) {
        this.wsconnected = false;
        this.synced = false;
        this.awareness.clearRemoteStates();
        this.emit("status", [{ status: "disconnected" }]);
      }
      if (this.shouldConnect && !this._destroyed) {
        this._scheduleReconnect(true);
      }
    };
  }

  _scheduleReconnect(rotateBroker = false) {
    if (this._reconnectTimer || this._destroyed || !this.shouldConnect) return;
    if (rotateBroker && this.brokers.length > 1) {
      this.brokerIndex = (this.brokerIndex + 1) % this.brokers.length;
    }
    this._reconnectAttempts += 1;
    const delay = Math.min(Math.pow(2, this._reconnectAttempts) * 200, this.maxBackoffTime);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._openSocket();
    }, delay);
  }

  connect() {
    if (this._destroyed) return;
    this.shouldConnect = true;
    this._connectBroadcastChannel();
    if (!this.ws) {
      this._openSocket();
    }
    // Also announce over BroadcastChannel so same-browser tabs sync instantaneously.
    this._broadcastLocalAwareness();
    this._requestSync();
  }

  disconnect() {
    this.shouldConnect = false;
    this._clearTimers();
    this._closeAllRtcPeers();
    this._knownPeers.clear();
    if (this.ws) {
      const sock = this.ws;
      try {
        if (sock.readyState === WebSocket.OPEN) {
          this._publish({ t: "aw", sid: this.doc.clientID, a: null, c: this._getLocalClock() });
          sock.send(PKT_DISCONNECT);
        }
      } catch (_) {}
      this.ws = null;
      this.subscribed = false;
      try {
        sock.close();
      } catch (_) {}
    }
    this._disconnectBroadcastChannel();
    if (this.wsconnected) {
      this.wsconnected = false;
      this.synced = false;
      this.emit("status", [{ status: "disconnected" }]);
    }
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.disconnect();
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", this._onUnload);
      window.removeEventListener("unload", this._onUnload);
    }
    this.doc.off("update", this._onDocUpdate);
    this.awareness.off("update", this._onAwarenessUpdate);
    this.awareness.destroy();
    super.destroy();
  }
}
