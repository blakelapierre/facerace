import assert from "node:assert/strict";
import test from "node:test";
import {
  createSendState,
  createView,
  encodeMotion,
  isMotion,
  modeOf,
  receive,
  sendNow,
} from "../src/vendor/meridian/net/motion.js";

const pose = (x, tick = 100) => ({
  tick,
  p: [x, -18.73, 0.29],
  v: [-4, 0, 0],
  a: [0, 0, -18],
  yaw: 0,
  yawRate: 0,
  pitch: 0.5,
  floor: 0.29,
});

test("receives v3 poses of every length, including 16 and 24 bytes", () => {
  const lengths = new Set();
  for (const tick of [1, 100, 2000, 20000, 3000000]) {
    for (const x of [0, 0.5, 3, 30, 300, 3000, -30000]) {
      for (const v of [[0, 0, 0], [-4, 0, 0], [12, -12, 0], [100, 100, 100]]) {
        for (const a of [[0, 0, 0], [0, 0, -18]]) {
          for (const yawRate of [0, 1]) {
            const now = { ...pose(x, tick), v, a, yawRate };
            const { bytes } = encodeMotion(now, modeOf(v, false));
            lengths.add(bytes.length);
            assert.equal(isMotion(bytes), true, "encoded length " + bytes.length);
            const view = createView();
            assert.equal(receive(view, bytes, tick, 0, 1000), true);
            assert.ok(Math.abs(view.state.p[0] - x) <= 0.005);
          }
        }
      }
    }
  }
  assert.ok(lengths.has(16) && lengths.has(24));
});

test("continuous movement updates reach the receiving player", () => {
  const send = createSendState();
  const view = createView();
  for (let i = 0; i < 60; i++) {
    const now = pose(44.57 - i * 0.15, 1800 + i);
    now.mode = modeOf(now.v, false);
    const bytes = sendNow(send, now, 0);
    assert.equal(isMotion(bytes), true);
    assert.equal(receive(view, new Uint8Array(bytes), now.tick, 0, 1000 + i * 34), true);
    assert.ok(Math.abs(view.state.p[0] - now.p[0]) <= 0.005);
  }
});

test("ignores empty packets and other packet types", () => {
  assert.equal(isMotion(new Uint8Array()), false);
  assert.equal(isMotion(new Uint8Array(16)), false);
  const v2 = new Uint8Array(12);
  v2[0] = 0xb2;
  assert.equal(isMotion(v2), false);
});
