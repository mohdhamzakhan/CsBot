using System.Collections.Concurrent;

namespace CsBot;

// ============================================================================================
// CoinSwitch publishes closed candles late (about every 30 minutes, whatever the timeframe), so a 5- or 15-minute strategy
// would see its candles up to 25 minutes after they closed. The bot already reads the live price every few seconds, so it can
// build the bar itself: open / high / low / close of the price samples inside the bar, with no volume.
//
//   * History (and every bar CoinSwitch HAS published) comes from CoinSwitch as before.
//   * A bar CoinSwitch has not published yet is taken from the local builder, but only if the builder saw the WHOLE bar:
//     its first sample within 30 s of the bar's start, its last within 90 s of its end, and no gap longer than 90 s inside.
//   * Local bars are used only as an unbroken continuation of CoinSwitch's last bar (never leaving a hole), and only
//     10 s after the bar has closed. Each bar is processed once; if CoinSwitch's official version arrives later it is ignored.
// Differences from the official bar: highs and lows are sampled every few seconds (a spike between samples is missed), the open is the first
// sample after the bar starts, and volume is 0, so strategies that use volume (VWAP, volume filters) see wrong volume on these bars.
// Switch it off with the environment variable CS_LOCAL_BARS=0.
// ============================================================================================
public static class LocalBars
{
    public static bool Enabled => Environment.GetEnvironmentVariable("CS_LOCAL_BARS") != "0";
    public static readonly TimeSpan Grace = TimeSpan.FromSeconds(10);
    private const double MaxGapSec = 90, MaxStartLateSec = 30;

    private sealed class Feed
    {
        public readonly object Lock = new();
        public long Bucket = -1;
        public double O, H, Lo, C;
        public DateTime Last;
        public bool Complete;
        public readonly List<Candle> Done = new();
        public readonly HashSet<long> UsedLocal = new();
    }
    private static readonly ConcurrentDictionary<string, Feed> Feeds = new();

    public static string Key(Market m, string exchange, string symbol, int intervalMin) => $"{m}|{exchange}|{symbol}|{intervalMin}";
    private static long Unix(DateTime d) => new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Utc)).ToUnixTimeSeconds();
    private static DateTime FromUnix(long s) => DateTimeOffset.FromUnixTimeSeconds(s).UtcDateTime;

    /// <summary>Feed one price sample (call every few seconds).</summary>
    public static void Record(string key, int intervalMin, double price, DateTime now)
    {
        if (!(price > 0)) return;
        long step = intervalMin * 60L, ts = Unix(now), bucket = ts / step * step;
        var f = Feeds.GetOrAdd(key, _ => new Feed());
        lock (f.Lock)
        {
            if (f.Bucket != bucket)
            {
                if (f.Bucket >= 0 && f.Bucket < bucket) Finish(f, step);                    // the previous bar is over
                f.Bucket = bucket; f.O = f.H = f.Lo = f.C = price; f.Last = now;
                f.Complete = ts - bucket <= MaxStartLateSec;                                // did we see the start of this bar?
            }
            else
            {
                if ((now - f.Last).TotalSeconds > MaxGapSec) f.Complete = false;            // the feed went quiet inside the bar
                f.H = Math.Max(f.H, price); f.Lo = Math.Min(f.Lo, price); f.C = price; f.Last = now;
            }
        }
    }

    private static void Finish(Feed f, long step)
    {
        long end = f.Bucket + step;
        if (!f.Complete || end - Unix(f.Last) > MaxGapSec) return;                          // saw only part of the bar: do not invent it
        f.Done.Add(new Candle(FromUnix(f.Bucket), f.O, f.H, f.Lo, f.C, 0));
        if (f.Done.Count > 100) f.Done.RemoveAt(0);
    }

    /// <summary>CoinSwitch's candles plus any locally built bars that continue them without a gap. Safe to call as often as you like.</summary>
    public static List<Candle> Merge(string key, int intervalMin, IEnumerable<Candle> exchange, DateTime now)
    {
        var res = exchange.OrderBy(c => c.Time).ToList();
        if (!Enabled || res.Count == 0 || !Feeds.TryGetValue(key, out var f)) return res;
        var step = TimeSpan.FromMinutes(intervalMin);
        var expected = res[^1].Time + step;
        lock (f.Lock)
            foreach (var c in f.Done.OrderBy(c => c.Time))
            {
                if (c.Time < expected) continue;                                            // CoinSwitch already has it
                if (c.Time > expected) break;                                               // a bar is missing: wait for CoinSwitch rather than leave a hole
                if (c.Time + step + Grace > now) break;                                     // not closed long enough
                res.Add(c); f.UsedLocal.Add(Unix(c.Time)); expected += step;
            }
        return res;
    }

    /// <summary>True if this bar was supplied by the local builder (for the log).</summary>
    public static bool WasLocal(string key, DateTime barTime) =>
        Feeds.TryGetValue(key, out var f) && (f.UsedLocal.Contains(Unix(barTime)));

    /// <summary>Forget everything (tests).</summary>
    internal static void Reset() => Feeds.Clear();
}