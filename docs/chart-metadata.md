# Generated-chart metadata

Autochart labels generated charts automatically. The Details panel sets
the musical genre. Generation is not a genre. Generated exports use
`Autochart` as charter. Mixed exports keep the imported credit and add
Autochart. The charter field is read-only in the app.

Exports with generated notes carry these marks in `song.ini` and in the
`[Song]` section of `notes.chart`. Values are quoted in `.chart`.

| Field | Part |
| --- | --- |
| `autochart_provenance_version` | All generated exports |
| `autochart_ai_generated` | All generated exports |
| `autochart_generated_difficulties` | Guitar difficulties with generated notes |
| `autochart_generated_drums` | Drums difficulties with generated notes |
| `autochart_generated_bass` | Bass difficulties with generated notes |
| `autochart_generated_vocals` | Vocals slots with generated notes |
| `autochart_generator` | Models that contributed, comma-separated |
| `autochart_export` | Every Autochart song export. Marks the folder as an Autochart export, so a later export may replace its managed files |

These fields are Autochart-specific. They are not a community standard.
A listed difficulty stays listed when a person edits that take later.
Generator IDs are omitted when the model is unknown, as with some older
saved takes. An export with no generated parts carries no AI marker.

`song.ini` also carries a readable `loading_phrase`. It names the parts
with generated notes, for example: "Contains AI-generated guitar (easy,
medium), drums (expert). Generated with Autochart." When Fretformer 2
Lite wrote any of them, the phrase ends "Generated with Autochart
(Fretformer 2 Lite)." so a Lite chart is not taken for Fretformer 2.
Origin information survives normal save, edit, final-chart assembly,
export and re-import. Older edited charts with missing lineage and no
generator information cannot always be classified.

These labels are editable metadata. They are not a watermark, a
signature or proof of authorship. Sites must support these custom
fields to filter by them. This labelling adds no registration, network
requests, user identifiers, local paths, note changes or gameplay
processing.

Run `npm run test:chart-metadata` for metadata, mixed difficulty, edit
lineage, export and re-import, and note and timing preservation checks.
