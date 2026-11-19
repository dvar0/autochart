// The player's input bindings and input offset, shared by every highway on screen (one store, kept in this
// browser by lib/play/input/bindings.js).
import { useEffect, useState } from "react";
import { createBindings } from "../lib/play/input/bindings.js";

export const playBindings = createBindings();

export function usePlayBindings() {
  const [, bump] = useState(0);
  useEffect(() => playBindings.onChange(() => bump((n) => n + 1)), []);
  return playBindings;
}
