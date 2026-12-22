using System.Text.Json;

namespace CsBot;

// ============================================================================================
// Protection for leveraged positions.
//
// All four limits are measured in % OF YOUR CAPITAL, not in price %, because with leverage the
// two are very different: a position of L x capital loses (price move) x L of your capital.
//   stop loss   : close when the trade has lost this % of capital        -> price distance = stopPct / L
//   take profit : close when the trade has gained this % of capital      -> price distance = takePct / L
//   trailing    : close when it falls this % of capital from its best    -> price distance = trailPct / L
//   guard       : close when price has covered this % of the distance to liquidation (about 1/L away)
// L is the size of the position as a multiple of capital at entry (for example 10 for 10x fully in).
// 0 turns a limit off. They are read from the strategy's settings: stopPct, takePct, trailPct, guardPct.
//
// In backtests and paper trading the levels are checked against each candle's high and low, and the exit
// fills at the level (at the open if the candle gaps through it). In LIVE trading this wrapper can only act
// when a candle has closed; for protection that rests on the exchange, see LiveProtection.cs.
// ============================================================================================

public sealed record ProtectionSpec(double StopPct, double TakePct, double TrailPct, double GuardPct, bool ExchangeOrders, bool ReenterAfterTake = false, double PartialPct = 0)
{
    public static readonly string[] Keys = { "stopPct", "takePct", "trailPct", "guardPct", "exchStops", "reTake", "partialPct", "autoRisk", "autoAtr", "autoMaxNotional", "autoRR", "autoMin" };   // includes the automatic-sizing settings so they travel and are stripped together
    public bool Any => StopPct > 0 || TakePct > 0 || TrailPct > 0 || GuardPct > 0;

    public static ProtectionSpec FromParams(Dictionary<string, JsonElement>? p)
    {
        double auto = StrategyRegistry.Num(p, "autoRisk", 0), rr = StrategyRegistry.Num(p, "autoRR", 0);
        double stop = StrategyRegistry.Num(p, "stopPct", 0), take = StrategyRegistry.Num(p, "takePct", 0);
        if (auto > 0 && stop == 0) stop = auto;                       // automatic sizing: the stop risks what you chose (the volatility stop can only be tighter)
        if (auto > 0 && take == 0 && rr > 0) take = auto * rr;        // take profit as a multiple of the risk
        return new(stop, take, StrategyRegistry.Num(p, "trailPct", 0), StrategyRegistry.Num(p, "guardPct", 0), StrategyRegistry.Num(p, "exchStops", 0) > 0, StrategyRegistry.Num(p, "reTake", 0) > 0, StrategyRegistry.Num(p, "partialPct", 0));
    }

    public void Validate()
    {
        foreach (var (name, v, max) in new[] { ("Stop loss", StopPct, 100.0), ("Take profit", TakePct, 10000.0), ("Trailing stop", TrailPct, 100.0), ("Liquidation guard", GuardPct, 95.0) })
            if (double.IsNaN(v) || v < 0 || v > max) throw new ArgumentException($"{name} must be between 0 and {max:0}% of capital (0 = off).");
        if (double.IsNaN(PartialPct) || PartialPct < 0 || PartialPct > 95) throw new ArgumentException("Partial take profit must close between 1 and 95% of the position (0 = close all at the take profit).");
        if (PartialPct > 0 && !(TakePct > 0)) throw new ArgumentException("A partial take profit needs a take profit level.");
    }

    /// <summary>Settings without the protection keys, plus the protection read from them. Used where leverage is applied AFTER the strategy is built.</summary>
    public static (Dictionary<string, JsonElement>? Clean, ProtectionSpec Spec) Split(Dictionary<string, JsonElement>? p)
    {
        var spec = FromParams(p);
        if (p == null) return (null, spec);
        return (p.Where(kv => !Keys.Contains(kv.Key)).ToDictionary(kv => kv.Key, kv => kv.Value), spec);
    }
}

public static class Protection
{
    /// <summary>Stop price, take-profit price and trailing distance (as a price fraction) for a position entered at <paramref name="entry"/>.</summary>
    public static (double? Stop, double? Take, double TrailDist) Levels(ProtectionSpec s, int dir, double entry, double effLev)
    {
        double lev = Math.Max(effLev, 1e-9);
        double dist = double.PositiveInfinity;
        if (s.StopPct > 0) dist = s.StopPct / 100 / lev;
        if (s.GuardPct > 0) dist = Math.Min(dist, s.GuardPct / 100 / lev);          // liquidation is roughly 1/L away
        double? stop = double.IsInfinity(dist) ? null : entry * (1 - dir * Math.Min(dist, 0.999));
        double? take = null;
        if (s.TakePct > 0) { double x = s.TakePct / 100 / lev; if (dir > 0 || x < 0.999) take = entry * (1 + dir * x); }   // a short cannot gain more than 100%
        return (stop, take, s.TrailPct > 0 ? Math.Min(s.TrailPct / 100 / lev, 0.999) : 0);
    }

    /// <summary>The protected trades (entry, stop, take profit, trailing stop) of a strategy, or none if it is not protected. Used by the chart.</summary>
    /// <summary>Marks the open trade as a real position when the account holds a position on the same side. The chart labels only those on the price axis.</summary>
    public static ProtectionSegment[] MarkLive(ProtectionSegment[] segs, double netUnits)
    {
        foreach (var g in segs) if (g.T1 == 0) g.Live = Math.Abs(netUnits) > 1e-9 && Math.Sign(netUnits) == g.Dir;
        return segs;
    }

    public static ProtectionSegment[] Snapshot(IStrategy? s, int last = 400) => s is ProtectedStrategy ps ? ps.Segments(last) : Array.Empty<ProtectionSegment>();

    /// <summary>Wraps a factory so every strategy it builds is protected. No limits set = the factory is returned untouched.</summary>
    public static Func<IStrategy> Apply(Func<IStrategy> factory, ProtectionSpec spec)
    {
        spec.Validate();
        return spec.Any ? () => new ProtectedStrategy(factory(), spec) : factory;
    }
}

/// <summary>One protected trade as the chart draws it: entry, the stop and take-profit levels, the trailing stop path, and how it ended. Times are unix seconds of the candle.</summary>
public sealed class ProtectionSegment
{
    public long T0 { get; set; }                 // candle where the trade was decided (entry price = that candle's close)
    public long T1 { get; set; }                 // candle where it ended; 0 while the trade is still open
    public int Dir { get; set; }                 // 1 long, -1 short
    public double Entry { get; set; }
    public double Stop { get; set; }             // fixed stop level, 0 = none
    public double Take { get; set; }             // take-profit level, 0 = none
    public string Exit { get; set; } = "";       // "stop", "take", "trail" (the trailing stop), "signal" (the strategy closed or flipped it), "" while open
    public double ExitPrice { get; set; }
    public long PartT { get; set; }              // candle where part of the position was sold at the take profit (0 = none)
    public double PartPx { get; set; }           // the price that part was sold at (the candle's close: the bot acts on candle closes)
    public bool Live { get; set; }               // set by the trader: this open trade is a REAL position the account holds (not just the strategy's own bookkeeping)
    public List<double[]> Trail { get; set; } = new();   // [time, trailing-stop level], one per candle while open (empty when no trailing stop)
}

public sealed class ProtectedStrategy : IStrategy
{
    private const int MaxSegments = 400;
    private readonly IStrategy _s;
    private readonly ProtectionSpec _p;
    private int _dir, _blocked;
    private double _stop, _take, _trail, _extreme, _scale = 1;      // _scale < 1 after a partial take profit: the share of the position that is still held
    private readonly List<ProtectionSegment> _segs = new();
    private ProtectionSegment? _open;

    public ProtectedStrategy(IStrategy inner, ProtectionSpec spec) { _s = inner; _p = spec; }
    public string Name => _s.Name;
    public int WarmupBars => _s.WarmupBars;
    /// <summary>The position being protected and its current levels (for logs and tests).</summary>
    public (int Dir, double Stop, double Take) State => (_dir, EffectiveStop(), _take);

    private static long Unix(DateTime d) => new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Utc)).ToUnixTimeSeconds();
    private double TrailLevel() => _trail > 0 && _dir != 0 ? (_dir > 0 ? _extreme * (1 - _trail) : _extreme * (1 + _trail)) : 0;

    private double EffectiveStop()
    {
        double s = _stop, t = TrailLevel();
        if (t > 0) s = s == 0 ? t : (_dir > 0 ? Math.Max(s, t) : Math.Min(s, t));      // the tighter of the fixed and the trailing stop
        return s;
    }

    private void OpenSegment(long t, int dir, double entry)
    {
        lock (_segs)
        {
            _open = new ProtectionSegment { T0 = t, Dir = dir, Entry = entry, Stop = _stop, Take = _take };
            if (_trail > 0) _open.Trail.Add(new[] { (double)t, TrailLevel() });
            _segs.Add(_open);
            if (_segs.Count > MaxSegments) _segs.RemoveAt(0);
        }
    }
    private void CloseSegment(long t, string kind, double px)
    {
        lock (_segs) { if (_open == null) return; _open.T1 = t; _open.Exit = kind; _open.ExitPrice = px; _open = null; }
    }
    private void MarkPartial(long t, double px) { lock (_segs) { if (_open != null) { _open.PartT = t; _open.PartPx = px; } } }
    private void TrackTrail(long t) { lock (_segs) { if (_open != null && _trail > 0) _open.Trail.Add(new[] { (double)t, TrailLevel() }); } }

    /// <summary>Copies of the most recent trades' levels (safe to call from another thread while the strategy runs).</summary>
    public ProtectionSegment[] Segments(int last = MaxSegments)
    {
        lock (_segs)
            return _segs.Skip(Math.Max(0, _segs.Count - last)).Select(g => new ProtectionSegment
            {
                T0 = g.T0,
                T1 = g.T1,
                Dir = g.Dir,
                Entry = g.Entry,
                Stop = g.Stop,
                Take = g.Take,
                Exit = g.Exit,
                ExitPrice = g.ExitPrice,
                PartT = g.PartT,
                PartPx = g.PartPx,
                Trail = g.Trail.Select(x => new[] { x[0], x[1] }).ToList()
            }).ToArray();
    }

    public Decision OnCandle(Candle c)
    {
        long t = Unix(c.Time);
        var d = _s.OnCandle(c);                                                        // the wrapped strategy always sees every candle
        double w = double.IsFinite(d.TargetWeight) ? d.TargetWeight : 0;
        double? exit = null;

        // 1) the position that was open during this candle: did it touch a protective level? (the stop wins if both are inside one candle)
        if (_dir != 0)
        {
            bool lg = _dir > 0;
            double stop = EffectiveStop();
            bool stopHit = stop > 0 && (lg ? c.Low <= stop : c.High >= stop);
            bool takeHit = _take > 0 && (lg ? c.High >= _take : c.Low <= _take);
            string kind = "";
            if (stopHit)
            {
                exit = lg ? Math.Min(c.Open, stop) : Math.Max(c.Open, stop);          // a gap through the level fills at the open
                double tl = TrailLevel();
                kind = tl > 0 && (_stop == 0 || (lg ? tl > _stop : tl < _stop)) ? "trail" : "stop";
            }
            else if (takeHit && _p.PartialPct > 0)
            {   // sell only part at the target; the rest keeps running with the trailing stop, the stop loss and the strategy's own exit
                _scale = 1 - _p.PartialPct / 100; _take = 0;
                MarkPartial(t, c.Close);
            }
            else if (takeHit) { exit = lg ? Math.Max(c.Open, _take) : Math.Min(c.Open, _take); kind = "take"; }
            if (exit != null) { CloseSegment(t, kind, exit.Value); _blocked = kind == "take" && _p.ReenterAfterTake ? 0 : _dir; _dir = 0; _stop = _take = _trail = 0; _scale = 1; w = 0; }
            else if (_trail > 0) { _extreme = lg ? Math.Max(_extreme, c.High) : Math.Min(_extreme, c.Low); TrackTrail(t); }
        }

        // 2) after a protective exit the strategy is ignored until it stops wanting that side (no instant re-entry into the same trade)
        if (exit == null && _blocked != 0) { if (Math.Sign(w) == _blocked) w = 0; else _blocked = 0; }

        // 3) the wrapped strategy closed the position itself (its own stop or target)
        if (exit == null && d.ExitPrice != null) { CloseSegment(t, "signal", d.ExitPrice.Value); _dir = 0; _stop = _take = _trail = 0; _scale = 1; }

        // 4) a new entry, or a flip: work out its levels from the entry price and its size
        int sgn = Math.Abs(w) < 1e-9 ? 0 : Math.Sign(w);
        if (sgn == 0) { if (_dir != 0) CloseSegment(t, "signal", c.Close); _dir = 0; _stop = _take = _trail = 0; _scale = 1; }
        else if (sgn != _dir)
        {
            if (_dir != 0) CloseSegment(t, "signal", c.Close);
            _dir = sgn; _extreme = c.Close; _scale = 1;
            var (stop, take, trail) = Protection.Levels(_p, sgn, c.Close, Math.Abs(w));
            if (_s is IProvidesStops ps)                                                   // automatic sizing: use the volatility stop it sized the trade for
            {
                if (ps.StopDistance > 0) { double s2 = c.Close * (1 - sgn * Math.Min(ps.StopDistance, 0.999)); stop = stop is double s1 ? (sgn > 0 ? Math.Max(s1, s2) : Math.Min(s1, s2)) : s2; }
                if (ps.TakeDistance > 0 && (sgn > 0 || ps.TakeDistance < 0.999)) { double t2 = c.Close * (1 + sgn * ps.TakeDistance); take = take is double t1 ? (sgn > 0 ? Math.Min(t1, t2) : Math.Max(t1, t2)) : t2; }
            }
            _stop = stop ?? 0; _take = take ?? 0; _trail = trail;
            OpenSegment(t, sgn, c.Close);
        }
        return new Decision(w * _scale, exit ?? d.ExitPrice);                          // after a partial take profit only the remaining share is wanted
    }
}