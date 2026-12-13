// 서버 없이 방 만들기/참가를 처리하는 통신 계층.
// - 방장 기기가 "은행" 역할을 합니다. 방 상태와 규칙 계산은 방장 기기에서만 일어납니다.
// - 기기들 사이의 메시지는 무료 공개 MQTT 중계 서버(브로커)를 통해 주고받습니다.
// - 방 상태는 브로커에 retained 메시지로 남아서, 새로 들어온 사람도 바로 받아 봅니다.
(function (root) {
  'use strict';

  const G = root.MarbleGame;
  const PREFIX = 'everybodys-marble-bank/v1';
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
  ];
  const REQUEST_TIMEOUT = 10000;
  const HOST_PING_MS = 3000;    // 방장 기기가 3초마다 "살아 있어요" 신호
  const HOST_DEAD_MS = 15000;   // 15초 동안 신호가 없으면 '방장 연결 끊김'
  const LISTING_EVERY = 10;     // 방 목록 정보는 30초마다 갱신
  const LISTING_FRESH_MS = 90000; // 90초 넘게 소식이 없는 방은 목록에서 숨김

  function rand(n) {
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  function topic(code, sub) {
    return `${PREFIX}/${code}/${sub}`;
  }
  function listingTopic(code) {
    return `${PREFIX}/rooms/${code}`;
  }
  function brokerList(hint) {
    const custom = new URLSearchParams(location.search).get('broker');
    if (custom) return [custom];
    if (hint && BROKERS.includes(hint)) return [hint, ...BROKERS.filter((b) => b !== hint)];
    return BROKERS.slice();
  }
  function friendlyError(message, extra) {
    const e = new Error(message);
    e.data = extra || {};
    return e;
  }

  // 브로커에 연결 (실패하면 reject)
  function connectBroker(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const client = root.mqtt.connect(url, {
        clientId: 'mb_' + rand(6),
        clean: true,
        keepalive: 20,
        reconnectPeriod: 1000,
        connectTimeout: timeoutMs || 8000,
      });
      const timer = setTimeout(() => {
        client.end(true);
        reject(new Error('timeout'));
      }, (timeoutMs || 8000) + 500);
      client.once('connect', () => {
        clearTimeout(timer);
        resolve(client);
      });
    });
  }

  // ---- 같이 쓰는 연결 ----
  // 중계 서버마다 연결을 하나만 열어 두고, 쓰는 곳이 하나도 없을 때만 닫음
  const pool = {};
  function acquire(url, timeoutMs) {
    let e = pool[url];
    if (!e || e.dead) {
      e = pool[url] = { refs: 0, dead: false, closeTimer: null };
      e.p = connectBroker(url, timeoutMs || 6000).then(
        (c) => {
          c.on('end', () => { e.dead = true; });
          c.__pool = e;
          return c;
        },
        (err) => { e.dead = true; throw err; },
      );
    }
    e.refs++;
    clearTimeout(e.closeTimer);
    return e.p;
  }
  function release(client) {
    const e = client && client.__pool;
    if (!e) return client && client.end(true);
    e.refs = Math.max(0, e.refs - 1);
    // 곧 다시 쓸 수 있으니 바로 닫지 않고 잠깐 기다림
    if (!e.refs) e.closeTimer = setTimeout(() => { if (!e.refs) { e.dead = true; client.end(true); } }, 20000);
  }
  // 가장 먼저 쓸 중계 서버에 미리 연결해 둠 (처음 화면이 뜨자마자)
  function warmUp() {
    const url = brokerList()[0];
    acquire(url).then((c) => release(c), () => {});
  }

  // 방 상태(retained)가 있는지 잠깐 기다려 확인
  function peekRoom(client, code, waitMs) {
    return new Promise((resolve) => {
      const t = topic(code, 'state');
      let done = false;
      const onMsg = (tp, payload) => {
        if (tp !== t || done) return;
        finish(payload && payload.length ? safeParse(payload) : null);
      };
      const finish = (v) => {
        done = true;
        clearTimeout(timer);
        client.removeListener('message', onMsg);
        client.unsubscribe(t);
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), waitMs);
      client.on('message', onMsg);
      client.subscribe(t, { qos: 1 });
    });
  }

  // 방이 있는지 찾기: 저장된 방 상태, 방장 기기의 신호(ping), 방 목록 정보 중 하나라도 오면 있는 것
  // (중계 서버가 저장된 상태를 늦게 주거나 못 줄 때도 방장이 살아 있으면 들어갈 수 있게)
  function findRoom(client, code, waitMs) {
    return new Promise((resolve) => {
      const ts = { [topic(code, 'state')]: 'state', [topic(code, 'ping')]: 'ping', [listingTopic(code)]: 'listing' };
      let done = false;
      let seen = null;
      const onMsg = (tp, payload) => {
        const kind = ts[tp];
        if (!kind || done) return;
        if (!payload || !payload.length) return; // 닫힌 방
        if (kind === 'state') {
          const st = safeParse(payload);
          if (st && st.state) return finish({ state: st });
          return;
        }
        if (kind === 'listing') {
          const info = safeParse(payload);
          if (!info || Date.now() - (info.at || 0) > LISTING_FRESH_MS || info.status === 'ended') return;
        }
        // 방장이 살아 있음: 저장된 상태가 곧 올 수 있으니 조금만 더 기다렸다가
        if (!seen) {
          seen = kind;
          setTimeout(() => finish({ alive: true }), 1200);
        }
      };
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.removeListener('message', onMsg);
        client.unsubscribe(Object.keys(ts));
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), waitMs);
      client.on('message', onMsg);
      client.subscribe(Object.keys(ts), { qos: 1 });
    });
  }

  function safeParse(buf) {
    try {
      return JSON.parse(typeof buf === 'string' ? buf : new TextDecoder().decode(buf));
    } catch {
      return null;
    }
  }

  // ---- 방장 데이터(이 기기에만 저장) ----
  function hostKey(code) {
    return 'marble-host-' + code;
  }
  function loadHost(code) {
    try {
      return JSON.parse(localStorage.getItem(hostKey(code)));
    } catch {
      return null;
    }
  }
  // 저장 공간이 꽉 차면(지난 방들이 쌓여서) 오래된 방장 정보부터 지우고 다시 저장. 저장되면 true
  function saveHost(code, data) {
    const text = JSON.stringify(data);
    for (let tries = 0; tries < 30; tries++) {
      try {
        localStorage.setItem(hostKey(code), text);
        return true;
      } catch {
        if (!pruneHosts(code, 1)) return false;
      }
    }
    return false;
  }
  // 다른 방들의 방장 정보 중 오래된 것부터 지움 (keep: 지금 방, max: 지울 개수). 지웠으면 true
  function pruneHosts(keep, max, olderThanMs) {
    const list = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith('marble-host-') || k === hostKey(keep)) continue;
        let at = 0;
        try { const d = JSON.parse(localStorage.getItem(k)); at = (d && d.room && d.room.updatedAt) || 0; } catch {}
        list.push([k, at]);
      }
    } catch { return false; }
    list.sort((a, b) => a[1] - b[1]);
    let n = 0;
    for (const [k, at] of list) {
      if (n >= max || (olderThanMs && Date.now() - at < olderThanMs)) break;
      try { localStorage.removeItem(k); n++; } catch {}
    }
    return n > 0;
  }
  // 처음 열 때: 3일 넘게 안 쓴 방장 정보는 정리
  try {
    const cur = JSON.parse(localStorage.getItem('marble-session') || 'null');
    pruneHosts(cur && cur.code, 1000, 3 * 24 * 3600 * 1000);
  } catch {}
  function dropHost(code) {
    try {
      localStorage.removeItem(hostKey(code));
    } catch {}
  }

  // ---- 연결 ----
  class Connection {
    constructor(session, handlers) {
      this.s = session;
      this.h = handlers;
      this.client = null;
      this.pending = new Map();
      this.lastHostAt = 0;
      this.rev = -1;
      this.connected = false;
      this.closed = false;
      this.host = null; // 방장일 때 { room, tokens, seen, rev }
    }

    async open(client) {
      const s = this.s;
      if (s.host) {
        this.host = loadHost(s.code);
        if (!this.host) throw friendlyError('이 기기에 방장 정보가 없습니다.', { code: 'NO_ROOM' });
        this.host.seen = this.host.seen || {};
        this.host.rev = this.host.rev || 0;
      }
      this.client = client || (await acquire(s.broker));
      const c = this.client;
      const down = () => {
        this.connected = false;
        this.status();
      };
      this.handlers = {
        connect: () => {
          this.connected = true;
          if (this.host) this.publishState();
          else this.askState();
          this.status();
        },
        close: down,
        offline: down,
        message: (t, payload) => this.onMessage(t, payload),
      };
      for (const [ev, fn] of Object.entries(this.handlers)) c.on(ev, fn);
      this.connected = c.connected;

      const subs = [topic(s.code, 'state'), topic(s.code, 'ping'), topic(s.code, 'res/' + s.cid)];
      if (this.host) subs.push(topic(s.code, 'req'));
      this.subs = subs;
      c.subscribe(subs, { qos: 1 });

      if (this.host) {
        this.publishState();
        this.pingTimer = setInterval(() => this.ping(), HOST_PING_MS);
      } else this.askState();
      this.watchTimer = setInterval(() => this.status(), 2000);
      // 화면을 다시 켜거나 인터넷이 돌아오면 바로 다시 연결
      this.wake = () => {
        if (this.closed || document.visibilityState === 'hidden') return;
        if (!c.connected) c.reconnect();
        else if (this.host) this.publishState();
      };
      document.addEventListener('visibilitychange', this.wake);
      window.addEventListener('online', this.wake);
      window.addEventListener('focus', this.wake);
      this.status();
    }

    // 참가자: 방장에게 방 상태를 보내 달라고 함 (저장된 상태가 안 오면 화면이 '연결 중'에 머물지 않게)
    askState() {
      setTimeout(() => {
        if (this.closed || this.rev >= 0) return;
        this.request('sync', {}).catch(() => {});
      }, 1500);
    }

    status() {
      if (!this.h.onStatus) return;
      const hostAlive = this.host ? true : Date.now() - this.lastHostAt < HOST_DEAD_MS;
      this.h.onStatus({ connected: this.connected, hostAlive });
    }

    onMessage(t, payload) {
      const s = this.s;
      if (t === topic(s.code, 'state')) {
        if (!payload || !payload.length) {
          // 방장이 방을 닫음
          if (!this.host) this.h.onClosed && this.h.onClosed();
          return;
        }
        const msg = safeParse(payload);
        if (!msg || !msg.state) return;
        // 저장돼 있던(retained) 옛 상태는 방장이 살아 있다는 뜻이 아님
        if (msg.at) this.lastHostAt = Math.max(this.lastHostAt, Math.min(Date.now(), msg.at + 2000));
        if (this.host) return; // 방장은 자기 상태를 직접 씀
        if (msg.rev < this.rev && msg.epoch === this.epoch) return;
        this.rev = msg.rev;
        this.epoch = msg.epoch;
        this.h.onState(msg.state);
        this.status();
        return;
      }
      if (t === topic(s.code, 'ping')) {
        this.lastHostAt = Date.now();
        this.status();
        return;
      }
      if (t === topic(s.code, 'res/' + s.cid)) {
        const msg = safeParse(payload);
        if (!msg) return;
        const p = this.pending.get(msg.reqId);
        if (!p) return;
        this.pending.delete(msg.reqId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(friendlyError(msg.error, msg.extra));
        return;
      }
      if (this.host && t === topic(s.code, 'req')) {
        const req = safeParse(payload);
        if (!req || !req.reqId || !req.cid) return;
        const res = this.handle(req);
        this.client.publish(topic(s.code, 'res/' + req.cid), JSON.stringify(res), { qos: 1 });
      }
    }

    // ---- 방장: 요청 처리 ----
    handle(req) {
      const H = this.host;
      if (H.seen[req.reqId]) return H.seen[req.reqId]; // 같은 요청이 두 번 와도 한 번만 처리
      let res;
      try {
        const room = H.room;
        if (req.kind === 'join') {
          // 같은 이름으로 다시 들어오면 그 사람으로 이어서 함 (튕겼을 때)
          const old = G.findByName(room, req.name);
          if (old && old.bot) throw new G.GameError('컴퓨터 플레이어 이름으로는 들어올 수 없어요.');
          if (old && old.id === room.hostId) throw new G.GameError('방장 이름으로는 다른 기기에서 들어올 수 없어요. 방장 기기에서 다시 열어 주세요.');
          const id = old ? old.id : rand(6);
          if (!old) G.addPlayer(room, req.name, id);
          if (!H.tokens[id]) H.tokens[id] = rand(16);
          room.updatedAt = Date.now();
          res = { ok: true, playerId: id, token: H.tokens[id], rejoin: !!old };
        } else {
          const pid = Object.keys(H.tokens).find((k) => H.tokens[k] === req.token);
          if (!pid || (pid !== room.hostId && !room.players.some((p) => p.id === pid))) {
            throw new G.GameError('이 방의 참가자가 아닙니다.', { code: 'NO_AUTH' });
          }
          if (req.kind === 'action') {
            G.applyAction(room, pid, req.action);
            if (req.action.type === 'kick') delete H.tokens[req.action.playerId];
          } else if (req.kind === 'sync') {
            // 들어온 사람이 방 상태를 다시 보내 달라고 함 (중계 서버가 저장된 상태를 안 줄 때)
          } else if (req.kind === 'leave') {
            if (room.status === 'lobby' && pid !== room.hostId) {
              room.players = room.players.filter((p) => p.id !== pid);
              delete H.tokens[pid];
            }
          } else {
            throw new G.GameError('알 수 없는 요청입니다.');
          }
          res = { ok: true };
        }
      } catch (e) {
        if (!(e instanceof G.GameError)) console.error(e);
        res = { ok: false, error: e.message || '오류가 발생했습니다.', extra: e.extra || {} };
      }
      res.reqId = req.reqId;
      H.seen[req.reqId] = res;
      const keys = Object.keys(H.seen);
      if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete H.seen[k];
      if (res.ok) {
        H.rev++;
        this.publishState();
      }
      saveHost(this.s.code, H);
      return res;
    }

    publishState() {
      const H = this.host;
      if (!H.epoch) H.epoch = rand(4);
      const state = G.publicState(H.room);
      this.h.onState(state);
      if (!this.client) return;
      this.client.publish(
        topic(this.s.code, 'state'),
        JSON.stringify({ rev: H.rev, epoch: H.epoch, at: Date.now(), state }),
        { qos: 1, retain: true },
      );
      this.publishListing();
    }

    // 처음 화면의 "열려 있는 방" 목록에 보일 정보
    publishListing() {
      const room = this.host.room;
      const host = room.players.find((p) => p.id === room.hostId);
      const info = {
        code: room.code,
        host: host ? host.name : room.hostName || '',
        title: room.title || '',
        players: room.players.map((p) => p.name),
        status: room.status,
        mode: room.mode,
        at: Date.now(),
      };
      this.client.publish(listingTopic(room.code), JSON.stringify(info), { qos: 1, retain: true });
    }

    ping() {
      if (this.client && this.client.connected) {
        this.client.publish(topic(this.s.code, 'ping'), String(Date.now()), { qos: 0 });
        this.pings = (this.pings || 0) + 1;
        if (this.pings % LISTING_EVERY === 0) {
          this.publishListing();
          // 중계 서버가 저장해 둔 방 상태를 잃었을 수도 있으니 가끔 다시 저장
          const H = this.host;
          this.client.publish(topic(this.s.code, 'state'), JSON.stringify({ rev: H.rev, epoch: H.epoch, at: Date.now(), state: G.publicState(H.room) }), { qos: 1, retain: true });
        }
      }
    }

    // ---- 요청 보내기 ----
    request(kind, payload) {
      const req = { ...payload, kind, reqId: rand(8), cid: this.s.cid, token: this.s.token };
      if (this.host) {
        const res = this.handle(req);
        return res.ok ? Promise.resolve(res) : Promise.reject(friendlyError(res.error, res.extra));
      }
      return sendRequest(this.client, this.s.code, req, this.pending);
    }

    act(action) {
      return this.request('action', { action });
    }

    // 방장 기기: 컴퓨터 플레이어로 동작 (토큰은 이 기기에만 있음)
    actAs(pid, action) {
      if (!this.host) return Promise.reject(new Error('방장 기기에서만 할 수 있어요.'));
      const H = this.host;
      if (!H.tokens[pid]) H.tokens[pid] = rand(16);
      const res = this.handle({ kind: 'action', action, reqId: rand(8), cid: this.s.cid, token: H.tokens[pid] });
      return res.ok ? Promise.resolve(res) : Promise.reject(friendlyError(res.error, res.extra));
    }

    // 방 닫기(방장) 또는 나가기
    async leave() {
      if (this.host) {
        this.client.publish(topic(this.s.code, 'state'), '', { qos: 1, retain: true });
        this.client.publish(listingTopic(this.s.code), '', { qos: 1, retain: true });
        dropHost(this.s.code);
        await new Promise((r) => setTimeout(r, 300));
      } else {
        try {
          await this.request('leave', {});
        } catch {}
      }
      this.close();
    }

    close() {
      this.closed = true;
      clearInterval(this.pingTimer);
      clearInterval(this.watchTimer);
      if (this.wake) {
        document.removeEventListener('visibilitychange', this.wake);
        window.removeEventListener('online', this.wake);
        window.removeEventListener('focus', this.wake);
      }
      for (const p of this.pending.values()) clearTimeout(p.timer);
      this.pending.clear();
      const c = this.client;
      if (!c) return;
      if (this.handlers) for (const [ev, fn] of Object.entries(this.handlers)) c.removeListener(ev, fn);
      if (this.subs && c.connected) c.unsubscribe(this.subs);
      release(c);
    }
  }

  function sendRequest(client, code, req, pending) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(req.reqId);
        reject(friendlyError('방장 기기가 응답하지 않아요. 방장 휴대폰에서 이 화면이 켜져 있는지 확인해 주세요.', { code: 'TIMEOUT' }));
      }, REQUEST_TIMEOUT);
      pending.set(req.reqId, { resolve, reject, timer });
      client.publish(topic(code, 'req'), JSON.stringify(req), { qos: 1 });
    });
  }

  // ---- 방 만들기 / 참가 ----
  // opts: { play: false, title: '1조' } — 방장이 참여하지 않고 관리만
  // 이미 쓴 번호(taken)는 피함 (선생님이 여러 방을 한꺼번에 만들 때)
  async function createRoom(name, mode, opts, taken) {
    let lastErr;
    for (const url of brokerList()) {
      let client;
      try {
        client = await acquire(url);
      } catch (e) {
        lastErr = e;
        continue;
      }
      for (let i = 0; i < 5; i++) {
        const code = String(1000 + Math.floor(Math.random() * 9000));
        if (taken && taken.includes(code)) continue;
        if (taken) taken.push(code); // 동시에 만드는 다른 방이 같은 번호를 고르지 않게
        const existing = await peekRoom(client, code, 500);
        if (existing && existing.state) continue; // 이미 쓰는 번호
        const playerId = rand(6);
        const token = rand(16);
        const room = G.createRoom(code, name, playerId, mode, opts);
        if (!saveHost(code, { room, tokens: { [playerId]: token }, seen: {}, rev: 0, epoch: rand(4) })) {
          release(client);
          throw friendlyError('이 기기의 저장 공간이 부족해 방을 만들 수 없어요. 브라우저의 사이트 데이터를 지우거나 다른 브라우저로 해 주세요.');
        }
        const session = { code, broker: url, playerId, token, cid: rand(6), host: true, name };
        return { session, client };
      }
      release(client);
      throw new Error('방 번호를 만들지 못했습니다. 다시 시도해 주세요.');
    }
    throw friendlyError('중계 서버에 연결할 수 없어요. 인터넷 연결을 확인해 주세요.' + (lastErr ? '' : ''));
  }

  async function joinRoom(code, name, brokerHint) {
    // 이 기기가 그 방의 방장이었다면 방장으로 다시 엶
    const H = loadHost(code);
    if (H && H.room && H.room.players.some((p) => p.id === H.room.hostId && p.name === String(name).trim())) {
      const url = brokerList(brokerHint)[0];
      const client = await acquire(url);
      const session = { code, broker: url, playerId: H.room.hostId, token: H.tokens[H.room.hostId], cid: rand(6), host: true, name };
      return { session, client };
    }
    // 중계 서버들에서 동시에 찾아봄 (방을 만든 서버를 먼저)
    const urls = brokerList(brokerHint);
    const tries = urls.map((url) => acquire(url).then(
      (client) => findRoom(client, code, 5000).then((found) => ({ url, client, found })),
      () => null,
    ));
    let hit = null;
    let reachable = false;
    await new Promise((resolve) => {
      let left = tries.length;
      tries.forEach((p) => p.then((r) => {
        if (r) reachable = true;
        if (r && r.found && !hit) { hit = r; resolve(); }
        if (--left === 0) resolve();
      }));
    });
    // 쓰지 않는 서버 연결은 돌려놓음
    tries.forEach((p) => p.then((r) => { if (r && r !== hit) release(r.client); }));
    if (hit) {
      const { url, client } = hit;
      const cid = rand(6);
      const pending = new Map();
      const resTopic = topic(code, 'res/' + cid);
      const onMsg = (t, payload) => {
        if (t !== resTopic) return;
        const msg = safeParse(payload);
        const p = msg && pending.get(msg.reqId);
        if (!p) return;
        pending.delete(msg.reqId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(friendlyError(msg.error, msg.extra));
      };
      client.on('message', onMsg);
      await new Promise((r) => client.subscribe(resTopic, { qos: 1 }, r));
      try {
        const res = await sendRequest(client, code, { kind: 'join', name, reqId: rand(8), cid }, pending);
        client.removeListener('message', onMsg);
        const session = { code, broker: url, playerId: res.playerId, token: res.token, cid, host: false, name };
        return { session, client };
      } catch (e) {
        client.removeListener('message', onMsg);
        release(client);
        throw e;
      }
    }
    if (!reachable) throw friendlyError('중계 서버에 연결할 수 없어요. 인터넷 연결을 확인해 주세요.');
    throw friendlyError('방을 찾을 수 없습니다. 방 번호를 확인해 주세요.', { code: 'NO_ROOM' });
  }

  // 열려 있는 방 목록 지켜보기. onList([{ code, host, players, status, at, broker }])
  function watchRooms(onList) {
    let stopped = false;
    let client = null;
    let timer = null;
    let onMsg = null;
    const rooms = new Map();
    const emit = () => {
      if (stopped) return;
      const now = Date.now();
      const list = [...rooms.values()]
        .filter((r) => now - r.at < LISTING_FRESH_MS && r.status !== 'ended')
        .sort((a, b) => (a.status === b.status ? b.at - a.at : a.status === 'lobby' ? -1 : 1));
      onList(list, true);
    };
    (async () => {
      for (const url of brokerList()) {
        if (stopped) return;
        try {
          client = await acquire(url);
        } catch {
          continue;
        }
        if (stopped) return release(client);
        onMsg = (t, payload) => {
          if (!t.startsWith(`${PREFIX}/rooms/`)) return;
          const code = t.split('/').pop();
          const info = payload && payload.length ? safeParse(payload) : null;
          if (info && info.code === code) rooms.set(code, { ...info, broker: url });
          else rooms.delete(code);
          emit();
        };
        client.on('message', onMsg);
        // 저장된 방 정보는 구독하자마자 바로 오므로 곧바로 보여 줌
        client.subscribe(`${PREFIX}/rooms/+`, { qos: 0 }, () => setTimeout(emit, 250));
        timer = setInterval(emit, 10000);
        return;
      }
      if (!stopped) onList([], false);
    })();
    return () => {
      stopped = true;
      clearInterval(timer);
      if (client) {
        if (onMsg) client.removeListener('message', onMsg);
        if (client.connected) client.unsubscribe(`${PREFIX}/rooms/+`);
        release(client);
      }
    };
  }

  function shareUrl(session) {
    const u = new URL(location.href);
    u.search = '';
    u.hash = '';
    u.searchParams.set('room', session.code);
    const idx = BROKERS.indexOf(session.broker);
    if (idx > 0) u.searchParams.set('b', String(idx));
    const custom = new URLSearchParams(location.search).get('broker');
    if (custom) u.searchParams.set('broker', custom);
    return u.toString();
  }

  function brokerFromIndex(i) {
    return BROKERS[Number(i)] || null;
  }

  root.MarbleNet = { Connection, createRoom, joinRoom, watchRooms, warmUp, shareUrl, brokerFromIndex, hasHostData: (code) => !!loadHost(code) };
})(typeof self !== 'undefined' ? self : this);
