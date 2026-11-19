using System.Reflection;
using YARG.Core.Chart;
using YARG.Core.Song;
using YARG.Core.Song.Cache;

namespace YargEngineHarness;

public sealed class SongData
{
    public required string Dir;
    public SongEntry? Entry;
    public SongChart? Chart;
    public string? Error;
    public Obj? Settings;
    public double LoadMs;
}

public static class Scan
{
    public static string Norm(string p) => Path.GetFullPath(p).TrimEnd('/', '\\');

    /// <summary>
    /// Scans the given base directories with YARG's own scanner (CacheHandler.RunScan). Each base directory is
    /// scanned as a song folder when it holds a chart itself (that is what RunScan does with a base directory), and
    /// entries are mapped back to folders through SongEntry.ActualLocation.
    /// </summary>
    public static Dictionary<string, SongEntry[]> ScanDirs(IEnumerable<string> dirs, out string badSongs)
    {
        var tmp = Path.Combine(Path.GetTempPath(), "autochart-yarg-engine-scan-" + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        var cacheFile = Path.Combine(tmp, "cache.bin");
        var badFile = Path.Combine(tmp, "badsongs.txt");
        try
        {
            var cache = CacheHandler.RunScan(false, cacheFile, badFile, false, dirs.Select(Norm).Distinct().ToList());
            var result = new Dictionary<string, List<SongEntry>>();
            foreach (var e in cache.Entries.Values.SelectMany(l => l))
            {
                var key = Norm(e.ActualLocation);
                if (!result.TryGetValue(key, out var list)) result[key] = list = new();
                list.Add(e);
            }
            badSongs = File.Exists(badFile) ? File.ReadAllText(badFile) : "";
            return result.ToDictionary(kv => kv.Key, kv => kv.Value.ToArray());
        }
        finally
        {
            try { Directory.Delete(tmp, true); } catch { }
        }
    }

    private static readonly FieldInfo? SettingsField = typeof(SongEntry).GetField("_settings", BindingFlags.Instance | BindingFlags.NonPublic);

    /// <summary>The settings LoadChart builds its ParseSettings from (read off the entry with reflection), plus the
    /// ParseSettings that results, rebuilt exactly as IniSubEntry.LoadChart does.</summary>
    public static Obj DescribeSettings(SongEntry entry)
    {
        var o = new Obj();
        o.Add("entryType", entry.GetType().Name);
        var settings = SettingsField?.GetValue(entry);
        if (settings != null) o.Add("loaderSettings", Reflect.DumpMembers(settings, null));
        var chartFormatField = FindField(entry.GetType(), "_chartFormat");
        object? chartFormat = chartFormatField?.GetValue(entry);
        o.Add("chartFormat", chartFormat == null ? null : chartFormat.ToString());
        var parseDrums = FindMethod(entry.GetType(), "ParseDrumsType");
        var partsField = FindField(entry.GetType(), "_parts");
        object? drumsType = null;
        if (parseDrums != null && partsField != null)
            drumsType = parseDrums.Invoke(null, new[] { partsField.GetValue(entry) });
        if (settings != null)
        {
            var ls = (LoaderSettings) settings;
            var ps = new Obj()
                .Add("hopoThreshold", ls.HopoThreshold)
                .Add("sustainCutoffThreshold", ls.SustainCutoffThreshold)
                .Add("starPowerNote", ls.OverdiveMidiNote)
                .Add("tuningOffsetCents", ls.TuningOffsetCents)
                .Add("noteSnapThreshold", 0L)
                .Add("drumsType", drumsType == null ? null : Convert.ToInt64(drumsType))
                .Add("drumsTypeName", drumsType?.ToString())
                .Add("chordHopoCancellation", chartFormat != null && chartFormat.ToString() != "Chart");
            o.Add("parseSettings", ps);
        }
        return o;
    }

    private static FieldInfo? FindField(Type t, string name)
    {
        for (var b = t; b != null; b = b.BaseType)
        {
            var f = b.GetField(name, BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.DeclaredOnly);
            if (f != null) return f;
        }
        return null;
    }

    private static MethodInfo? FindMethod(Type t, string name)
    {
        for (var b = t; b != null; b = b.BaseType)
        {
            var m = b.GetMethod(name, BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.DeclaredOnly);
            if (m != null) return m;
        }
        return null;
    }

    /// <summary>Loads the chart of an entry exactly as the game does (SongEntry.LoadChart).</summary>
    public static void Load(SongData d)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            d.Settings = DescribeSettings(d.Entry!);
            d.Chart = d.Entry!.LoadChart();
            if (d.Chart == null) d.Error = "LoadChart returned null";
        }
        catch (Exception ex)
        {
            d.Error = "LoadChart threw " + ex.GetType().Name + ": " + ex.Message;
        }
        d.LoadMs = sw.Elapsed.TotalMilliseconds;
    }
}
