using System.Text.Json;

namespace CsBot;

// ============================================================================================
// Where is the money going, and who is pushing? Built only from CoinSwitch's public futures market data.
//
//   ONE call (GET /trade/api/v2/futures/all-pairs/ticker) gives, for EVERY coin:
//       turnover (24h quote volume, USDT), 24h price change, open interest value (USDT), funding rate.
//   For the busiest TOP-N coins, two more calls each:
//       recent trades   -> TAKER buys vs sells. Each trade has m = "the buyer was the market maker". m = true means a SELLER hit the bid
//                          (a taker sell); m = false means a BUYER lifted the offer (a taker buy). This is who is actually pushing the price.
//       order book (L2) -> BUYERS WAITING (bid depth) vs SELLERS WAITING (ask depth), in USDT within +-0.5% of the mid price.
//
// Every trade has a buyer and a seller, so volume alone says nothing about who is stronger. Taker flow, book depth, funding and
// price change are PRESSURE INDICATORS: noisy snapshots, not predictions.
// Rate limits are 100 calls / 60 s per endpoint; a refresh is 1 + 2 x TOP-N calls (31 for N = 15), at most once a minute, paced, shared by all viewers.
// ============================================================================================

public sealed record CoinRow(string Symbol, string Coin, double Last, double ChangePct, double Turnover, double OiValue, double? Funding, long? NextFunding);
public sealed record CoinFlow(string Symbol, double TakerBuy, double TakerSell, int Trades, double WindowSec, double BidDepth, double AskDepth, double Mid, string? Error);
public sealed record FlowSnapshot(long UpdatedAt, long DetailAt, bool DetailPending, string? Error, IReadOnlyList<CoinRow> Coins, IReadOnlyList<CoinFlow> Detail);

public static class FlowMath
{
    /// <summary>A number that may arrive as a JSON number, a string, empty or missing.</summary>
    public static double Num(JsonElement e, string name)
    {
        if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty(name, out var v)) return double.NaN;
        return v.ValueKind switch
        {
            JsonValueKind.Number => v.GetDouble(),
            JsonValueKind.String => double.TryParse(v.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : double.NaN,
            _ => double.NaN
        };
    }
    private static double Z(double x) => double.IsNaN(x) || double.IsInfinity(x) ? 0 : x;

    /// <summary>The all-pairs ticker's data object (keyed by symbol) as one row per USDT coin.</summary>
    public static List<CoinRow> ParseAllPairs(JsonElement data)
    {
        var rows = new List<CoinRow>();
        if (data.ValueKind != JsonValueKind.Object) return rows;
        foreach (var p in data.EnumerateObject())
        {
            var t = p.Value; if (t.ValueKind != JsonValueKind.Object) continue;
            string sym = (t.TryGetProperty("symbol", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString() : p.Name) ?? p.Name;
            sym = sym.ToUpperInvariant();
            if (!sym.EndsWith("USDT") || sym.Length <= 4) continue;
            double turnover = Z(Num(t, "quote_asset_volume_24h"));
            if (turnover <= 0) continue;
            double f = Num(t, "funding_rate"), nf = Num(t, "next_funding_timestamp");
            rows.Add(new CoinRow(sym, sym[..^4], Z(Num(t, "last_price")), Z(Num(t, "price_24h_pcnt")), turnover, Z(Num(t, "open_interest_value")),
                double.IsNaN(f) ? null : f, double.IsNaN(nf) ? null : (long)nf));
        }
        return rows;
    }

    /// <summary>Taker buys and sells (in USDT) from a recent-trades array. m = true: the buyer was the market maker, so a seller was the taker.</summary>
    public static (double Buy, double Sell, int Count, double WindowSec) TakerSplit(JsonElement trades)
    {
        double buy = 0, sell = 0, t0 = double.MaxValue, t1 = double.MinValue; int n = 0;
        if (trades.ValueKind != JsonValueKind.Array) return (0, 0, 0, 0);
        foreach (var tr in trades.EnumerateArray())
        {
            double p = Num(tr, "p"), q = Num(tr, "q");
            if (!(p > 0) || !(q > 0)) continue;
            bool buyerIsMaker = tr.TryGetProperty("m", out var m) && m.ValueKind == JsonValueKind.True;
            if (buyerIsMaker) sell += p * q; else buy += p * q;
            n++;
            double ts = Num(tr, "E"); if (!double.IsNaN(ts)) { t0 = Math.Min(t0, ts); t1 = Math.Max(t1, ts); }
        }
        double window = n > 1 && t1 > t0 ? (t1 - t0) / 1000.0 : 0;
        return (buy, sell, n, window);
    }

    /// <summary>Buyers waiting (bids) and sellers waiting (asks), in USDT within pct% of the mid price. Mid = (best bid + best ask) / 2.</summary>
    public static (double Bid, double Ask, double Mid) Depth(JsonElement book, double pct = 0.5)
    {
        static List<(double P, double Q)> Levels(JsonElement b, string name)
        {
            var l = new List<(double, double)>();
            if (b.ValueKind != JsonValueKind.Object || !b.TryGetProperty(name, out var a) || a.ValueKind != JsonValueKind.Array) return l;
            foreach (var x in a.EnumerateArray())
            {
                if (x.ValueKind != JsonValueKind.Array || x.GetArrayLength() < 2) continue;
                double P(JsonElement e) => e.ValueKind == JsonValueKind.Number ? e.GetDouble() : double.TryParse(e.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : double.NaN;
                double p = P(x[0]), q = P(x[1]);
                if (p > 0 && q > 0) l.Add((p, q));
            }
            return l;
        }
        var bids = Levels(book, "bids"); var asks = Levels(book, "asks");
        if (bids.Count == 0 || asks.Count == 0) return (0, 0, 0);
        double mid = (bids.Max(x => x.P) + asks.Min(x => x.P)) / 2, lo = mid * (1 - pct / 100), hi = mid * (1 + pct / 100);
        return (bids.Where(x => x.P >= lo).Sum(x => x.P * x.Q), asks.Where(x => x.P <= hi).Sum(x => x.P * x.Q), mid);
    }
}

/// <summary>Where the data comes from (CoinSwitch, or a fake in tests).</summary>
public interface IFlowSource
{
    Task<JsonElement> AllPairsAsync(CancellationToken ct);              // the "data" object keyed by symbol
    Task<JsonElement> TradesAsync(string symbol, CancellationToken ct);  // the "data" array of trades
    Task<JsonElement> BookAsync(string symbol, CancellationToken ct);    // the "data" object with bids / asks
}

/// <summary>Uses three methods you add to CoinSwitchClient (see MARKET-FLOW-INSTALL.md).</summary>
public sealed class CoinSwitchFlowSource : IFlowSource
{
    private readonly CoinSwitchClient _cs;
    public CoinSwitchFlowSource(CoinSwitchClient cs) { _cs = cs; }
    public Task<JsonElement> AllPairsAsync(CancellationToken ct) => _cs.FuturesAllPairsTickerAsync(ct);
    public async Task<JsonElement> TradesAsync(string symbol, CancellationToken ct)
    { try { return await _cs.FuturesTradesAsync(symbol, ct); } catch (HttpRequestException) { return await _cs.FuturesTradesAsync(symbol.ToLowerInvariant(), ct); } }   // the docs show lower-case symbols for this endpoint
    public async Task<JsonElement> BookAsync(string symbol, CancellationToken ct)
    { try { return await _cs.FuturesOrderBookAsync(symbol, ct); } catch (HttpRequestException) { return await _cs.FuturesOrderBookAsync(symbol.ToLowerInvariant(), ct); } }
}

/// <summary>Collects the snapshot at most once per TTL, paced, and shares it between all viewers.</summary>
public sealed class MarketFlowService
{
    private readonly IFlowSource _src; private readonly int _topN; private readonly TimeSpan _ttl, _gap; private readonly Func<DateTime> _now;
    private readonly object _lock = new();
    private Task? _running;
    private TaskCompletionSource _coinsReady = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private List<CoinRow> _coins = new();
    private readonly Dictionary<string, CoinFlow> _detail = new();
    private DateTime _coinsAt = DateTime.MinValue, _detailAt = DateTime.MinValue, _backoffUntil = DateTime.MinValue;
    private string? _error; private bool _pending;

    public MarketFlowService(IFlowSource src, int topN = 15, TimeSpan? ttl = null, TimeSpan? callGap = null, Func<DateTime>? clock = null)
    { _src = src; _topN = Math.Clamp(topN, 1, 30); _ttl = ttl ?? TimeSpan.FromSeconds(60); _gap = callGap ?? TimeSpan.FromMilliseconds(300); _now = clock ?? (() => DateTime.UtcNow); }

    public int RefreshesStarted { get; private set; }

    private void StartIfNeeded()
    {
        lock (_lock)
        {
            if (_running != null && !_running.IsCompleted) return;
            if (_now() < _backoffUntil) return;
            if (_coinsAt != DateTime.MinValue && _now() - _coinsAt <= _ttl) return;
            RefreshesStarted++;
            _running = Task.Run(RefreshAsync);
        }
    }

    public async Task<FlowSnapshot> GetAsync(CancellationToken ct = default)
    {
        StartIfNeeded();
        Task wait; lock (_lock) wait = _coinsAt == DateTime.MinValue ? _coinsReady.Task : Task.CompletedTask;
        await wait.WaitAsync(ct);                                   // only the very first call waits (for the all-coins call); later calls return what is cached at once
        return Snapshot();
    }

    private static long Unix(DateTime d) => d == DateTime.MinValue ? 0 : new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Utc)).ToUnixTimeSeconds();

    private FlowSnapshot Snapshot()
    {
        lock (_lock)
        {
            var order = _coins.ToDictionary(c => c.Symbol, c => c.Turnover);
            return new FlowSnapshot(Unix(_coinsAt), Unix(_detailAt), _pending, _error, _coins.OrderByDescending(c => c.Turnover).ToList(),
                _detail.Values.OrderByDescending(d => order.GetValueOrDefault(d.Symbol)).ToList());
        }
    }

    private static string Explain(Exception e) => e switch
    {
        HttpRequestException h when h.Message.Contains("429") => "CoinSwitch says too many requests (rate limit). The next refresh waits a minute.",
        HttpRequestException h when h.Message.Contains("401") || h.Message.Contains("403") => "CoinSwitch rejected the API key or this machine's IP address. Check the API keys.",
        _ => "Could not read CoinSwitch market data: " + e.Message,
    };

    private async Task RefreshAsync()
    {
        try
        {
            var coins = FlowMath.ParseAllPairs(await _src.AllPairsAsync(CancellationToken.None));
            lock (_lock) { _coins = coins; _coinsAt = _now(); _error = coins.Count == 0 ? "CoinSwitch returned no futures coins." : null; _pending = coins.Count > 0; }
            _coinsReady.TrySetResult();
            var top = coins.OrderByDescending(c => c.Turnover).Take(_topN).ToList();
            foreach (var c in top)
            {
                var flow = await OneAsync(c.Symbol);
                lock (_lock) _detail[c.Symbol] = flow;
                if (flow.Error != null && flow.Error.Contains("429")) { lock (_lock) { _error = Explain(new HttpRequestException("429")); _backoffUntil = _now() + _ttl; } break; }
                if (_gap > TimeSpan.Zero) await Task.Delay(_gap);
            }
            lock (_lock)
            {
                _detailAt = _now(); _pending = false;
                foreach (var k in _detail.Keys.Where(k => top.All(t => t.Symbol != k)).ToList()) _detail.Remove(k);       // coins that left the top list
            }
        }
        catch (Exception e)
        {
            lock (_lock) { _error = Explain(e); _pending = false; _backoffUntil = _now() + _ttl; }
            _coinsReady.TrySetResult();                              // never leave the first caller hanging: it gets an empty snapshot that carries the error
        }
    }

    private async Task<CoinFlow> OneAsync(string symbol)
    {
        double buy = 0, sell = 0, win = 0, bid = 0, ask = 0, mid = 0; int n = 0; var errs = new List<string>();
        try { (buy, sell, n, win) = FlowMath.TakerSplit(await _src.TradesAsync(symbol, CancellationToken.None)); } catch (Exception e) { errs.Add("trades: " + e.Message); }
        try { (bid, ask, mid) = FlowMath.Depth(await _src.BookAsync(symbol, CancellationToken.None)); } catch (Exception e) { errs.Add("book: " + e.Message); }
        return new CoinFlow(symbol, buy, sell, n, win, bid, ask, mid, errs.Count == 0 ? null : string.Join("; ", errs));
    }
}

public static class FlowApi
{
    public static void MapFlow(this WebApplication app) =>
        app.MapGet("/api/flow", async (MarketFlowService s, CancellationToken ct) => Results.Ok(await s.GetAsync(ct)));
}