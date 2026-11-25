using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using YARG.Core;
using YARG.Core.Chart;

namespace YargEngineHarness;

public static class Charts
{
    public sealed class Options
    {
        public List<string> Songs = new();
        public List<string> Roots = new();
        public List<string> Lists = new();
        public string[] Instruments = { "FiveFretGuitar", "FiveFretBass", "ProDrums", "FourLaneDrums" };
        public string[] Difficulties = { "Easy", "Medium", "Hard", "Expert", "ExpertPlus" };
        public int Limit = int.MaxValue;
        public bool NoNotes;
        public bool Strict;
        public bool Vocals;
        public string OutDir = "";
    }

    public static string FileNameFor(string songDir)
    {
        var hash = SHA1.HashData(Encoding.UTF8.GetBytes(songDir));
        return Convert.ToHexString(hash).Substring(0, 16).ToLowerInvariant() + ".json";
    }

    private static object? DumpTrack<T>(InstrumentTrack<T> track, Difficulty[] diffs, bool noNotes) where T : Note<T>
    {
        if (track.IsEmpty) return null;
        var cloned = track.Clone();
        var o = new Obj();
        foreach (var d in diffs)
        {
            if (!cloned.TryGetDifficulty(d, out var dd)) continue;
            var refs = NoteRefs.Build(dd.Notes);
            if (noNotes)
            {
                o.Add(d.ToString(), new Obj().Add("noteCount", dd.Notes.Count).Add("phraseCount", dd.Phrases.Count));
            }
            else o.Add(d.ToString(), ChartDump.DumpDifficulty(dd, refs));
        }
        return o;
    }

    // Vocals, harmonies, the lyrics line, sections and global events (--vocals).
    private static Obj DumpSong(SongChart chart)
    {
        static List<object?> Parts(VocalsTrack track)
        {
            var parts = new List<object?>();
            foreach (var part in track.Parts)
            {
                var phrases = new List<object?>();
                foreach (var phrase in part.NotePhrases)
                {
                    var refs = NoteRefs.Build(new List<VocalNote> { phrase.PhraseParentNote });
                    phrases.Add(new Obj()
                        .Add("tick", phrase.Tick)
                        .Add("tickLength", phrase.TickLength)
                        .Add("time", phrase.Time)
                        .Add("timeLength", phrase.TimeLength)
                        .Add("note", ChartDump.DumpNote(phrase.PhraseParentNote, refs))
                        .Add("lyrics", Reflect.Dump(phrase.Lyrics, null)));
                }
                parts.Add(new Obj().Add("isHarmony", part.IsHarmony).Add("phrases", phrases));
            }
            return parts;
        }
        return new Obj()
            .Add("sections", Reflect.Dump(chart.Sections, null))
            .Add("globalEvents", Reflect.Dump(chart.GlobalEvents, null))
            .Add("lyrics", Reflect.Dump(chart.Lyrics.Phrases, null))
            .Add("vocals", Parts(chart.Vocals))
            .Add("harmony", Parts(chart.Harmony));
    }

    public static int Run(Options opt)
    {
        Directory.CreateDirectory(opt.OutDir);
        var wall = Stopwatch.StartNew();

        var wanted = new List<string>();
        foreach (var l in opt.Lists)
            foreach (var line in File.ReadAllLines(l))
            {
                var t = line.Trim();
                if (t.Length == 0 || t.StartsWith('#')) continue;
                wanted.Add(Scan.Norm(t));
            }
        foreach (var s in opt.Songs) wanted.Add(Scan.Norm(s));

        // Scan everything once. Roots are scanned as trees; explicit songs/lists as song folders.
        var scanSw = Stopwatch.StartNew();
        var found = new Dictionary<string, SongEntryRef>();
        string bad = "";
        var scanTargets = wanted.Concat(opt.Roots).ToList();
        var scanned = scanTargets.Count > 0 ? Scan.ScanDirs(scanTargets, out bad) : new();
        foreach (var kv in scanned) found[kv.Key] = new SongEntryRef(kv.Value);
        scanSw.Stop();

        var wantedSet = new HashSet<string>(wanted);
        var folders = new List<string>(wanted);
        if (opt.Roots.Count > 0)
        {
            var rootNorms = opt.Roots.Select(Scan.Norm).ToList();
            foreach (var key in found.Keys.OrderBy(k => k, StringComparer.Ordinal))
                if (!wantedSet.Contains(key) && rootNorms.Any(r => key == r || key.StartsWith(r + Path.DirectorySeparatorChar)))
                    folders.Add(key);
        }
        folders = folders.Distinct().OrderBy(f => f, StringComparer.Ordinal).Take(opt.Limit).ToList();

        var diffs = opt.Difficulties.Select(Enum.Parse<Difficulty>).ToArray();
        var instruments = opt.Instruments.Select(Enum.Parse<Instrument>).ToArray();
        var index = new List<Obj>();
        object lockObj = new();
        int errors = 0;

        Parallel.ForEach(folders, new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount }, folder =>
        {
            var file = FileNameFor(folder);
            var rec = new Obj().Add("songDir", folder).Add("file", file);
            var sw = Stopwatch.StartNew();
            string? error = null;
            string json;
            try
            {
                if (!found.TryGetValue(folder, out var er) || er.Entries.Length == 0)
                    throw new InvalidOperationException("scan produced no entry for this folder (see badSongs in index)");
                var d = new SongData { Dir = folder, Entry = er.Entries[0] };
                Scan.Load(d);
                if (d.Error != null) throw new InvalidOperationException(d.Error);
                var chart = d.Chart!;
                var tracks = new Obj();
                foreach (var inst in instruments)
                {
                    try
                    {
                        object? t = inst switch
                        {
                            Instrument.FiveFretGuitar or Instrument.FiveFretBass or Instrument.FiveFretRhythm or Instrument.FiveFretCoopGuitar or Instrument.Keys =>
                                DumpTrack(chart.GetFiveFretTrack(inst), diffs, opt.NoNotes),
                            Instrument.ProDrums or Instrument.FourLaneDrums or Instrument.FiveLaneDrums =>
                                DumpTrack(chart.GetDrumsTrack(inst), diffs, opt.NoNotes),
                            _ => throw new InvalidOperationException("unsupported instrument"),
                        };
                        if (t != null) tracks.Add(inst.ToString(), t);
                    }
                    catch (Exception ex)
                    {
                        tracks.Add(inst.ToString(), new Obj().Add("error", ex.GetType().Name + ": " + ex.Message));
                    }
                }
                var root = new Obj()
                    .Add("format", 1)
                    .Add("songDir", folder)
                    .Add("ok", true)
                    .Add("settings", d.Settings)
                    .Add("syncTrack", ChartDump.DumpSync(chart.SyncTrack))
                    .Add("tracks", tracks);
                if (opt.Vocals) root.Add("song", DumpSong(chart));
                json = Json.ToText(root);
                rec.Add("loadMs", Math.Round(d.LoadMs, 3));
                rec.Add("ok", true);
                rec.Add("error", null);
            }
            catch (Exception ex)
            {
                error = ex.GetType().Name + ": " + ex.Message;
                json = Json.ToText(new Obj().Add("format", 1).Add("songDir", folder).Add("ok", false).Add("error", error));
                rec.Add("loadMs", null);
                rec.Add("ok", false);
                rec.Add("error", error);
                Interlocked.Increment(ref errors);
            }
            rec.Add("totalMs", Math.Round(sw.Elapsed.TotalMilliseconds, 3));
            File.WriteAllText(Path.Combine(opt.OutDir, file), json, new UTF8Encoding(false));
            lock (lockObj) index.Add(rec);
        });

        index.Sort((a, b) => string.CompareOrdinal((string) a.Items[0].Value!, (string) b.Items[0].Value!));
        var idx = new Obj()
            .Add("format", 1)
            .Add("songCount", folders.Count)
            .Add("errorCount", errors)
            .Add("scanMs", Math.Round(scanSw.Elapsed.TotalMilliseconds, 1))
            .Add("wallMs", Math.Round(wall.Elapsed.TotalMilliseconds, 1))
            .Add("badSongs", bad)
            .Add("songs", index);
        File.WriteAllText(Path.Combine(opt.OutDir, "index.json"), Json.ToText(idx), new UTF8Encoding(false));
        Console.WriteLine($"charts: {folders.Count} songs, {errors} errors, scan {scanSw.Elapsed.TotalSeconds:F1}s, wall {wall.Elapsed.TotalSeconds:F1}s");
        return errors == 0 || !opt.Strict ? 0 : 1;
    }

    public sealed class SongEntryRef
    {
        public YARG.Core.Song.SongEntry[] Entries;
        public SongEntryRef(YARG.Core.Song.SongEntry[] e) { Entries = e; }
    }
}
