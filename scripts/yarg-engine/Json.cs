using System.Collections;
using System.Globalization;
using System.Text;

namespace YargEngineHarness;

/// <summary>Insertion-ordered JSON object.</summary>
public sealed class Obj
{
    public readonly List<KeyValuePair<string, object?>> Items = new();

    public Obj Add(string key, object? value)
    {
        Items.Add(new KeyValuePair<string, object?>(key, value));
        return this;
    }
}

/// <summary>A value that is already JSON text.</summary>
public readonly record struct Raw(string Json);

public static class Json
{
    public static string ToText(object? value)
    {
        var sb = new StringBuilder();
        Write(sb, value);
        return sb.ToString();
    }

    public static void Write(StringBuilder sb, object? value)
    {
        switch (value)
        {
            case null: sb.Append("null"); break;
            case Raw r: sb.Append(r.Json); break;
            case bool b: sb.Append(b ? "true" : "false"); break;
            case string s: WriteString(sb, s); break;
            case double d: WriteDouble(sb, d); break;
            case float f: WriteDouble(sb, (double) f); break;
            case int i: sb.Append(i.ToString(CultureInfo.InvariantCulture)); break;
            case uint ui: sb.Append(ui.ToString(CultureInfo.InvariantCulture)); break;
            case long l: sb.Append(l.ToString(CultureInfo.InvariantCulture)); break;
            case ulong ul: sb.Append(ul.ToString(CultureInfo.InvariantCulture)); break;
            case short sh: sb.Append(sh.ToString(CultureInfo.InvariantCulture)); break;
            case ushort us: sb.Append(us.ToString(CultureInfo.InvariantCulture)); break;
            case byte by: sb.Append(by.ToString(CultureInfo.InvariantCulture)); break;
            case sbyte sb8: sb.Append(sb8.ToString(CultureInfo.InvariantCulture)); break;
            case Obj o:
                sb.Append('{');
                for (int k = 0; k < o.Items.Count; k++)
                {
                    if (k > 0) sb.Append(',');
                    WriteString(sb, o.Items[k].Key);
                    sb.Append(':');
                    Write(sb, o.Items[k].Value);
                }
                sb.Append('}');
                break;
            case IEnumerable e:
                sb.Append('[');
                bool first = true;
                foreach (var item in e)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Write(sb, item);
                }
                sb.Append(']');
                break;
            default:
                throw new InvalidOperationException("Cannot write " + value.GetType());
        }
    }

    public static void WriteDouble(StringBuilder sb, double d)
    {
        if (double.IsNaN(d)) sb.Append("\"NaN\"");
        else if (double.IsPositiveInfinity(d)) sb.Append("\"Infinity\"");
        else if (double.IsNegativeInfinity(d)) sb.Append("\"-Infinity\"");
        else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
    }

    public static void WriteString(StringBuilder sb, string s)
    {
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20 || c > 0x7e)
                        sb.Append("\\u").Append(((int) c).ToString("x4", CultureInfo.InvariantCulture));
                    else
                        sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
    }
}
