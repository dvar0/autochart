// The semantic play actions shared by the session and the input layer (no YARG types here).

export const GUITAR_ACTIONS = Object.freeze(["green", "red", "yellow", "blue", "orange", "strumUp", "strumDown", "starPower", "whammy"]);
export const DRUM_ACTIONS = Object.freeze(["kick", "kick2", "red", "yellowTom", "blueTom", "greenTom", "yellowCymbal", "blueCymbal", "greenCymbal"]);
// Song controls, bindable like the rest but never sent to the engine: start or pause the run, and start over.
export const MENU_ACTIONS = Object.freeze(["pause", "restart"]);
const MENU = new Set(MENU_ACTIONS);
export const isMenuAction = (action) => MENU.has(action);
const GUITAR_ALL = Object.freeze([...GUITAR_ACTIONS, ...MENU_ACTIONS]);
const DRUMS_ALL = Object.freeze([...DRUM_ACTIONS, ...MENU_ACTIONS]);

/** The binding family of a part: guitar and bass share bindings, drums have their own. */
export function bindingKind(part) {
  return part === "drums" ? "drums" : "guitar";
}

/** Every bindable action of a binding family: its instrument actions, then the song controls. */
export function actionsFor(kind) {
  return kind === "drums" ? DRUMS_ALL : GUITAR_ALL;
}
