using System.Globalization;
using System.Text;
using YARG.Core;
using YARG.Core.Chart;
using YARG.Core.Engine.Drums;
using YARG.Core.Engine.Drums.Engines;
using YARG.Core.Engine.Guitar.Engines;
using YARG.Core.Game;

namespace YargEngineHarness;

public static class Program
{
    public static int Main(string[] args)
    {
        CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;
        CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
        try
        {
            if (args.Length == 0) { Console.Error.WriteLine("usage: play|charts|describe ..."); return 2; }
            switch (args[0])
            {
                case "play": return RunPlay(args.Skip(1).ToArray());
                case "charts": return RunCharts(args.Skip(1).ToArray());
                case "describe": return Describe.Run(args.Skip(1).ToArray());
                default: Console.Error.WriteLine("unknown mode " + args[0]); return 2;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("fatal: " + ex);
            return 2;
        }
    }

    private static string Sanitize(string id)
    {
        var sb = new StringBuilder();
        foreach (var ch in id)
            sb.Append(char.IsAsciiLetterOrDigit(ch) || ch is '.' or '-' or '_' ? ch : '_');
        return sb.Length == 0 ? "case" : sb.ToString();
    }

    private static int RunPlay(string[] args)
    {
        var outDir = args[0];
        Directory.CreateDirectory(outDir);
        var files = new List<string>();
        foreach (var a in args.Skip(1))
        {
            if (a.StartsWith('@')) files.AddRange(File.ReadAllLines(a.Substring(1)).Select(l => l.Trim()).Where(l => l.Length > 0));
            else files.Add(a);
        }

        var cases = new List<(string File, CaseSpec Spec)>();
        int failures = 0;
        foreach (var f in files)
        {
            try
            {
                var spec = CaseSpec.Parse(File.ReadAllText(f), Path.GetFileNameWithoutExtension(f));
                // A relative songDir is relative to the case file.
                if (!Path.IsPathRooted(spec.SongDir))
                    spec.SongDir = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Path.GetFullPath(f)) ?? ".", spec.SongDir));
                cases.Add((f, spec));
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"{f}: cannot parse case: {ex.Message}");
                failures++;
            }
        }

        // Scan every distinct song folder once (one RunScan call), load each chart once.
        var dirs = cases.Select(c => Scan.Norm(c.Spec.SongDir)).Distinct().ToList();
        var scanned = dirs.Count > 0 ? Scan.ScanDirs(dirs, out var bad) : new();
        var songs = new Dictionary<string, SongData>();
        foreach (var d in dirs)
        {
            var sd = new SongData { Dir = d };
            if (!scanned.TryGetValue(d, out var entries) || entries.Length == 0)
                sd.Error = "YARG's scanner produced no entry for " + Path.GetFileName(d) + " (needs notes.chart + an audio file name such as song.ogg; see docs)";
            else
            {
                sd.Entry = entries[0];
                Scan.Load(sd);
            }
            songs[d] = sd;
        }

        foreach (var (file, spec) in cases)
        {
            var outFile = Path.Combine(outDir, Sanitize(spec.Id) + ".json");
            string json;
            try
            {
                var sd = songs[Scan.Norm(spec.SongDir)];
                if (sd.Error != null && sd.Chart == null) throw new InvalidOperationException(sd.Error);
                json = Play.Run(spec, sd);
                // The case succeeded structurally; a mid-run engine exception is recorded in "error" by Play.
                if (json.Contains("\"error\":{")) { Console.Error.WriteLine($"{spec.Id}: engine threw (see error in output)"); failures++; }
                else Console.WriteLine($"{spec.Id}: ok");
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"{spec.Id}: {ex.GetType().Name}: {ex.Message}");
                json = Json.ToText(new Obj().Add("format", 1).Add("case", new Obj().Add("id", spec.Id))
                    .Add("error", new Obj().Add("type", ex.GetType().Name).Add("message", ex.Message)));
                failures++;
            }
            File.WriteAllText(outFile, json, new UTF8Encoding(false));
        }
        return failures == 0 ? 0 : 1;
    }

    private static int RunCharts(string[] args)
    {
        var opt = new Charts.Options { OutDir = args[0] };
        for (int i = 1; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--song": opt.Songs.Add(args[++i]); break;
                case "--root": opt.Roots.Add(args[++i]); break;
                case "--list": opt.Lists.Add(args[++i]); break;
                case "--instruments": opt.Instruments = args[++i].Split(',', StringSplitOptions.RemoveEmptyEntries); break;
                case "--difficulties": opt.Difficulties = args[++i].Split(',', StringSplitOptions.RemoveEmptyEntries); break;
                case "--limit": opt.Limit = int.Parse(args[++i], CultureInfo.InvariantCulture); break;
                case "--no-notes": opt.NoNotes = true; break;
                case "--strict": opt.Strict = true; break;
                case "--vocals": opt.Vocals = true; break;
                default: throw new ArgumentException("unknown option " + args[i]);
            }
        }
        return Charts.Run(opt);
    }
}
