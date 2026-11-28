// Splits an export's song into its charted parts' stems in a worker, for
// cloneHeroExport.js ("Mute a part on a miss"): each stem as the share of the
// song its separation's tables hold (what the Separation tab plays), and the
// rest as the song minus them, so the files summed come back to the original.
import { decodeMelTables } from "../../engine/lib/onnx/melTables.mjs";
import { pickTables, splitStems } from "../../shared/stemSplit.js";

self.onmessage = async ({ data }) => {
  if (data.type !== "split") return;
  try {
    const candidates = [];
    for (const [stemSet, bytes] of data.tables) {
      candidates.push({ stemSet, tables: await decodeMelTables(bytes) });
    }
    const picked = pickTables(candidates, data.stems);
    const split = picked
      ? splitStems({ left: data.left, right: data.right, tables: picked.tables, stems: picked.stems })
      : null;
    if (!split) {
      self.postMessage({ id: data.id, error: "This separation can't split the export." });
      return;
    }
    const transfer = [];
    for (const audio of [...Object.values(split.stems), split.rest]) {
      transfer.push(audio.left.buffer, audio.right.buffer);
    }
    self.postMessage({ id: data.id, stemSet: picked.stemSet, stems: split.stems, rest: split.rest }, transfer);
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err?.message || err) });
  }
};
