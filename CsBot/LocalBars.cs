using System.Collections.Concurrent;
using System.Text.Json;

namespace CsBot;

// ============================================================================================
// CoinSwitch publishes closed candles late (observed: up to 15-25 minutes on 5 and 15-minute candles, and more than two hours on 1-hour
// candles). A strategy that waits for them acts far too late. The bot already reads the live price every few seconds, so it builds the bars itself:
// open / high / low / close of the price samples inside the bar, with no volume.
//
//   * History, and every bar CoinSwitch HAS published, comes from CoinSwitch as before; its official bar always wins.
//   * EXACT local bar: the builder saw the whole bar (first sample within 30 s of its start, last within 90 s of its end, no silence over 90 s).
//     Used 10 s after the bar closes.
//   * The forming bar is saved to data/state/localbars.json every 20 s and reloaded at start-up, so a restart or an update does not break the bar
//     it happens in (a restart shorter than 90 s counts as no gap).
//   * APPROXIMATE local bar (only when the caller allows it, i.e. paper trading and agents): the builder saw the END of the bar (so the close is right)
//     but not all of it, for example after a longer outage. Open is taken from the previous bar's close, and high and low are what was seen (plus
//     open and close). Used only after waiting min(half the bar, 10 min) for CoinSwitch's official bar, and flagged in the log.
//   * A bar is never invented when the builder did not even see the end of it; a hole stops the chain, and the bot waits for CoinSwitch for that bar.
// Each bar is processed once; an official bar that arrives later is ignored. Volume is 0 on local bars, so volume-based strategies are affected.
// Switch it off with the environment variable CS_LOCAL_BARS=0.
// ============================================================================================
public static class LocalBars
{
    public static bool Enabled => Environment.GetEnvironmentVariable("CS_LOCAL_BARS") != "0";
    public static readonly TimeSpan Grace = TimeSpan.FromSeconds(10);
    private const double MaxGapSec = 90, MaxStartLateSec = 30;
    private const int SaveEverySec = 20;

    /// <summary>Tests switch persistence off so they do not write files.</summary>
    internal static bool PersistEnabled = true;
    private static string StatePath => Path.Combine("data", "state", "localbars.json");

    private sealed class Feed
    {
        public readonly object Lock = new();
        public long Bucket = -1, LastTs;
        public double O, H, Lo, C;
        public bool Complete;
        public readonly List<Candle> Done = new();       // bars seen completely
        public readonly List<Candle> Approx = new();     // bars whose end was seen but not all of the bar
        public readonly HashSet<long> UsedLocal = new(), UsedApprox = new();
    }
    private static readonly ConcurrentDictionary<string, Feed> Feeds = new();
    private static bool _loaded;
    private static DateTime _lastSave = DateTime.MinValue;
    private static readonly object _ioLock = new();

    public static string Key(Market m, string exchange, string symbol, int intervalMin) => $"{m}|{exchange}|{symbol}|{intervalMin}";
    private static long Unix(DateTime d) => new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Utc)).ToUnixTimeSeconds();
    private static DateTime FromUnix(long s) => DateTimeOffset.FromUnixTimeSeconds(s).UtcDateTime;

    /// <summary>Feed one price sample (call every few seconds).</summary>
    public static void Record(string key, int intervalMin, double price, DateTime now)
    {
        if (!(price > 0)) return;
        EnsureLoaded();
        long step = intervalMin * 60L, ts = Unix(now), bucket = ts / step * step;
        var f = Feeds.GetOrAdd(key, _ => new Feed());
        lock (f.Lock)
        {
            if (f.Bucket != bucket)
            {
                if (f.Bucket >= 0 && f.Bucket < bucket) Finish(f, step);                    // the previous bar is over
                f.Bucket = bucket; f.O = f.H = f.Lo = f.C = price; f.LastTs = ts;
                f.Complete = ts - bucket <= MaxStartLateSec;                                // did we see the start of this bar?
            }
            else
            {
                if (ts - f.LastTs > MaxGapSec) f.Complete = false;                          // the feed went quiet inside the bar
                f.H = Math.Max(f.H, price); f.Lo = Math.Min(f.Lo, price); f.C = price; f.LastTs = ts;
            }
        }
        if (PersistEnabled && (DateTime.UtcNow - _lastSave).TotalSeconds >= SaveEverySec) { _lastSave = DateTime.UtcNow; TrySave(); }
    }

    private static void Finish(Feed f, long step)
    {
        long end = f.Bucket + step;
        if (end - f.LastTs > MaxGapSec) return;                                             // did not even see the end of the bar: the close is unknown, do not invent it
        var c = new Candle(FromUnix(f.Bucket), f.O, f.H, f.Lo, f.C, 0);
        var list = f.Complete ? f.Done : f.Approx;
        list.Add(c);
        if (list.Count > 100) list.RemoveAt(0);
    }

    /// <summary>CoinSwitch's candles plus any local bars that continue them without a gap. Safe to call as often as you like.</summary>
    public static List<Candle> Merge(string key, int intervalMin, IEnumerable<Candle> exchange, DateTime now, bool allowApprox = false)
    {
        var res = exchange.OrderBy(c => c.Time).ToList();
        if (!Enabled || res.Count == 0) return res;
        EnsureLoaded();
        if (!Feeds.TryGetValue(key, out var f)) return res;
        var step = TimeSpan.FromMinutes(intervalMin);
        var approxWait = TimeSpan.FromMinutes(Math.Min(intervalMin / 2.0, 10));
        var expected = res[^1].Time + step;
        double prevClose = res[^1].Close;
        lock (f.Lock)
        {
            var all = f.Done.Select(c => (Bar: c, Exact: true)).Concat(allowApprox ? f.Approx.Select(c => (Bar: c, Exact: false)) : Enumerable.Empty<(Candle Bar, bool Exact)>()).OrderBy(x => x.Bar.Time).ToList();
            foreach (var (c, exact) in all)
            {
                if (c.Time < expected) continue;                                            // CoinSwitch already has it
                if (c.Time > expected) break;                                               // a bar is missing: wait for CoinSwitch rather than leave a hole
                if (c.Time + step + (exact ? Grace : approxWait) > now) break;              // not closed long enough
                var bar = exact ? c : new Candle(c.Time, prevClose, Math.Max(c.High, Math.Max(prevClose, c.Close)), Math.Min(c.Low, Math.Min(prevClose, c.Close)), c.Close, 0);
                res.Add(bar); (exact ? f.UsedLocal : f.UsedApprox).Add(Unix(c.Time));
                expected += step; prevClose = bar.Close;
            }
        }
        return res;
    }

    /// <summary>True if this bar was supplied by the local builder from a fully watched bar.</summary>
    public static bool WasLocal(string key, DateTime barTime) => Feeds.TryGetValue(key, out var f) && f.UsedLocal.Contains(Unix(barTime));
    /// <summary>True if this bar was supplied as an approximation (the builder did not see all of it).</summary>
    public static bool WasApprox(string key, DateTime barTime) => Feeds.TryGetValue(key, out var f) && f.UsedApprox.Contains(Unix(barTime));
    /// <summary>For the log: "" for a CoinSwitch bar, otherwise a tag saying where the bar came from.</summary>
    public static string Tag(string key, DateTime barTime) =>
        WasLocal(key, barTime) ? "  [built from the live price: CoinSwitch's candle was late]" :
        WasApprox(key, barTime) ? "  [APPROXIMATE bar built from the live price (part of it was not watched): CoinSwitch's candle was late]" : "";
    /// <summary>How many bars this feed has supplied so far (exact + approximate).</summary>
    public static int UsedCount(string key) => Feeds.TryGetValue(key, out var f) ? f.UsedLocal.Count + f.UsedApprox.Count : 0;

    // ---------------- persistence: keep the forming bar across restarts ----------------

    private sealed record FeedState(long Bucket, long LastTs, double O, double H, double Lo, double C, bool Complete, List<double[]> Done, List<double[]> Approx, List<long> UsedLocal, List<long> UsedApprox);
    private static double[] Enc(Candle c) => new[] { (double)Unix(c.Time), c.Open, c.High, c.Low, c.Close };
    private static Candle Dec(double[] a) => new(FromUnix((long)a[0]), a[1], a[2], a[3], a[4], 0);

    internal static void SaveTo(string path)
    {
        var snap = new Dictionary<string, FeedState>();
        foreach (var kv in Feeds)
            lock (kv.Value.Lock)
            {
                var f = kv.Value;
                snap[kv.Key] = new FeedState(f.Bucket, f.LastTs, f.O, f.H, f.Lo, f.C, f.Complete, f.Done.Select(Enc).ToList(), f.Approx.Select(Enc).ToList(), f.UsedLocal.ToList(), f.UsedApprox.ToList());
            }
        lock (_ioLock)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(snap));
            File.Move(tmp, path, true);
        }
    }

    internal static void LoadFrom(string path)
    {
        if (!File.Exists(path)) return;
        var snap = JsonSerializer.Deserialize<Dictionary<string, FeedState>>(File.ReadAllText(path));
        if (snap == null) return;
        foreach (var (key, s) in snap)
        {
            var f = Feeds.GetOrAdd(key, _ => new Feed());
            lock (f.Lock)
            {
                f.Bucket = s.Bucket; f.LastTs = s.LastTs; f.O = s.O; f.H = s.H; f.Lo = s.Lo; f.C = s.C; f.Complete = s.Complete;
                f.Done.Clear(); f.Done.AddRange(s.Done.Select(Dec)); f.Approx.Clear(); f.Approx.AddRange(s.Approx.Select(Dec));
                f.UsedLocal.Clear(); foreach (var x in s.UsedLocal) f.UsedLocal.Add(x);
                f.UsedApprox.Clear(); foreach (var x in s.UsedApprox) f.UsedApprox.Add(x);
            }
        }
    }

    private static void TrySave() { try { SaveTo(StatePath); } catch { /* a failed save must never disturb trading */ } }

    private static void EnsureLoaded()
    {
        if (_loaded) return;
        _loaded = true;
        if (!PersistEnabled) return;
        try { LoadFrom(StatePath); } catch { /* a damaged file is ignored */ }
        AppDomain.CurrentDomain.ProcessExit += (_, _) => TrySave();
    }

    /// <summary>Forget everything (tests).</summary>
    internal static void Reset() { Feeds.Clear(); _loaded = true; }
}