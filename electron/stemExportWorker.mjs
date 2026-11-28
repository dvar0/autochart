// Splits an export's audio into its charted parts' stems off the main thread,
// for electron/stemExport.cjs: the audio comes in as interleaved float frames
// at 44.1 kHz with the export's lead-in silence in front (padFrames of it),
// the separation's mel tables as bytes, one per stem set. The split's arrays
// go back to be encoded. One message in, one out.
import { parentPort } from "node:worker_threads";
import { decodeMelTables } from "../engine/lib/onnx/melTables.mjs";
import { pickTables, splitStems } from "../shared/stemSplit.js";

parentPort.on("message", async ({ id, interleaved, padFrames, frames, tables, stems }) => {
  try {
    const all = new Float32Array(interleaved.buffer, interleaved.byteOffset, interleaved.byteLength / 4);
    const count = padFrames + frames;
    const left = new Float32Array(count);
    const right = new Float32Array(count);
    for (let i = 0; i < frames; i += 1) {
      left[padFrames + i] = all[2 * i];
      right[padFrames + i] = all[2 * i + 1];
    }
    const candidates = [];
    for (const [stemSet, bytes] of tables) {
      candidates.push({ stemSet, tables: await decodeMelTables(bytes) });
    }
    const picked = pickTables(candidates, stems);
    const split = picked
      ? splitStems({ left, right, tables: picked.tables, stems: picked.stems })
      : null;
    if (!split) {
      parentPort.postMessage({ id, error: "This separation can't split the export." });
      return;
    }
    const transfer = [];
    for (const audio of [...Object.values(split.stems), split.rest]) {
      transfer.push(audio.left.buffer, audio.right.buffer);
    }
    parentPort.postMessage({ id, stemSet: picked.stemSet, stems: split.stems, rest: split.rest }, transfer);
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.message || err) });
  }
});
