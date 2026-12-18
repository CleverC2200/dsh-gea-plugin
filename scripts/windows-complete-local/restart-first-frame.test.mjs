import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { firstFrameEvidence, watchConfirmation } from "./restart-first-frame.mjs";

test("a visible frame requires a trusted click and two consecutive visible samples", async () => {
  let onClick;
  const frames = [];
  const button = {
    textContent: "安装并重启",
    addEventListener: (_, listener) => {
      onClick = listener;
    },
  };
  let shown = false;
  const title = {
    textContent: "正在重启…",
    checkVisibility: () => shown,
    getBoundingClientRect: () => ({ left: 1, top: 2, width: 30, height: 20 }),
    contains: (node) => node === title,
  };
  const document = {
    visibilityState: "visible",
    body: { classList: { contains: () => true } },
    querySelector: () => (shown ? null : button),
    elementFromPoint: () => title,
    getElementById: (id) => (id === "title" ? title : { hidden: true }),
  };
  const observed = runInNewContext("(" + watchConfirmation.toString() + ")(true)", {
    document,
    performance: { timeOrigin: 1000, now: () => 55.6 },
    requestAnimationFrame: (fn) => frames.push(fn),
  });
  onClick({ isTrusted: false, timeStamp: 1 });
  assert.equal(frames.length, 0);
  onClick({ isTrusted: true, timeStamp: 20.4 });
  for (const visible of [false, true, false, true, true]) {
    shown = visible;
    assert.equal(frames.length, 1);
    frames.shift()();
  }
  assert.equal(frames.length, 0);
  assert.deepEqual(firstFrameEvidence(await observed, true), {
    clickUtcMs: 1020,
    visibleFrameUtcMs: 1056,
    clickToVisibleMs: 36,
    source: "candidate",
  });
});

test("an old click cannot be reported as a painted candidate or leak page data", () => {
  const old = {
    clickUtcMs: 3000,
    visibleFrameUtcMs: null,
    clickToVisibleMs: null,
    account: "private",
  };
  assert.deepEqual(firstFrameEvidence(old, false), {
    clickUtcMs: 3000,
    visibleFrameUtcMs: null,
    clickToVisibleMs: null,
    source: "prior-release",
  });
  assert.throws(() => firstFrameEvidence(old, true), /VISIBLE_FRAME_REQUIRED/);
  assert.throws(
    () => firstFrameEvidence({ ...old, clickToVisibleMs: 3, visibleFrameUtcMs: 3045 }, true),
    /VISIBLE_FRAME_REQUIRED/,
  );
  assert.throws(() => firstFrameEvidence({ ...old, clickUtcMs: null }, false), /CLICK_REQUIRED/);
});
