using System.Collections.Concurrent;
using System.Text.Json;

namespace CsBot;

public sealed record LiveBar(long T, double O, double H, double L, double C);
public sealed record LiveTick(double Price, double? Bid, double? Ask, double? ChangePct, double? High, double? Low, double? Volume,
    long At, double? FundingRate, double? MarkPrice, long? NextFunding, LiveBar? Bar);

/// <summary>
/// Latest price + 24h stats (+ the still-forming candle when the exchange returns it), cached for a couple of seconds
/// so several browser tabs cannot exhaust CoinSwitch's rate limits.
/// </summary>
public static class LiveFeed
{
    private sealed record Entry(DateTime At, LiveTick Tick);
    private sealed record BarEntry(DateTime At, LiveBar? Bar);
    private static readonly ConcurrentDictionary<string, Entry> _ticks = new();
    private static readonly ConcurrentDictionary<string, BarEntry> _bars = new();
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> _locks = new();
    private static readonly Dictionary<string, DateTime> _lastTry = new();
    public static async Task<LiveTick> GetAsync(
        Market m,
        string exchange,
        string symbol,
        int intervalMin,
        CancellationToken ct)
    {
        string key = $"{m}|{exchange}|{symbol}|{intervalMin}";

        if (_ticks.TryGetValue(key, out var hit) &&
            DateTime.UtcNow - hit.At < TimeSpan.FromMilliseconds(1500))
            return hit.Tick;

        var gate = _locks.GetOrAdd(key, _ => new SemaphoreSlim(1, 1));

        await gate.WaitAsync(ct);

        try
        {
            if (_ticks.TryGetValue(key, out hit) &&
                DateTime.UtcNow - hit.At < TimeSpan.FromMilliseconds(1500))
                return hit.Tick;

            // Check whether this key was recently attempted
            string tryKey = key;

            bool recentlyTried;

            lock (_lastTry)
            {
                recentlyTried =
                    _lastTry.TryGetValue(tryKey, out var t) &&
                    DateTime.UtcNow - t < TimeSpan.FromSeconds(60);
            }

            if (recentlyTried)
            {
                // Return cached tick if available
                if (_ticks.TryGetValue(key, out hit))
                    return hit.Tick;
            }

            if (!CoinSwitchClient.HasEnvKeys)
                throw new InvalidOperationException(
                    "Set CS_API_KEY and CS_SECRET_KEY to see live prices.");

            // Record attempt timestamp before fetching
            lock (_lastTry)
            {
                _lastTry[tryKey] = DateTime.UtcNow;
            }

            var cs = CoinSwitchClient.Shared;

            LiveTick tick = m == Market.Spot
                ? ParseSpot(await cs.SpotTickerAsync(exchange, symbol, ct))
                : ParseFutures(await cs.FuturesTickerAsync(symbol, ct));

            if (m == Market.Spot && (tick.Bid == null || tick.Ask == null))
            {
                // The spot ticker reports 0 for bid/ask,
                // so read the best prices from the order book instead.
                try
                {
                    var (bid, ask) = BestBidAsk(
                        await cs.SpotDepthAsync(exchange, symbol, ct));

                    tick = tick with { Bid = bid, Ask = ask };
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    // Leave them blank
                }
            }

            if (tick.Price <= 0)
                throw new InvalidOperationException(
                    "The exchange returned no price for " + symbol);

            if (tick.At <= 0)
                tick = tick with
                {
                    At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                };

            tick = tick with
            {
                Bar = await FormingBarAsync(
                    cs, m, exchange, symbol, intervalMin,
                    key, tick.Price, ct)
            };

            _ticks[key] = new Entry(DateTime.UtcNow, tick);

            return tick;
        }
        finally
        {
            gate.Release();
        }
    }

    private static double Num(JsonElement e, string n) => CoinSwitchClient.Num(e, n);
    private static double? Opt(JsonElement e, string n) => e.TryGetProperty(n, out _) ? Num(e, n) : null;

    private static double? Pos(double? x) => x is > 0 ? x : null;

    /// <summary>Best (first) price of a book side. Accepts [[price, qty], ...] or [{"price": ...}, ...], numbers or strings.</summary>
    private static double? FirstPrice(JsonElement side)
    {
        if (side.ValueKind != JsonValueKind.Array || side.GetArrayLength() == 0) return null;
        var e = side[0];
        double? Parse(JsonElement v) => v.ValueKind switch
        {
            JsonValueKind.Number => v.GetDouble(),
            JsonValueKind.String when double.TryParse(v.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) => d,
            _ => null
        };
        double? p = e.ValueKind switch
        {
            JsonValueKind.Array when e.GetArrayLength() > 0 => Parse(e[0]),
            JsonValueKind.Object => new[] { "price", "p", "rate" }.Select(n => e.TryGetProperty(n, out var v) ? Parse(v) : null).FirstOrDefault(x => x != null),
            _ => Parse(e)
        };
        return Pos(p);
    }

    public static (double? Bid, double? Ask) BestBidAsk(JsonElement book) =>
        book.ValueKind == JsonValueKind.Object
            ? (book.TryGetProperty("bids", out var b) ? FirstPrice(b) : null, book.TryGetProperty("asks", out var a) ? FirstPrice(a) : null)
            : (null, null);

    public static LiveTick ParseSpot(JsonElement t) =>
        new(Num(t, "lastPrice"), Pos(Opt(t, "bidPrice")), Pos(Opt(t, "askPrice")), Opt(t, "percentageChange"), Opt(t, "highPrice"),
            Opt(t, "lowPrice"), Opt(t, "quoteVolume"), (long)Num(t, "at"), null, null, null, null);

    public static LiveTick ParseFutures(JsonElement t) =>
        new(Num(t, "last_price"), Opt(t, "best_bid_price"), Opt(t, "best_ask_price"), Opt(t, "price_24h_pcnt"), Opt(t, "high_price_24h"),
            Opt(t, "low_price_24h"), Opt(t, "quote_asset_volume_24h"), (long)Num(t, "timestamp"), Opt(t, "funding_rate"), Opt(t, "mark_price"),
            t.TryGetProperty("next_funding_timestamp", out _) ? (long)Num(t, "next_funding_timestamp") : null, null);

    /// <summary>Best effort: ask for the last couple of candles; if the newest has not closed yet it is the forming bar.</summary>
    private sealed class Forming
    {
        public long T; public double O, H, L, C;
        public bool FromExchange;          // true once the open came from the candles endpoint
        public DateTime LastSeedTry;
    }
    private static readonly ConcurrentDictionary<string, Forming> _forming = new();

    /// <summary>Forming candle built from the ticker. The candles endpoint is called at most once per bar (plus one retry a minute if that call failed).</summary>
    private static async Task<LiveBar?> FormingBarAsync(CoinSwitchClient cs, Market m, string exchange, string symbol,
        int intervalMin, string key, double price, CancellationToken ct)
    {
        long stepSec = intervalMin * 60L;
        long start = DateTimeOffset.UtcNow.ToUnixTimeSeconds() / stepSec * stepSec;   // 5m / 15m bars start on exact multiples
        var f = _forming.GetOrAdd(key, _ => new Forming());

        if (f.T != start)                                   // a new bar has begun: reset
        {
            double prevClose = f.C;                         // the last price of the previous bar is the best guess for this open
            f.T = start; f.FromExchange = false; f.LastSeedTry = default;
            f.O = prevClose > 0 ? prevClose : price; f.H = Math.Max(f.O, price); f.L = Math.Min(f.O, price); f.C = price;
        }

        if (!f.FromExchange && DateTime.UtcNow - f.LastSeedTry > TimeSpan.FromSeconds(60))
        {
            f.LastSeedTry = DateTime.UtcNow;
            try
            {
                var now = DateTime.UtcNow; var step = TimeSpan.FromMinutes(intervalMin);
                var c = await cs.GetCandlesAsync(m, exchange, symbol, intervalMin, now - step * 2, now, null, ct);
                long startMs = start * 1000;
                foreach (var k in c)
                    if (new DateTimeOffset(DateTime.SpecifyKind(k.Time, DateTimeKind.Utc)).ToUnixTimeSeconds() == start)
                    { f.O = k.Open; f.H = k.High; f.L = k.Low; f.FromExchange = true; break; }
            }
            catch (Exception e) when (e is not OperationCanceledException) { /* keep the ticker-built bar; retry in a minute */ }
        }

        f.H = Math.Max(f.H, price); f.L = Math.Min(f.L, price); f.C = price;
        return new LiveBar(f.T, f.O, f.H, f.L, f.C);
    }
}
