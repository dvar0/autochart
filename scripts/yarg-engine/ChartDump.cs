using YARG.Core;
using YARG.Core.Chart;

namespace YargEngineHarness;

public static class ChartDump
{
    public static Obj DumpNote<T>(T note, NoteRefs refs) where T : Note<T>
    {
        var o = Reflect.DumpMembers(note, refs, 0, m => m.CSharpName == "_childNotes");
        // keep keys sorted: insert childNotes in order
        var kids = note.ChildNotes.Select(c => (object?) DumpNote(c, refs)).ToList();
        o.Items.Add(new KeyValuePair<string, object?>("childNotes", kids));
        o.Items.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
        return o;
    }

    public static List<object?> DumpNotes<T>(IReadOnlyList<T> notes, NoteRefs refs) where T : Note<T>
    {
        var list = new List<object?>(notes.Count);
        foreach (var n in notes) list.Add(DumpNote(n, refs));
        return list;
    }

    public static Obj DumpSync(SyncTrack s)
    {
        return new Obj()
            .Add("resolution", s.Resolution)
            .Add("measureResolution", s.MeasureResolution)
            .Add("tempos", s.Tempos.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList())
            .Add("timeSignatures", s.TimeSignatures.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList())
            .Add("beatlines", s.Beatlines.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList())
            .Add("strongBeatlines", s.StrongBeatlines.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList());
    }

    public static Obj DumpDifficulty<T>(InstrumentDifficulty<T> d, NoteRefs refs) where T : Note<T>
    {
        return new Obj()
            .Add("instrument", d.Instrument.ToString())
            .Add("difficulty", d.Difficulty.ToString())
            .Add("notes", DumpNotes(d.Notes, refs))
            .Add("phrases", d.Phrases.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList())
            .Add("textEvents", d.TextEvents.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList())
            .Add("rangeShiftEvents", d.RangeShiftEvents.Select(x => (object?) Reflect.DumpMembers(x, null)).ToList());
    }
}
