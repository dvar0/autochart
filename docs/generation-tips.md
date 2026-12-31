# Getting a useful chart

Start with default settings and a song you know. Change one control at a
time. A take is easier to judge when you know what changed.

## Choose a part

Each part has its own tab, model, takes and final slots. The rail shows
only the settings that part's model reads.

| Part | Difficulties | Settings to know |
| --- | --- | --- |
| Guitar | Easy, Medium, Hard, Expert | Style faders. Notes per second in **More settings** |
| Bass | Easy, Medium, Hard, Expert | Style faders |
| Drums | Easy, Medium, Hard, Expert | No style faders. Cymbal swap in **More settings** |
| Vocals | Expert only | Pasted or found lyrics, and a language |

Style faders guide the model. They do not force exact counts. Leaving
them on Auto is fine.

To add a part or difficulty, import the song folder and generate the
missing part. A `.chart` folder and a `notes.mid` or `notes.midi` folder
both import. Autochart opens the parts it can edit as takes and keeps
the other tracks for export.

## Timing

**Beat map** sits in **More settings**.

| Beat map | Use it when |
| --- | --- |
| **Imported chart sync** | Adding a part or difficulty to an imported chart. The imported tempo map and time signatures are reused |
| **Automatic timing** | The song came from audio, or you want timing detected again |

Imported chart sync is the default for an imported chart. **Lead-in
silence** and **Smoothing** are off in that mode. **Beat finder** is not
used there. A different timing basis may not be suitable for combining
takes with the original chart.

**Beat finder** picks the detector for Automatic timing.

| Beat finder | Notes |
| --- | --- |
| **Diffusion** | Default with a Fretformer 3 model. Newer, and slower on a CPU |
| **Standard** | Beat This. Faster, and the one older models use. On desktop, picking it downloads **Beat This beat finder** (about 87 MB) once, and Diffusion runs until it is installed. In the browser, it downloads with the first run that picks it |

Both finders read the song audio. Changing only the separation does not
change the beat grid. Switching beat finder does.

## Notes per second

On the guitar tab, **More settings → Notes per second** sets a target
density. Auto leaves the target to the model. A set target guides note
count. It does not guarantee an exact count in every passage.

## Swap blue and green cymbals

Charts usually put the ride on blue and the crash on green. If your kit has
them the other way round, turn on **More settings → Swap blue and green** on
the drums tab before generating. The model charts the song as usual, and the
cymbals trade places when the chart is written. Toms stay, except one hit
together with a swapped cymbal of its color, which takes the other color.
Inpaint keeps the layout of the take it works on. The setting does not change
takes you already have.

## Lead-in silence

For a song with sound right at 0:00, try a small amount of **Lead-in
silence** if the opening timing is poor. It is an experiment, not a
guaranteed fix. Changing it reruns separation and timing against the
padded audio, so allow more processing time. It affects the take and the
exported audio.

Exports keep the longest lead-in any take in the project used. Takes
made with less move later by the difference. See
[Clone Hero compatibility](clone-hero-compatibility.md#lead-in-silence).

## Test and fix a take

Play the take on the highway before you assign it. The highway judges
keyboard, controller and MIDI input and keeps score and combo. Slow
playback down to 25% at the same pitch for hard spots. Check the start,
the middle and the ending. A difficulty setting guides the model. It
does not guarantee that every passage suits that level. Check chord
size, note density and awkward transitions.

When a take needs work, the tabs in the rail help:

- **Inpaint**: guitar, bass and drums. Pick bars and generate those bars
  again. The part's model must be downloaded.
- **Edit**: fix notes, drums or vocal syllables by hand on the roll or
  the highway.
- **Lyrics**: vocals. Paste lyrics, open **Find lyrics**, or make a take
  from lyrics with times. The vocals model reads English, Spanish,
  Portuguese and Japanese. A Japanese take can be shown and exported as
  Romaji, Kana or Original.

Generate another take when a passage misses the music you wanted, and
compare takes side by side. Different separations can change what the
model picks up. They do not guarantee an improvement.

## Queue

On desktop, the Library queue charts a list of songs and parts one run
at a time. On a song page, **Add to the queue** queues another part
while a run is active, on desktop and in the browser. When a queued
vocals run has no lyrics yet, the queue looks them up. See
[privacy](privacy.md).

## Long songs

Fretformer 2, Fretformer 3 and Vocals chart a long song a stretch at a
time, up to 16,384 beats. Fretformer 1 stops after about 1,280 beats,
so a long song can end without notes. Tempo and density matter more
than minutes.

On a CPU, start with a short song. Generation is faster on a GPU.

## If GPU generation fails

Use **Retry using CPU** when it is offered. The retry keeps the song
and options. It does not change your saved hardware preference.
Hardware mode is in **Settings**: **Automatic**, **WebGPU**, **CUDA**
(Linux only) or **CPU**.

## Sharing a result

Listen and playtest before sharing. Keep original charter credit and
generated difficulty labels, and follow the site's rules about generated
content. Autochart adds [provenance metadata](chart-metadata.md) to
exports with generated notes. It does not upload charts anywhere.
Import keeps other `.chart` tracks and unopened `notes.mid` tracks. See
the [compatibility audits](clone-hero-compatibility.md#scope-limits) for
import limits.
