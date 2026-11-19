// Ported from YARG.Core Chart/Tracks/InstrumentDifficultyExtensions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only SetDrumActivationFlags and RemoveDynamics are ported (extension methods become free functions taking the
// difficulty first). The guitar conversions, RemoveKickDrumNotes, CompressGuitarRange and Splice are not.

import { StarPowerActivationType } from "../../instrumentEnums.js";
import { DrumNoteFlags, DrumNoteType } from "../notes/drumNote.js";
import { PhraseType } from "../events/phrase.js";

export function setDrumActivationFlags(difficulty, activationType) {
    const notes = difficulty.notes;

    // Use checkpointing to only iterate through the notes once
    let checkpoint = 0;

    for (const phrase of difficulty.phrases) {
        if (phrase.type !== PhraseType.DrumFill) {
            continue;
        }

        for (let i = checkpoint; i < notes.length; i++) {
            checkpoint = i;

            // If the current note is outside of the target phrase or if we have exhausted all notes
            if (notes[i].time >= phrase.timeEnd || i === notes.length - 1) {
                // Get the rightmost pad
                let rightmostNote = notes[i].parentOrSelf;
                for (const note of notes[i].allNotes) {
                    if (note.pad > rightmostNote.pad) {
                        rightmostNote = note;
                    }

                    // Set every note on this tick as an activation note in the case of AllNotes
                    if (activationType === StarPowerActivationType.AllNotes) {
                        note.activateDrumFlag(DrumNoteFlags.StarPowerActivator);
                    }
                }

                // Only set the rightmost activation note in the case of RightmostNote
                if (activationType === StarPowerActivationType.RightmostNote) {
                    rightmostNote.activateDrumFlag(DrumNoteFlags.StarPowerActivator);
                }

                break;
            }
        }
    }
}

export function removeDynamics(difficulty) {
    for (const i of difficulty.notes) {
        for (const note of i.allNotes) {
            note.type = DrumNoteType.Neutral;
        }
    }
}
