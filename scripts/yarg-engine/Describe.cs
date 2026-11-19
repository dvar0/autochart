using System.Text;
using YARG.Core;
using YARG.Core.Chart;
using YARG.Core.Engine;
using YARG.Core.Engine.Drums;
using YARG.Core.Engine.Drums.Engines;
using YARG.Core.Engine.Guitar.Engines;
using YARG.Core.Game;

namespace YargEngineHarness;

/// <summary>Writes the exact key lists (from reflection) that FORMAT.md documents.</summary>
public static class Describe
{
    private static string TypeName(Type t)
    {
        if (Nullable.GetUnderlyingType(t) is { } u) return TypeName(u) + "?";
        if (t.IsGenericType)
            return t.Name.Substring(0, t.Name.IndexOf('`')) + "<" + string.Join(",", t.GetGenericArguments().Select(TypeName)) + ">";
        if (t.IsArray) return TypeName(t.GetElementType()!) + "[]";
        return t.Name;
    }

    private static void Members(StringBuilder sb, string title, Type t, Func<Member, bool>? skip = null)
    {
        sb.AppendLine($"#### {title}");
        sb.AppendLine();
        sb.AppendLine("| JS key | C# member | declared in | C# type |");
        sb.AppendLine("|---|---|---|---|");
        foreach (var m in Reflect.GetMembers(t))
        {
            if (skip != null && skip(m)) continue;
            sb.AppendLine($"| `{m.Key}` | `{m.CSharpName}` | {m.DeclaringClass}{(m.Disambiguated ? " (key suffixed: name collision)" : "")} | `{TypeName(m.Field.FieldType)}` |");
        }
        sb.AppendLine();
    }

    private static void Stats(StringBuilder sb, string title, Type t)
    {
        sb.AppendLine($"#### {title}");
        sb.AppendLine();
        sb.AppendLine("| JS key | C# member | kind | C# type |");
        sb.AppendLine("|---|---|---|---|");
        var rows = new List<(string, string, string, string)>();
        foreach (var f in t.GetFields(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public))
            rows.Add((Reflect.JsKey(f.Name), f.Name, "field", TypeName(f.FieldType)));
        foreach (var p in t.GetProperties(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public))
            if (p.GetIndexParameters().Length == 0 && p.CanRead) rows.Add((Reflect.JsKey(p.Name), p.Name, "property", TypeName(p.PropertyType)));
        rows.Sort((a, b) => string.CompareOrdinal(a.Item1, b.Item1));
        foreach (var r in rows) sb.AppendLine($"| `{r.Item1}` | `{r.Item2}` | {r.Item3} | `{r.Item4}` |");
        sb.AppendLine();
    }

    public static int Run(string[] args)
    {
        var sb = new StringBuilder();
        var sync = new SyncTrack(192);
        var gd = new InstrumentDifficulty<GuitarNote>(Instrument.FiveFretGuitar, Difficulty.Expert);
        var dd = new InstrumentDifficulty<DrumNote>(Instrument.ProDrums, Difficulty.Expert);
        var gp = EnginePreset.Default.FiveFretGuitar.Create(new float[6], new float[6], false);
        var dp = EnginePreset.Default.Drums.Create(new float[6], new float[6], DrumsEngineParameters.DrumMode.ProFourLane);
        var ge = new YargFiveFretGuitarEngine(gd, sync, gp, false);
        var de = new YargDrumsEngine(dd, sync, dp, false, false);

        Members(sb, "Guitar engine state (YargFiveFretGuitarEngine)", ge.GetType(), m => m.CSharpName == "Notes");
        Members(sb, "Drums engine state (YargDrumsEngine)", de.GetType(), m => m.CSharpName == "Notes");
        Stats(sb, "Guitar stats (GuitarStats)", ge.EngineStats.GetType());
        Stats(sb, "Drums stats (DrumsStats)", de.EngineStats.GetType());
        Members(sb, "Guitar engine parameters (GuitarEngineParameters)", gp.GetType());
        Members(sb, "Drums engine parameters (DrumsEngineParameters)", dp.GetType());
        Members(sb, "Guitar note (GuitarNote)", typeof(GuitarNote), m => m.CSharpName == "_childNotes");
        Members(sb, "Drum note (DrumNote)", typeof(DrumNote), m => m.CSharpName == "_childNotes");
        Members(sb, "Tempo (TempoChange)", typeof(TempoChange));
        Members(sb, "Time signature (TimeSignatureChange)", typeof(TimeSignatureChange));
        Members(sb, "Beatline", typeof(Beatline));
        Members(sb, "Phrase", typeof(Phrase));
        Members(sb, "Text event (TextEvent)", typeof(TextEvent));
        Members(sb, "Range shift (RangeShift)", typeof(RangeShift));
        Members(sb, "SoloSection (event argument)", typeof(SoloSection));
        Members(sb, "CodaSection (event argument)", typeof(CodaSection));
        Members(sb, "WaitCountdown (element of waitCountdowns)", typeof(WaitCountdown));
        Members(sb, "ActiveSustain<GuitarNote> (element of activeSustains)", typeof(ActiveSustain<GuitarNote>));
        Members(sb, "ActiveSustain<DrumNote> (element of activeSustains)", typeof(ActiveSustain<DrumNote>));
        Members(sb, "EngineTimer (value of the timer fields)", typeof(EngineTimer));
        Members(sb, "GameInput (element of inputQueue)", typeof(YARG.Core.Input.GameInput));
        Members(sb, "EngineFrameUpdate (element of _scheduledUpdates)", typeof(BaseEngine.EngineFrameUpdate));
        Members(sb, "HitWindowSettings (value of parameters.hitWindow)", typeof(HitWindowSettings));

        var text = sb.ToString();
        if (args.Length > 0) File.WriteAllText(args[0], text, new UTF8Encoding(false));
        else Console.Write(text);
        return 0;
    }
}
