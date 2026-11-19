using System.Reflection;
using System.Text;
using System.Text.Json;
using YARG.Core;
using YARG.Core.Chart;
using YARG.Core.Engine;
using YARG.Core.Engine.Drums;
using YARG.Core.Engine.Drums.Engines;
using YARG.Core.Engine.Guitar;
using YARG.Core.Engine.Guitar.Engines;
using YARG.Core.Game;
using YARG.Core.Input;

namespace YargEngineHarness;

public sealed class InputSpec
{
    public double T;
    public int Action;
    public JsonElement Value;
    public double? Arrive;
    public double ArrivalTime => Arrive ?? T;
}

public sealed class CaseSpec
{
    public string Id = "";
    public string SongDir = "";
    public string Instrument = "";
    public string Difficulty = "";
    public double SongSpeed = 1.0;
    public bool HasPractice;
    public uint PracticeStart;
    public uint PracticeEnd;
    public List<double> Frames = new();
    public List<InputSpec> Inputs = new();
    public bool OutChart = true, OutEvents = true, OutFrames = true;
    public bool EmulateEngineManager;
    public StarPowerActivationType SpActivation = StarPowerActivationType.RightmostNote;

    public static CaseSpec Parse(string json, string fallbackId)
    {
        using var doc = JsonDocument.Parse(json);
        var r = doc.RootElement;
        var c = new CaseSpec
        {
            Id = r.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.String ? id.GetString()! : fallbackId,
            SongDir = r.GetProperty("songDir").GetString()!,
            Instrument = r.GetProperty("instrument").GetString()!,
            Difficulty = r.GetProperty("difficulty").GetString()!,
        };
        if (r.TryGetProperty("songSpeed", out var sp)) c.SongSpeed = sp.GetDouble();
        if (r.TryGetProperty("practice", out var pr) && pr.ValueKind == JsonValueKind.Object)
        {
            c.HasPractice = true;
            c.PracticeStart = pr.TryGetProperty("startTick", out var s) ? s.GetUInt32() : 0;
            c.PracticeEnd = pr.TryGetProperty("endTick", out var e) ? e.GetUInt32() : uint.MaxValue;
        }
        var fr = r.GetProperty("frames");
        if (fr.ValueKind == JsonValueKind.Array)
        {
            foreach (var f in fr.EnumerateArray()) c.Frames.Add(f.GetDouble());
        }
        else
        {
            double start = fr.GetProperty("start").GetDouble();
            double end = fr.GetProperty("end").GetDouble();
            double dt = fr.GetProperty("dt").GetDouble();
            if (!(dt > 0)) throw new InvalidOperationException("frames.dt must be > 0");
            for (int i = 0; ; i++)
            {
                double t = start + i * dt;
                if (!(t <= end)) break;
                c.Frames.Add(t);
            }
        }
        if (r.TryGetProperty("inputs", out var ins))
        {
            foreach (var i in ins.EnumerateArray())
            {
                c.Inputs.Add(new InputSpec
                {
                    T = i.GetProperty("t").GetDouble(),
                    Action = i.GetProperty("a").GetInt32(),
                    Value = i.GetProperty("v").Clone(),
                    Arrive = i.TryGetProperty("arrive", out var a) && a.ValueKind == JsonValueKind.Number ? a.GetDouble() : null,
                });
            }
        }
        if (r.TryGetProperty("output", out var o))
        {
            if (o.TryGetProperty("chart", out var x)) c.OutChart = x.GetBoolean();
            if (o.TryGetProperty("events", out x)) c.OutEvents = x.GetBoolean();
            if (o.TryGetProperty("frames", out x)) c.OutFrames = x.GetBoolean();
        }
        if (r.TryGetProperty("emulateEngineManager", out var em)) c.EmulateEngineManager = em.GetBoolean();
        if (r.TryGetProperty("starPowerActivation", out var spa)) c.SpActivation = Enum.Parse<StarPowerActivationType>(spa.GetString()!);
        return c;
    }
}

public static class Play
{
    // EnginePreset.Default thresholds as the game players pass them (BasePlayer / FiveFretGuitarPlayer / DrumsPlayer).
    private static readonly float[] GuitarStars = { 0.06f, 0.12f, 0.2f, 0.47f, 0.78f, 1.15f };
    private static readonly float[] BassStars = { 0.05f, 0.1f, 0.19f, 0.47f, 0.78f, 1.15f };
    private static readonly float[] DrumStars = { 0.06f, 0.12f, 0.2f, 0.45f, 0.75f, 1.09f };
    private static readonly float[] SoloBonusStars = { 0.05f, 0.1f, 0.2f, 0.35f, 0.65f, 0.95f };

    public static GameInput MakeInput(bool drums, InputSpec s)
    {
        var v = s.Value;
        if (drums || s.Action == (int) GuitarAction.Whammy)
        {
            float f = v.ValueKind switch
            {
                JsonValueKind.True => 1f,
                JsonValueKind.False => 0f,
                JsonValueKind.Number => (float) v.GetDouble(),
                _ => throw new InvalidOperationException("input v must be bool or number"),
            };
            return new GameInput(s.T, s.Action, f);
        }
        bool b = v.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Number => v.GetDouble() != 0,
            _ => throw new InvalidOperationException("input v must be bool or number"),
        };
        return new GameInput(s.T, s.Action, b);
    }

    private sealed class Sim
    {
        public BaseEngine Engine = null!;
        public NoteRefs Refs = null!;
        public readonly List<string> Events = new();
        public int Frame = -1;
        private int _seq;

        public void Log(string name, params object?[] args)
        {
            var o = new Obj().Add("n", _seq++).Add("frame", Frame).Add("name", name).Add("time", Engine.CurrentTime)
                .Add("args", args.ToList());
            Events.Add(Json.ToText(o));
        }

        public object? N(object note) => Refs.Resolve(note);
        public object? Dump(object? v) => Reflect.Dump(v, Refs);
    }

    private static void SubscribeBase(Sim s, BaseEngine e)
    {
        e.OnStarPowerStatus += a => s.Log("OnStarPowerStatus", a);
        e.OnStarPowerReady += () => s.Log("OnStarPowerReady");
        e.OnSoloStart += x => s.Log("OnSoloStart", s.Dump(x));
        e.OnSoloEnd += x => s.Log("OnSoloEnd", s.Dump(x));
        e.OnCodaStart += x => s.Log("OnCodaStart", s.Dump(x));
        e.OnCodaEnd += x => s.Log("OnCodaEnd", s.Dump(x));
        e.OnComboReset += () => s.Log("OnComboReset");
        e.OnComboIncrement += a => s.Log("OnComboIncrement", a);
        e.OnUnisonBonusAwarded += () => s.Log("OnUnisonBonusAwarded");
        e.OnPlayerRevived += () => s.Log("OnPlayerRevived");

        // CodaSection.OnLaneHit is wired by the game layer, not by Core; reachable through the engine's coda list.
        var codasField = typeof(BaseEngine).GetField("Codas", BindingFlags.Instance | BindingFlags.NonPublic);
        if (codasField?.GetValue(e) is List<CodaSection> codas)
        {
            for (int i = 0; i < codas.Count; i++)
            {
                int ci = i;
                codas[i].OnLaneHit += lane => s.Log("OnLaneHit", ci, lane);
            }
        }
    }

    private static void SubscribeGeneric<TNote, TParams, TStats>(Sim s, BaseEngine<TNote, TParams, TStats> e)
        where TNote : Note<TNote>
        where TParams : BaseEngineParameters
        where TStats : BaseStats, new()
    {
        e.OnNoteHit += (i, n) => s.Log("OnNoteHit", i, s.N(n));
        e.OnNoteMissed += (i, n) => s.Log("OnNoteMissed", i, s.N(n));
        e.OnStarPowerPhraseHit += n => s.Log("OnStarPowerPhraseHit", s.N(n));
        e.OnStarPowerPhraseMissed += n => s.Log("OnStarPowerPhraseMissed", s.N(n));
        e.OnSustainStart += n => s.Log("OnSustainStart", s.N(n));
        e.OnSustainEnd += (n, t, fin) => s.Log("OnSustainEnd", s.N(n), t, fin);
        e.OnCountdownChange += (len, end) => s.Log("OnCountdownChange", len, end);
    }

    public static string Run(CaseSpec c, SongData song)
    {
        var inst = Enum.Parse<Instrument>(c.Instrument);
        var diff = Enum.Parse<Difficulty>(c.Difficulty);
        bool drums = inst is Instrument.ProDrums or Instrument.FourLaneDrums;
        if (!drums && inst is not (Instrument.FiveFretGuitar or Instrument.FiveFretBass))
            throw new InvalidOperationException("unsupported instrument " + c.Instrument);
        var chart = song.Chart ?? throw new InvalidOperationException(song.Error ?? "chart not loaded");

        return drums ? RunDrums(c, song, chart, inst, diff) : RunGuitar(c, song, chart, inst, diff);
    }

    private static string RunGuitar(CaseSpec c, SongData song, SongChart chart, Instrument inst, Difficulty diff)
    {
        var track = chart.GetFiveFretTrack(inst).Clone();
        var full = track.GetDifficulty(diff); // KeyNotFoundException when the difficulty does not exist
        var fullRefs = NoteRefs.Build(full.Notes);
        var chartObj = c.OutChart ? BuildChart(song, chart, track, full, fullRefs) : null;

        var notes = full;
        int offset = 0;
        if (c.HasPractice)
        {
            var list = full.Notes.Where(n => n.Tick >= c.PracticeStart && n.Tick < c.PracticeEnd).ToList();
            offset = list.Count > 0 ? full.Notes.IndexOf(list[0]) : 0;
            notes = new InstrumentDifficulty<GuitarNote>(full.Instrument, full.Difficulty, list, full.Phrases, full.TextEvents, full.RangeShiftEvents);
        }

        bool isBass = inst == Instrument.FiveFretBass;
        var ps = EnginePreset.Default.FiveFretGuitar.Create(isBass ? BassStars : GuitarStars, SoloBonusStars, isBass);
        var engine = new YargFiveFretGuitarEngine(notes, chart.SyncTrack, ps, false);
        var sim = new Sim { Engine = engine, Refs = NoteRefs.Build(notes.Notes) };
        SubscribeBase(sim, engine);
        SubscribeGeneric(sim, engine);
        engine.OnOverstrum += () => sim.Log("OnOverstrum");
        return Drive(c, sim, engine, engine.EngineStats, notes.Notes, false, chartObj, offset);
    }

    private static string RunDrums(CaseSpec c, SongData song, SongChart chart, Instrument inst, Difficulty diff)
    {
        var track = chart.GetDrumsTrack(inst).Clone();
        var full = track.GetDifficulty(diff);
        // DrumsPlayer.FinishInitialization: marks the notes that activate Star Power at the end of each fill.
        full.SetDrumActivationFlags(c.SpActivation);
        var fullRefs = NoteRefs.Build(full.Notes);
        var chartObj = c.OutChart ? BuildChart(song, chart, track, full, fullRefs) : null;

        var notes = full;
        int offset = 0;
        if (c.HasPractice)
        {
            var list = full.Notes.Where(n => n.Tick >= c.PracticeStart && n.Tick < c.PracticeEnd).ToList();
            offset = list.Count > 0 ? full.Notes.IndexOf(list[0]) : 0;
            notes = new InstrumentDifficulty<DrumNote>(full.Instrument, full.Difficulty, list, full.Phrases, full.TextEvents, full.RangeShiftEvents);
        }

        var mode = inst == Instrument.ProDrums ? DrumsEngineParameters.DrumMode.ProFourLane : DrumsEngineParameters.DrumMode.NonProFourLane;
        var ps = EnginePreset.Default.Drums.Create(DrumStars, SoloBonusStars, mode);
        var engine = new YargDrumsEngine(notes, chart.SyncTrack, ps, false, false);
        var sim = new Sim { Engine = engine, Refs = NoteRefs.Build(notes.Notes) };
        SubscribeBase(sim, engine);
        SubscribeGeneric(sim, engine);
        engine.OnOverhit += () => sim.Log("OnOverhit");
        engine.OnPadHit += (action, hit, bonus, overhitLane, type, vel) =>
            sim.Log("OnPadHit", (int) action, hit, bonus, overhitLane, (int) type, vel);
        return Drive(c, sim, engine, engine.EngineStats, notes.Notes, true, chartObj, offset);
    }

    private static Obj BuildChart<T>(SongData song, SongChart chart, InstrumentTrack<T> track, InstrumentDifficulty<T> diff, NoteRefs refs)
        where T : Note<T>
    {
        var avail = new List<object?>();
        foreach (Difficulty d in Enum.GetValues<Difficulty>())
            if (track.HasDifficulty(d)) avail.Add(d.ToString());
        return new Obj()
            .Add("settings", song.Settings)
            .Add("syncTrack", ChartDump.DumpSync(chart.SyncTrack))
            .Add("availableDifficulties", avail)
            .Add("track", ChartDump.DumpDifficulty(diff, refs));
    }

    private static string Drive<T>(CaseSpec c, Sim sim, BaseEngine engine, BaseStats stats, List<T> engineNotes, bool drums,
        Obj? chartObj, int offset) where T : Note<T>
    {
        // Practice speed rule of TrackPlayer.SetPracticeSection: speed is clamped to >= 1 in practice.
        double speed = c.HasPractice ? (c.SongSpeed >= 1 ? c.SongSpeed : 1) : c.SongSpeed;
        int starCount = 0;
        if (c.EmulateEngineManager)
        {
            engine.OnStarPowerStatus += active =>
            {
                starCount += active ? 1 : -1;
                starCount = Math.Clamp(starCount, 0, int.MaxValue);
                engine.UpdateBandMultiplier(Math.Max(starCount * 2, 1));
            };
        }
        engine.SetSpeed(speed);
        if (c.HasPractice)
        {
            engine.Reset(true);
            if (engineNotes.Count > 0)
            {
                engineNotes[0].OverridePreviousNote();
                engineNotes[^1].OverrideNextNote();
            }
        }

        var parameters = Reflect.DumpMembers(engine.BaseParameters, null);

        var inputs = new List<GameInput>(c.Inputs.Count);
        foreach (var i in c.Inputs) inputs.Add(MakeInput(drums, i));
        var pending = Enumerable.Range(0, inputs.Count).ToList();

        var frames = new List<string>();
        var prevEngine = new Dictionary<string, string>();
        var prevStats = new Dictionary<string, string>();
        Obj? error = null;
        var engineMembers = Reflect.GetMembers(engine.GetType());

        Dictionary<string, string> SnapEngine()
        {
            var d = new Dictionary<string, string>();
            foreach (var m in engineMembers)
            {
                if (m.CSharpName == "Notes") continue;
                d[m.Key] = Json.ToText(Reflect.Dump(m.Field.GetValue(engine), sim.Refs));
            }
            return d;
        }
        Dictionary<string, string> SnapStats()
        {
            var d = new Dictionary<string, string>();
            foreach (var (k, v) in Reflect.DumpPublic(stats, sim.Refs)) d[k] = Json.ToText(v);
            return d;
        }
        Raw Delta(Dictionary<string, string> cur, Dictionary<string, string> prev)
        {
            var o = new Obj();
            foreach (var k in cur.Keys.OrderBy(x => x, StringComparer.Ordinal))
                if (!prev.TryGetValue(k, out var pv) || pv != cur[k]) o.Add(k, new Raw(cur[k]));
            return new Raw(Json.ToText(o));
        }

        int frameIndex = 0;
        try
        {
            foreach (var ft in c.Frames)
            {
                sim.Frame = frameIndex;
                var queued = new List<object?>();
                var stillPending = new List<int>();
                foreach (int idx in pending)
                {
                    if (c.Inputs[idx].ArrivalTime <= ft)
                    {
                        var input = inputs[idx];
                        engine.QueueInput(ref input);
                        queued.Add(new Obj().Add("i", idx).Add("time", input.Time));
                    }
                    else stillPending.Add(idx);
                }
                pending = stillPending;

                engine.Update(ft);

                if (c.OutFrames)
                {
                    var curE = SnapEngine();
                    var curS = SnapStats();
                    var fo = new Obj()
                        .Add("i", frameIndex)
                        .Add("time", ft)
                        .Add("queued", queued)
                        .Add("eventCount", sim.Events.Count)
                        .Add("engine", Delta(curE, prevEngine))
                        .Add("stats", Delta(curS, prevStats));
                    frames.Add(Json.ToText(fo));
                    prevEngine = curE;
                    prevStats = curS;
                }
                frameIndex++;
            }
        }
        catch (Exception ex)
        {
            error = new Obj().Add("frame", frameIndex).Add("type", ex.GetType().Name).Add("message", ex.Message)
                .Add("stack", ex.StackTrace);
        }

        var finalEngine = SnapEngine();
        var finalStats = SnapStats();
        var fe = new Obj();
        foreach (var k in finalEngine.Keys.OrderBy(x => x, StringComparer.Ordinal)) fe.Add(k, new Raw(finalEngine[k]));
        var fs = new Obj();
        foreach (var k in finalStats.Keys.OrderBy(x => x, StringComparer.Ordinal)) fs.Add(k, new Raw(finalStats[k]));
        var finalNotes = ChartDump.DumpNotes(engineNotes, sim.Refs);

        var caseObj = new Obj()
            .Add("id", c.Id)
            .Add("instrument", c.Instrument)
            .Add("difficulty", c.Difficulty)
            .Add("songSpeed", c.SongSpeed)
            .Add("engineSongSpeed", speed)
            .Add("practice", c.HasPractice ? new Obj().Add("startTick", c.PracticeStart).Add("endTick", c.PracticeEnd) : null)
            .Add("engineNoteOffset", offset)
            .Add("emulateEngineManager", c.EmulateEngineManager)
            .Add("starPowerActivation", drums ? c.SpActivation.ToString() : null)
            .Add("frameCount", c.Frames.Count)
            .Add("inputCount", c.Inputs.Count);

        var root = new Obj()
            .Add("format", 1)
            .Add("case", caseObj)
            .Add("parameters", parameters);
        if (chartObj != null) root.Add("chart", chartObj);
        if (c.OutEvents) root.Add("events", sim.Events.Select(e => (object?) new Raw(e)).ToList());
        if (c.OutFrames) root.Add("frames", frames.Select(f => (object?) new Raw(f)).ToList());
        root.Add("unqueuedInputs", pending.Cast<object?>().ToList());
        root.Add("final", new Obj().Add("stats", fs).Add("engine", fe).Add("notes", finalNotes));
        root.Add("error", error);
        return Json.ToText(root);
    }
}
