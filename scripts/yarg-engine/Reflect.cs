using System.Collections;
using System.Collections.Concurrent;
using System.Globalization;
using System.Reflection;
using YARG.Core.Chart;
using YARG.Core.Engine;

namespace YargEngineHarness;

/// <summary>One data member (instance field) mapped to its JS key.</summary>
public sealed class Member
{
    public required FieldInfo Field;
    public required string Key;
    public required string CSharpName;
    public required string DeclaringClass;
    public bool Disambiguated;
}

public sealed class NoteRefs
{
    private readonly Dictionary<object, (int Parent, int Child)> _map = new(ReferenceEqualityComparer.Instance);

    public static NoteRefs Build<T>(IReadOnlyList<T> notes) where T : Note<T>
    {
        var refs = new NoteRefs();
        for (int i = 0; i < notes.Count; i++)
        {
            refs._map[notes[i]] = (i, -1);
            for (int c = 0; c < notes[i].ChildNotes.Count; c++)
                refs._map[notes[i].ChildNotes[c]] = (i, c);
        }
        return refs;
    }

    public object? Resolve(object note)
    {
        if (!_map.TryGetValue(note, out var r)) return "outside";
        if (r.Child < 0) return r.Parent;
        return new Obj().Add("note", r.Parent).Add("child", r.Child);
    }
}

public static class Reflect
{
    private static readonly ConcurrentDictionary<Type, Member[]> MemberCache = new();

    public static string LowerFirst(string s)
    {
        if (s.Length == 0) return s;
        return char.ToLowerInvariant(s[0]) + s.Substring(1);
    }

    /// <summary>C# member name to JS key.</summary>
    public static string JsKey(string csName)
    {
        if (csName.StartsWith('<'))
        {
            int end = csName.IndexOf('>');
            csName = csName.Substring(1, end - 1); // <Foo>k__BackingField -> Foo
        }
        if (csName.StartsWith('_')) return csName;
        return LowerFirst(csName);
    }

    public static bool IsNoteType(Type t)
    {
        for (var b = t; b != null; b = b.BaseType)
            if (b.IsGenericType && b.GetGenericTypeDefinition() == typeof(Note<>)) return true;
        return false;
    }

    private static bool IsExcludedType(Type t)
    {
        if (typeof(Delegate).IsAssignableFrom(t)) return true;
        if (typeof(SyncTrack).IsAssignableFrom(t)) return true;
        if (typeof(BaseStats).IsAssignableFrom(t)) return true;
        if (typeof(BaseEngineParameters).IsAssignableFrom(t)) return true;
        for (var b = t; b != null; b = b.BaseType)
            if (b.IsGenericType && b.GetGenericTypeDefinition() == typeof(InstrumentDifficulty<>)) return true;
        return false;
    }

    private static string ClassName(Type t)
    {
        var n = t.Name;
        int tick = n.IndexOf('`');
        return tick >= 0 ? n.Substring(0, tick) : n;
    }

    /// <summary>All instance fields (any visibility) of the type and its base classes, minus delegates and
    /// excluded object graphs, with JS keys. Colliding keys are suffixed with $DeclaringClass.</summary>
    public static Member[] GetMembers(Type type)
    {
        return MemberCache.GetOrAdd(type, static t =>
        {
            var chain = new List<Type>();
            for (var b = t; b != null && b != typeof(object) && b != typeof(ValueType); b = b.BaseType) chain.Add(b);
            chain.Reverse();
            var list = new List<Member>();
            foreach (var c in chain)
            {
                var fields = c.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly);
                foreach (var f in fields)
                {
                    if (IsExcludedType(f.FieldType)) continue;
                    list.Add(new Member { Field = f, Key = JsKey(f.Name), CSharpName = f.Name, DeclaringClass = ClassName(c) });
                }
            }
            var groups = list.GroupBy(m => m.Key).Where(g => g.Count() > 1);
            foreach (var g in groups)
                foreach (var m in g)
                {
                    m.Key = m.Key + "$" + m.DeclaringClass;
                    m.Disambiguated = true;
                }
            list.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
            return list.ToArray();
        });
    }

    /// <summary>Dump a value as JSON-ready objects. depth guards against cycles in unexpected graphs.</summary>
    public static object? Dump(object? v, NoteRefs? notes, int depth = 0)
    {
        if (v == null) return null;
        if (depth > 12) return "depth-limit";
        var t = v.GetType();
        if (t.IsEnum) return Convert.ToInt64(v, CultureInfo.InvariantCulture);
        if (t.IsPrimitive || v is string || v is decimal)
        {
            if (v is float f) return (double) f;
            if (v is char ch) return (int) ch;
            return v;
        }
        if (IsNoteType(t)) return notes?.Resolve(v) ?? "note";
        if (v is IDictionary dict)
        {
            var pairs = new List<(object K, object? V)>();
            foreach (DictionaryEntry e in dict) pairs.Add((e.Key, e.Value));
            pairs.Sort((a, b) => Comparer<object>.Default.Compare(a.K, b.K));
            return pairs.Select(p => (object?) new object?[] { Dump(p.K, notes, depth + 1), Dump(p.V, notes, depth + 1) }).ToList();
        }
        if (v is IEnumerable en)
        {
            var list = new List<object?>();
            foreach (var item in en) list.Add(Dump(item, notes, depth + 1));
            return list;
        }
        return DumpMembers(v, notes, depth + 1);
    }

    /// <summary>All data members of an object (structs and classes), keys sorted ordinally.</summary>
    public static Obj DumpMembers(object v, NoteRefs? notes, int depth = 0, Func<Member, bool>? skip = null)
    {
        var o = new Obj();
        foreach (var m in GetMembers(v.GetType()))
        {
            if (skip != null && skip(m)) continue;
            o.Add(m.Key, Dump(m.Field.GetValue(v), notes, depth));
        }
        return o;
    }

    /// <summary>Public instance fields and readable public properties, keys sorted ordinally (used for stats).</summary>
    public static (string Key, object? Value)[] DumpPublic(object v, NoteRefs? notes)
    {
        var t = v.GetType();
        var result = new List<(string, object?)>();
        foreach (var f in t.GetFields(BindingFlags.Instance | BindingFlags.Public))
            result.Add((JsKey(f.Name), Dump(f.GetValue(v), notes)));
        foreach (var p in t.GetProperties(BindingFlags.Instance | BindingFlags.Public))
        {
            if (p.GetIndexParameters().Length > 0 || !p.CanRead) continue;
            object? val;
            try { val = p.GetValue(v); }
            catch (Exception ex) { val = "error: " + (ex.InnerException ?? ex).GetType().Name; }
            result.Add((JsKey(p.Name), Dump(val, notes)));
        }
        result.Sort((a, b) => string.CompareOrdinal(a.Item1, b.Item1));
        return result.ToArray();
    }

    public static string[] PublicKeys(Type t)
    {
        var keys = new List<string>();
        foreach (var f in t.GetFields(BindingFlags.Instance | BindingFlags.Public)) keys.Add(JsKey(f.Name));
        foreach (var p in t.GetProperties(BindingFlags.Instance | BindingFlags.Public))
            if (p.GetIndexParameters().Length == 0 && p.CanRead) keys.Add(JsKey(p.Name));
        keys.Sort(string.CompareOrdinal);
        return keys.ToArray();
    }
}
