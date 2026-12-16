#!/usr/bin/env node
"use strict";

// Shared stage-wheel math and event-reading regressions.
// Run with: node scripts/test-wheel-seek.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

async function main() {
  const root = path.resolve(__dirname, "..");
  const { gridTicks, wheelDeltaPx, createWheelStepper, wheelSeekTarget } = await import(
    pathToFileURL(path.join(root, "src/highway/stageWheel.js")).href
  );
  const { buildTempoMap } = await import(pathToFileURL(path.join(root, "src/lib/chart/tempoMap.js")).href);

  assert.equal(gridTicks(192, "1/4"), 192);
  assert.equal(gridTicks(192, "1/16"), 48);
  assert.equal(gridTicks(192, "1/32"), 24);
  assert.equal(gridTicks(192, "off"), 0);
  assert.equal(gridTicks(192, null), 0);

  // Delta modes: pixels as-is, lines by 33, pages by 400.
  const ev = (deltaY, extra = {}) => ({ deltaY, deltaMode: 0, ...extra });
  assert.equal(wheelDeltaPx(ev(12)), 12);
  assert.equal(wheelDeltaPx(ev(2, { deltaMode: 1 })), 66);
  assert.equal(wheelDeltaPx(ev(0.5, { deltaMode: 1 })), 16.5);
  assert.equal(wheelDeltaPx(ev(0.25, { deltaMode: 2 })), 100);
  assert.equal(wheelDeltaPx(ev(0)), 0);

  // A notch (>= 50px after delta-mode scaling) is one whole step; smaller
  // touchpad deltas add up to 40px steps and carry the remainder.
  let stepper = createWheelStepper();
  assert.equal(stepper.steps(ev(-120)), -1, "wheel up goes forward");
  assert.equal(stepper.steps(ev(120)), 1, "wheel down goes back");
  assert.equal(stepper.steps(ev(0)), 0);
  assert.equal(stepper.steps(ev(15)), 0);
  assert.equal(stepper.steps(ev(15)), 0);
  assert.equal(stepper.steps(ev(15)), 1, "3 x 15px reaches one step");
  assert.equal(stepper.steps(ev(35)), 1, "the 5px remainder carries over");

  stepper = createWheelStepper();
  assert.equal(stepper.steps(ev(-20)), 0);
  assert.equal(stepper.steps(ev(-20)), -1, "touchpad back/forward sign");
  assert.equal(stepper.steps(ev(20)), 0);
  assert.equal(stepper.steps(ev(-20)), 0, "signed remainders can cancel");
  assert.equal(stepper.steps(ev(-40)), -1);

  stepper = createWheelStepper();
  assert.equal(stepper.steps(ev(-2, { deltaMode: 1 })), -1, "two lines is a step");
  assert.equal(stepper.steps(ev(-0.1, { deltaMode: 2 })), -1, "page mode is scaled");

  stepper = createWheelStepper();
  assert.equal(stepper.steps(ev(10)), 0);
  assert.equal(stepper.steps(ev(80)), 1, "a large event steps without changing the glide");
  assert.equal(stepper.steps(ev(20)), 0);
  assert.equal(stepper.steps(ev(20)), 1, "the glide remainder survived the large event");

  // 120 BPM, 192 ticks per beat: one beat is 0.5s / 192 ticks.
  const tempoMap = buildTempoMap({ bpms: [{ tick: 0, bpm: 120 }] }, 192);
  const target = (options) => wheelSeekTarget({ tempoMap, resolution: 192, ...options });

  assert.ok(Math.abs(target({ chartTime: 0.5, steps: -1 }) - 1) < 1e-9, "beat forward");
  assert.ok(Math.abs(target({ chartTime: 0.5, steps: 1 }) - 0) < 1e-9, "beat back");
  assert.ok(Math.abs(target({ chartTime: 0.6, steps: -1 }) - 1) < 1e-9, "forward snaps to the next beat");
  assert.ok(Math.abs(target({ chartTime: 0.6, steps: 1 }) - 0.5) < 1e-9, "back snaps to the previous beat");
  assert.equal(target({ chartTime: 0.1, steps: 1 }), 0, "stops at the song start");
  assert.ok(Math.abs(target({ chartTime: 0, snap: "off", steps: -1 }) - 0.0625) < 1e-9, "invalid snaps fall back to 1/32");
  assert.ok(Math.abs(target({ chartTime: 0.5, snap: "1/8", steps: -1 }) - 0.75) < 1e-9, "edit grid snap is honoured");

  assert.ok(Math.abs(target({ chartTime: 1.5, chartTimeOffset: 2, steps: -1 }) - 4) < 1e-9, "chart offset is added back");
  assert.equal(target({ chartTime: 7.2, chartTimeOffset: 1, steps: -1, duration: 8.3 }), 8.3, "clamps to song end");
  assert.equal(target({ chartTime: 0.1, chartTimeOffset: -1, steps: 1, duration: 8 }), 0, "clamps to the transport start");
  assert.equal(target({ chartTime: 0, chartTimeOffset: 1, steps: 1 }), 0.5, "backward enters the lead-in");
  assert.equal(target({ chartTime: -0.5, chartTimeOffset: 1, steps: 1 }), 0, "backward reaches the shared start");
  assert.ok(Math.abs(target({ chartTime: 0.5, steps: -1, duration: 0 }) - 1) < 1e-9, "no duration leaves the target unclamped");

  // Tempo changes use the map, not a fixed 120 BPM ratio.
  const rubato = buildTempoMap({ bpms: [{ tick: 0, bpm: 120 }, { tick: 192, bpm: 60 }] }, 192);
  assert.ok(Math.abs(wheelSeekTarget({ tempoMap: rubato, resolution: 192, chartTime: 1, steps: -1 }) - 1.5) < 1e-9, "second tempo region is a 1s beat");

  console.log("shared stage wheel seek logic passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
