import { ringNeighbors } from "@/vendor/meridian/net/mesh.js";
import {
  ackMessage,
  createSendState,
  createView,
  isMotion,
  modeOf,
  noteAck,
  readAck,
  receive,
  sendNow,
  settle,
  shouldSend,
  shown,
} from "@/vendor/meridian/net/motion.js";
import { connectPeer, startRoom } from "@/vendor/meridian/net/room.js";
import { createTorrentRoom } from "@/vendor/meridian/net/signal-torrent.js";
import { helloMessage, readHello } from "@/vendor/meridian/net/wire.js";
import { faceFromUrl, type FaceImage } from "./faces";
import { fetchIceConfig, resolveIceTransportPolicy, type IceConfigResult } from "./ice";

export type RemoteRacer = {
  id: string;
  name: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  face: FaceImage | null;
  color: [number, number, number];
  travel: number;
  done: boolean;
  pitch: number;
  roll: number;
};

type Link = {
  id: string;
  pc: RTCPeerConnection;
  ctrl: RTCDataChannel;
  snap: RTCDataChannel;
  motion: ReturnType<typeof createSendState>;
  view: { state: { tick?: number; p?: number[]; v?: number[]; yaw?: number } | null };
  dropped: boolean;
  name: string;
  faceUrl: string;
  faceSent: string;
  travel: number;
  done: boolean;
  pitch: number;
  roll: number;
  whoAt: number;
  openedAt: number;
  relayPose: RemoteRacer | null;
  relayAt: number;
  relaySentAt: number;
  relayPoseAt: number;
};

export type RacePose = {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  speed: number;
  yawRate: number;
  air?: boolean;
  pitch?: number;
  roll?: number;
  name: string;
  faceUrl: string;
  travel?: number;
  done?: boolean;
};

export type RaceStart = {
  /** Start moment on the room host's clock (Date.now ms). */
  at: number;
  course: string;
  host: string;
  seq: number;
};

export type RoomState = {
  trackers: number;
  links: { id: string; name: string; open: boolean; relay: boolean }[];
};

export type RoomPerson = {
  id: string;
  name: string;
  face: FaceImage | null;
  travel: number;
  done: boolean;
};

export type RaceNet = {
  id: () => string;
  tick: (pose: RacePose, simTime: number) => void;
  racers: () => RemoteRacer[];
  people: () => RoomPerson[];
  setIdentity: (name: string, faceUrl: string) => void;
  say: (text: string) => void;
  onSay: (fn: (from: string, text: string) => void) => () => void;
  onSkid: (fn: (mark: { x: number; y: number; x2: number; y2: number }) => void) => () => void;
  close: () => void;
  peers: () => number;
  /** Links whose direct WebRTC channel is open. */
  connected: () => number;
  /** Room host clock minus this client's clock, in ms (0 on the host, 0 until a ping lands). */
  clockOffset: () => number;
  /** Ask the room for a start: the host stamps it on its own clock and everyone counts down to it. */
  requestStart: (course: string) => void;
  onStart: (fn: (start: RaceStart) => void) => () => void;
  /** Last start announced in this room, if any (for a guest that joined or reconnected late). */
  lastStart: () => RaceStart | null;
  hostId: () => string;
  roomState: () => RoomState;
  relayStatus: () => { available: boolean; label: string };
};

function poseMsg(pose: RacePose) {
  const r2 = (n: number) => Math.round((n || 0) * 100) / 100;
  return {
    t: "pose",
    p: [pose.x, pose.y, pose.z].map(r2),
    v: [pose.vx, pose.vy, pose.vz].map(r2),
    yaw: r2(pose.yaw),
    pitch: r2(pose.pitch || 0),
    roll: r2(pose.roll || 0),
    travel: r2(pose.travel || 0),
    done: Boolean(pose.done),
    name: pose.name,
  };
}

function selfId() {
  const key = "facerace-peer";
  try {
    const had = sessionStorage.getItem(key);
    if (had && /^fr-[0-9a-z-]{8,}$/i.test(had)) return had;
    const id = `fr-${crypto.randomUUID()}`;
    sessionStorage.setItem(key, id);
    return id;
  } catch {
    return `fr-${crypto.randomUUID()}`;
  }
}

function hashColor(id: string): [number, number, number] {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  const r = 0.35 + ((h >>> 0) % 180) / 255;
  const g = 0.3 + ((h >>> 8) % 160) / 255;
  const b = 0.25 + ((h >>> 16) % 140) / 255;
  return [r, g, b];
}

export async function createRaceNet(
  roomCode: string,
  onStatus: (line: string) => void,
): Promise<RaceNet> {
  const me = selfId();
  const cell = `facerace/${roomCode.trim().toLowerCase() || "pit"}`;
  const links = new Map<string, Link>();
  const opening = new Set<string>();
  const faces = new Map<string, FaceImage | null>();
  const sayers = new Set<(from: string, text: string) => void>();
  const skidders = new Set<(mark: { x: number; y: number; x2: number; y2: number }) => void>();
  let closed = false;
  let poseTick = 0;
  let lastSimTick: number | null = null;
  let lastPose: RacePose | null = null;
  let identity = { name: "Racer", faceUrl: "" };
  // Everyone the tracker roster has shown us, so the lowest id can act as the room host.
  const known = new Set<string>([me]);
  const hostId = () => [...known].sort()[0]!;
  // Clock sync is measured against the room host only.
  let clockOffset = 0;
  let bestRtt = Infinity;
  const pings = new Map<number, { at: number; to: string }>();
  let pingSeq = 0;
  let lastStart: RaceStart | null = null;
  let startSeq = 0;
  const starters = new Set<(start: RaceStart) => void>();
  let relayTimer: ReturnType<typeof setInterval> | null = null;
  let lastRosterKey = "";
  let iceConfig: IceConfigResult | null = null;
  const icePromise = fetchIceConfig();

  const room = createTorrentRoom({
    me,
    cell,
    role: "player",
    catalog: "facerace/1",
  });

  const empty: RaceNet = {
    id: () => me,
    tick: () => {},
    racers: () => [],
    people: () => [],
    setIdentity: (name, faceUrl) => {
      identity = { name, faceUrl };
    },
    say: () => {},
    onSay: () => () => {},
    onSkid: () => () => {},
    peers: () => 0,
    connected: () => 0,
    clockOffset: () => 0,
    requestStart: () => {},
    onStart: () => () => {},
    lastStart: () => null,
    hostId: () => me,
    roomState: () => ({ trackers: 0, links: [] }),
    relayStatus: () => ({ available: false, label: "Relay off (direct + backup only)" }),
    close: () => {
      closed = true;
    },
  };

  let live: { list: () => Promise<{ pubkey: string }[]>; send: (to: string, blob: string) => void; onMessage: (fn: (message: { type?: string }) => void) => void; close: () => void };
  try {
    onStatus("Finding the room…");
    live = await startRoom(room, {
      slowMs: 8000,
      onState: (state?: string) => {
        if (state === "up") onStatus("Room open");
        if (state === "slow") onStatus("Trackers are slow");
      },
    });
  } catch {
    onStatus("Trackers quiet — racing the field alone");
    try {
      room.close();
    } catch {
      /* already shut */
    }
    return empty;
  }
  if (closed) {
    live.close();
    return empty;
  }
  iceConfig = await icePromise;
  if (closed) {
    live.close();
    return empty;
  }
  onStatus(`Connected to the room — ${iceConfig.label} — looking for other racers…`);

  const isOpen = (link: Link) => link.ctrl.readyState === "open" || link.snap.readyState === "open";
  // The tracker relay carries lobby traffic (names, start, clock) and, until the direct
  // WebRTC link opens, poses too. It works even when UDP is blocked and WebRTC never connects.
  const relaySend = (to: string, msg: Record<string, unknown>) => {
    try {
      live.send(to, JSON.stringify({ fr: 1, ...msg }));
    } catch {
      /* tracker hiccup; the next repeat covers it */
    }
  };
  const relayAll = (msg: Record<string, unknown>) => {
    for (const link of links.values()) if (!link.dropped) relaySend(link.id, msg);
  };
  const whoMsg = () => ({ t: "who", name: identity.name, face: identity.faceUrl });
  const sendPing = (to: string) => {
    pingSeq += 1;
    pings.set(pingSeq, { at: Date.now(), to });
    if (pings.size > 60) pings.delete(pings.keys().next().value as number);
    relaySend(to, { t: "ping", n: pingSeq, t0: Date.now() });
  };
  const noteStart = (start: RaceStart) => {
    if (lastStart && lastStart.seq === start.seq && lastStart.host === start.host && lastStart.at === start.at) return;
    lastStart = start;
    for (const fn of [...starters]) fn(start);
  };

  async function openLink(to: string, offer: boolean) {
    if (closed || to === me || links.has(to) || opening.has(to)) return;
    opening.add(to);
    const cfg = iceConfig ?? (await icePromise);
    iceConfig = cfg;
    if (closed || links.has(to)) {
      opening.delete(to);
      return;
    }
    const icePolicy = resolveIceTransportPolicy();
    const pc = new RTCPeerConnection({
      iceServers: cfg.iceServers,
      ...(icePolicy ? { iceTransportPolicy: icePolicy } : {}),
    });
    const mk = (label: string, id: number, ordered: boolean) => {
      const channel = pc.createDataChannel(label, {
        negotiated: true,
        id,
        ordered,
        ...(ordered ? {} : { maxRetransmits: 0 }),
      });
      channel.binaryType = "arraybuffer";
      return channel;
    };
    const ctrl = mk("ctrl", 0, true);
    const snap = mk("snap", 2, false);
    const link: Link = {
      id: to,
      pc,
      ctrl,
      snap,
      motion: createSendState(),
      view: createView() as Link["view"],
      dropped: false,
      name: to.slice(0, 6),
      faceUrl: "",
      faceSent: "",
      travel: 0,
      done: false,
      pitch: 0,
      roll: 0,
      whoAt: 0,
      openedAt: Date.now(),
      relayPose: null,
      relayAt: 0,
      relaySentAt: 0,
      relayPoseAt: 0,
    };
    links.set(to, link);
    known.add(to);
    onStatus("Found another racer — connecting to them…");
    // Introduce ourselves over the relay right away; the direct link may take a while or never open.
    relaySend(to, whoMsg());
    sendPing(to);
    ctrl.onopen = () => {
      try {
        ctrl.send(helloMessage("facerace/1", 1.2, 400));
        ctrl.send(JSON.stringify({ t: "who", name: identity.name, face: identity.faceUrl }));
      } catch {
        /* hello retries with the face packet */
      }
    };
    ctrl.onmessage = (event) => {
      const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
      const ack = readAck(text);
      if (ack) {
        noteAck(link.motion, ack.tick);
        return;
      }
      const hello = readHello(text);
      if (hello) return;
      try {
        const msg = JSON.parse(text) as { t?: string; name?: string; face?: string; travel?: number; done?: boolean };
        if (msg.t === "who" || msg.t === "face") {
          if (typeof msg.name === "string" && msg.name) link.name = msg.name.slice(0, 16);
          if (typeof msg.face === "string" && msg.face.startsWith("data:image") && msg.face !== link.faceUrl) {
            link.faceUrl = msg.face;
            void faceFromUrl(msg.face).then((img) => {
              if (img) faces.set(to, img);
            });
          }
          return;
        }
        if (msg.t === "start" || msg.t === "req") {
          handleRelay(to, msg as unknown as Record<string, unknown>);
          return;
        }
        if (msg.t === "prog") {
          link.travel = Number(msg.travel) || 0;
          link.done = Boolean(msg.done);
          return;
        }
        if (msg.t === "lean") {
          const lean = msg as { p?: number; r?: number };
          if (Number.isFinite(lean.p)) link.pitch = Number(lean.p);
          if (Number.isFinite(lean.r)) link.roll = Number(lean.r);
          return;
        }
        if (msg.t === "skid") {
          const mark = msg as { x?: number; y?: number; x2?: number; y2?: number };
          if ([mark.x, mark.y, mark.x2, mark.y2].every((n) => Number.isFinite(n))) {
            for (const hear of skidders) hear({ x: Number(mark.x), y: Number(mark.y), x2: Number(mark.x2), y2: Number(mark.y2) });
          }
          return;
        }
        for (const hear of sayers) hear(to, text);
      } catch {
        /* ignore chatter */
      }
    };
    snap.onmessage = (event) => {
      const raw = new Uint8Array(event.data as ArrayBuffer);
      if (!isMotion(raw)) return;
      try {
        if (receive(link.view, raw, poseTick, 0, performance.now())) {
          const got = link.view.state?.tick;
          if (got !== undefined && ctrl.readyState === "open") {
            try {
              ctrl.send(ackMessage(got));
            } catch {
              /* next pose repeats */
            }
          }
        }
      } catch {
        /* drop a bad pose */
      }
    };
    const friendly = (line: string) => {
      if (line === "offered" || line === "answered") return "Exchanging connection details…";
      if (line === "waiting for the offer") return "Waiting for the other racer's connection offer…";
      if (line === "waiting for the other tab") return "Waiting for the other racer to appear…";
      if (line.startsWith("ice ")) {
        const state = line.slice(4);
        if (state === "checking") return "Trying a direct peer connection…";
        if (state === "connected" || state === "completed") return "Direct peer connection established";
        if (state === "failed" || state === "disconnected") return "Direct connection failed — using the tracker relay";
        return "";
      }
      return line;
    };
    const onChannel = () => {
      if (!isOpen(link)) return;
      onStatus("Connected directly to " + (link.name === to.slice(0, 6) ? "the other racer" : link.name));
      try {
        ctrl.send(JSON.stringify(whoMsg()));
      } catch {
        /* retried by the pose tick */
      }
      if (lastStart && ctrl.readyState === "open") {
        try {
          ctrl.send(JSON.stringify({ t: "start", ...lastStart }));
        } catch {
          /* relay repeats it */
        }
      }
    };
    ctrl.addEventListener("open", onChannel);
    snap.addEventListener("open", onChannel);
    try {
      await connectPeer({
        pc,
        room: live,
        me,
        to,
        offer,
        isOpen: () => link.dropped || closed || snap.readyState === "open" || ctrl.readyState === "open",
        status: (line: string) => {
          const text = friendly(line);
          if (text) onStatus(text);
        },
      });
    } catch {
      link.dropped = true;
      links.delete(to);
      onStatus("Could not reach a racer — will keep trying");
    } finally {
      opening.delete(to);
    }
  };

  const refreshRoster = () =>
    live.list().then((peers: { pubkey: string }[]) => {
      if (closed) return;
      const ids = peers.map((peer) => peer.pubkey);
      for (const id of ids) known.add(id);
      const want = new Set(ringNeighbors([...ids, me], me, 8));
      for (const id of want) void openLink(id, me < id);
      const key = [...links.keys()].sort().join(",");
      if (key !== lastRosterKey) {
        lastRosterKey = key;
        if (links.size) onStatus("Room: " + (links.size + 1) + " racers here");
      }
    });

  function broadcastStart(start: RaceStart) {
    for (const link of links.values()) {
      if (link.ctrl.readyState === "open") {
        try {
          link.ctrl.send(JSON.stringify({ t: "start", ...start }));
        } catch {
          /* relay carries it */
        }
      }
    }
    relayAll({ t: "start", ...start });
  }

  const handleRelay = (from: string, msg: Record<string, unknown>) => {
    let link = links.get(from);
    if (!link && !opening.has(from) && !closed && from !== me) {
      known.add(from);
      void openLink(from, me < from);
      link = links.get(from);
    }
    const t = msg.t;
    if (t === "ping") {
      relaySend(from, { t: "pong", n: msg.n, t0: msg.t0, h: Date.now() });
      return;
    }
    if (t === "pong") {
      const sent = pings.get(Number(msg.n));
      if (!sent) return;
      pings.delete(Number(msg.n));
      if (sent.to !== hostId()) return;
      const now = Date.now();
      const rtt = now - sent.at;
      const h = Number(msg.h);
      if (!Number.isFinite(h)) return;
      // Keep the sample with the shortest round trip; it has the least asymmetric delay.
      if (rtt <= bestRtt + 15) {
        bestRtt = Math.min(bestRtt, rtt);
        clockOffset = h + rtt / 2 - now;
      }
      return;
    }
    if (t === "req") {
      // Only the room host (lowest id) stamps the start, so every client shares one start time.
      if (hostId() !== me) {
        relaySend(hostId(), msg);
        const host = links.get(hostId());
        if (host?.ctrl.readyState === "open") {
          try {
            host.ctrl.send(JSON.stringify(msg));
          } catch {
            /* relay carries it */
          }
        }
        return;
      }
      if (lastStart && Date.now() < lastStart.at + 1000) return;
      startSeq += 1;
      const start = { at: Date.now() + 5000, course: String(msg.course || "stadium"), host: me, seq: startSeq };
      broadcastStart(start);
      noteStart(start);
      return;
    }
    if (t === "start") {
      const at = Number(msg.at);
      if (!Number.isFinite(at)) return;
      noteStart({ at, course: String(msg.course || "stadium"), host: String(msg.host || from), seq: Number(msg.seq) || 0 });
      return;
    }
    if (!link) return;
    link.relayAt = Date.now();
    if (t === "who") {
      if (typeof msg.name === "string" && msg.name) link.name = msg.name.slice(0, 16);
      if (typeof msg.face === "string" && msg.face.startsWith("data:image") && msg.face !== link.faceUrl) {
        link.faceUrl = msg.face;
        void faceFromUrl(msg.face).then((img) => {
          if (img) faces.set(from, img);
        });
      }
      return;
    }
    if (t === "pose") {
      const p = Array.isArray(msg.p) ? (msg.p as unknown[]).map(Number) : [];
      if (p.length !== 3 || !p.every(Number.isFinite)) return;
      const v = Array.isArray(msg.v) ? (msg.v as unknown[]).map(Number) : [0, 0, 0];
      link.relayPose = {
        id: from,
        name: link.name,
        x: p[0]!,
        y: p[1]!,
        z: p[2]!,
        vx: v[0] || 0,
        vy: v[1] || 0,
        vz: v[2] || 0,
        yaw: Number(msg.yaw) || 0,
        face: faces.get(from) ?? null,
        color: hashColor(from),
        travel: Number(msg.travel) || 0,
        done: Boolean(msg.done),
        pitch: Number(msg.pitch) || 0,
        roll: Number(msg.roll) || 0,
      };
      link.relayPoseAt = performance.now();
      link.travel = link.relayPose.travel;
      link.done = link.relayPose.done;
      return;
    }
  };

  live.onMessage((message: { type?: string; from?: string; blob?: string; add?: { pubkey: string }[] }) => {
    if (message.type === "signal" && typeof message.from === "string" && typeof message.blob === "string") {
      try {
        const msg = JSON.parse(message.blob) as Record<string, unknown>;
        if (msg && msg.fr === 1) handleRelay(message.from, msg);
      } catch {
        /* SDP / ICE blobs belong to connectPeer */
      }
      return;
    }
    if (message.type !== "roster" && message.type !== "present") return;
    void refreshRoster();
  });

  void refreshRoster();

  // Tracker messages are not guaranteed, so repeat the important lobby state slowly.
  const relayFaceSent = new Map<string, string>();
  let ticks = 0;
  relayTimer = setInterval(() => {
    if (closed) return;
    ticks += 1;
    const now = Date.now();
    for (const link of links.values()) {
      if (link.dropped) continue;
      if (!isOpen(link) && link.relayAt === 0 && now - link.openedAt > 12000) {
        onStatus("Still trying to reach " + link.name + "… no reply yet over the direct connection or the relay");
        link.relayAt = -1; // report once
      }
      if (relayFaceSent.get(link.id) !== identity.faceUrl || ticks % 5 === 0) {
        relaySend(link.id, whoMsg());
        relayFaceSent.set(link.id, identity.faceUrl);
      }
      if (link.id === hostId() || ticks % 3 === 0) sendPing(link.id);
      if (lastStart && now < lastStart.at + 20000) relaySend(link.id, { t: "start", ...lastStart });
      // Lobby pose over the relay while the direct link is down and the race loop is not sending.
      if (link.snap.readyState !== "open" && lastPose && performance.now() - link.relaySentAt > 900) {
        link.relaySentAt = performance.now();
        relaySend(link.id, poseMsg(lastPose));
      }
    }
    void refreshRoster();
  }, 1000);


  return {
    peers: () => links.size,
    connected: () => [...links.values()].filter((link) => !link.dropped && isOpen(link)).length,
    clockOffset: () => (hostId() === me ? 0 : clockOffset),
    hostId,
    lastStart: () => lastStart,
    onStart: (fn) => {
      starters.add(fn);
      return () => starters.delete(fn);
    },
    roomState: () => ({
      trackers: (live as unknown as { trackersUp?: () => number }).trackersUp?.() ?? 0,
      links: [...links.values()].map((link) => ({ id: link.id, name: link.name, open: isOpen(link), relay: link.relayAt > 0 })),
    }),
    relayStatus: () =>
      iceConfig
        ? { available: iceConfig.relayAvailable, label: iceConfig.label }
        : { available: false, label: "Checking relay…" },
    requestStart: (course) => {
      handleRelay(me, { t: "req", course });
    },
    racers: () => {
      const out: RemoteRacer[] = [];
      const now = performance.now();
      for (const link of links.values()) {
        const pose = shown(link.view, poseTick, now) as { p: number[]; v?: number[]; yaw: number; pitch?: number } | null;
        if (!pose || link.snap.readyState !== "open") {
          if (link.relayPose && !link.dropped && now - link.relayPoseAt < 8000) {
            const r = link.relayPose;
            // Coast a little on the last relayed velocity so the kart does not stutter between updates.
            const dt = Math.min(0.6, Math.max(0, (now - link.relayPoseAt) / 1000));
            out.push({ ...r, name: link.name, x: r.x + r.vx * dt, y: r.y + r.vy * dt, z: r.z + r.vz * dt, face: faces.get(link.id) ?? null });
          }
          continue;
        }
        settle(link.view, 1 / 30);
        out.push({
          id: link.id,
          name: link.name,
          x: pose.p[0],
          y: pose.p[1],
          z: pose.p[2],
          vx: pose.v?.[0] ?? 0,
          vy: pose.v?.[1] ?? 0,
          vz: pose.v?.[2] ?? 0,
          yaw: pose.yaw,
          face: faces.get(link.id) ?? null,
          color: hashColor(link.id),
          travel: link.travel,
          done: link.done,
          pitch: link.pitch || pose.pitch || 0,
          roll: link.roll,
        });
      }
      return out;
    },
    people: () =>
      [...links.values()]
        .filter((link) => !link.dropped)
        .map((link) => ({
          id: link.id,
          name: link.name,
          face: faces.get(link.id) ?? null,
          travel: link.travel,
          done: link.done,
        })),
    id: () => me,
    setIdentity: (name, faceUrl) => {
      identity = { name: name.slice(0, 16) || "Racer", faceUrl };
      relayAll(whoMsg());
      for (const link of links.values()) {
        if (link.ctrl.readyState !== "open") continue;
        try {
          link.ctrl.send(JSON.stringify({ t: "who", name: identity.name, face: identity.faceUrl }));
        } catch {
          /* next tick */
        }
      }
    },
    say: (text) => {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && typeof parsed.t === "string" && parsed.t !== "who") relayAll(parsed);
      } catch {
        /* plain chat stays on the direct link */
      }
      for (const link of links.values()) {
        if (link.ctrl.readyState !== "open") continue;
        try {
          link.ctrl.send(text);
        } catch {
          /* channel closing */
        }
      }
      for (const hear of sayers) hear(me, text);
    },
    onSay: (fn) => {
      sayers.add(fn);
      return () => sayers.delete(fn);
    },
    onSkid: (fn) => {
      skidders.add(fn);
      return () => skidders.delete(fn);
    },
    tick: (pose, simTime) => {
      // Starting a race resets simulation time. Motion ticks must keep increasing,
      // otherwise peers discard the new race's poses as out-of-order packets.
      const simTick = Math.floor(simTime * 30);
      if (lastSimTick === null) poseTick = simTick;
      else if (simTick < lastSimTick) poseTick += 1;
      else poseTick += simTick - lastSimTick;
      lastSimTick = simTick;
      const airborne = Boolean(pose.air);
      const v: [number, number, number] = [pose.vx, pose.vy, pose.vz];
      const now = {
        tick: poseTick,
        p: [pose.x, pose.y, pose.z] as [number, number, number],
        v,
        a: [0, 0, airborne ? -18 : 0] as [number, number, number],
        yaw: pose.yaw,
        yawRate: pose.yawRate,
        pitch: pose.pitch || 0,
        floor: airborne ? pose.z - 4 : pose.z,
        mode: modeOf(v, airborne),
        wallMs: performance.now(),
      };
      lastPose = pose;
      for (const link of links.values()) {
        if (link.dropped || link.snap.readyState === "open") continue;
        const t = performance.now();
        if (t - link.relaySentAt < 250) continue;
        link.relaySentAt = t;
        relaySend(link.id, poseMsg(pose));
      }
      for (const link of links.values()) {
        if (link.snap.readyState !== "open") continue;
        if (!shouldSend(link.motion, now, 0)) continue;
        try {
          link.snap.send(sendNow(link.motion, now, 0));
        } catch {
          /* channel closing */
        }
        if (link.ctrl.readyState === "open" && pose.faceUrl && link.faceSent !== pose.faceUrl) {
          try {
            link.ctrl.send(JSON.stringify({ t: "who", name: pose.name, face: pose.faceUrl }));
            link.faceSent = pose.faceUrl;
          } catch {
            /* reliable channel will retry next pose */
          }
        }
        if (link.ctrl.readyState === "open" && performance.now() - link.whoAt > 100) {
          link.whoAt = performance.now();
          try {
            link.ctrl.send(JSON.stringify({ t: "prog", travel: pose.travel || 0, done: Boolean(pose.done) }));
            link.ctrl.send(JSON.stringify({ t: "lean", p: pose.pitch || 0, r: pose.roll || 0 }));
          } catch {
            /* next pose */
          }
        }
      }
    },
    close: () => {
      closed = true;
      if (relayTimer) clearInterval(relayTimer);
      for (const link of links.values()) {
        link.dropped = true;
        try {
          link.pc.close();
        } catch {
          /* already gone */
        }
      }
      links.clear();
      try {
        live.close();
      } catch {
        /* already gone */
      }
    },
  };
}
