using System.Text.Json;

namespace CsBot;

// ============================================================================================
// Automatic position sizing (risk-based). Instead of "signal x leverage", the program decides the size:
//
//     stop distance  = atrMult x ATR(14) / price                         (how far price can move against you before the trade is wrong)
//     leverage L     = (riskPct / 100) / stop distance                    (so a stop-out loses about riskPct % of your capital)
//
// Calm market -> small stop distance -> larger position. Wild market -> smaller position. The result is then bounded:
//     <= your maximum leverage,   <= your maximum position size (in quote currency, if set),
//     >= the exchange's minimum order (skip the trade, or raise to the minimum if the risk at that size is still <= 1.5x what you chose).
// The size is fixed when a trade opens and not changed while it runs (no churn, no extra fees), and a new size is worked out for each new trade.
// The same stop distance is also handed to the protection layer, so the stop sits where the sizing assumed it (and a take profit can be set as a
// multiple of the risk). A tighter stop than your riskPct implies is used when the leverage was capped: the loss is then LESS than riskPct.
//
// This does not create profit. It keeps each loss about the same size whatever the volatility, which protects the account and lets a real edge compound.
// ============================================================================================

public interface IProvidesStops
{
    /// <summary>Stop distance of the open trade as a fraction of price (0 when flat).</summary>
    double StopDistance { get; }
    /// <summary>Take-profit distance of the open trade as a fraction of price (0 = none).</summary>
    double TakeDistance { get; }
}

public sealed record AutoSizeSpec(double RiskPct, double AtrMult, double MaxLeverage, double MaxNotional, double RewardRisk, bool RaiseToMin, double Capital, double MinQty)
{
    public const int AtrLen = 14;
    public static readonly string[] Keys = { "autoRisk", "autoAtr", "autoMaxNotional", "autoRR", "autoMin" };
    public bool On => RiskPct > 0;

    public static AutoSizeSpec FromParams(Dictionary<string, JsonElement>? p, double maxLeverage, double capital = 0, double minQty = 0) =>
        new(StrategyRegistry.Num(p, "autoRisk", 0), StrategyRegistry.Num(p, "autoAtr", 2), maxLeverage, StrategyRegistry.Num(p, "autoMaxNotional", 0),
            StrategyRegistry.Num(p, "autoRR", 0), StrategyRegistry.Num(p, "autoMin", 0) > 0, capital, minQty);

    public void Validate()
    {
        if (double.IsNaN(RiskPct) || RiskPct < 0 || RiskPct > 50) throw new ArgumentException("Risk per trade must be between 0 and 50% of capital (0 = automatic sizing off).");
        if (!On) return;
        if (double.IsNaN(AtrMult) || AtrMult < 0.5 || AtrMult > 10) throw new ArgumentException("Stop distance must be between 0.5 and 10 times the ATR.");
        if (double.IsNaN(MaxNotional) || MaxNotional < 0) throw new ArgumentException("Maximum position size cannot be negative (0 = no limit).");
        if (double.IsNaN(RewardRisk) || RewardRisk < 0 || RewardRisk > 20) throw new ArgumentException("Reward-to-risk must be between 0 and 20 (0 = no take profit).");
        if (!(MaxLeverage >= 1)) throw new ArgumentException("Maximum leverage must be at least 1.");
    }
}

public static class AutoSize
{
    /// <summary>Wraps a factory so every strategy it builds sizes itself by risk. Automatic sizing off = the factory is returned untouched.</summary>
    public static Func<IStrategy> Apply(Func<IStrategy> factory, AutoSizeSpec spec)
    {
        spec.Validate();
        return spec.On ? () => new AutoSizeStrategy(factory(), spec) : factory;
    }
}

public sealed class AutoSizeStrategy : IStrategy, IProvidesStops
{
    private readonly IStrategy _s;
    private readonly AutoSizeSpec _a;
    private double _atr, _prevClose, _lev, _stopDist, _takeDist;
    private int _n, _dir;

    public AutoSizeStrategy(IStrategy inner, AutoSizeSpec spec) { _s = inner; _a = spec; }
    public string Name => _s.Name;
    public int WarmupBars => Math.Max(_s.WarmupBars, AutoSizeSpec.AtrLen + 1);
    public double StopDistance => _dir != 0 ? _stopDist : 0;
    public double TakeDistance => _dir != 0 ? _takeDist : 0;
    /// <summary>Leverage of the open trade (0 when flat), for logs and tests.</summary>
    public double CurrentLeverage => _dir != 0 ? _lev : 0;

    public Decision OnCandle(Candle c)
    {
        double tr = _n == 0 ? c.High - c.Low : Math.Max(c.High - c.Low, Math.Max(Math.Abs(c.High - _prevClose), Math.Abs(c.Low - _prevClose)));
        _n++;
        _atr = _n <= AutoSizeSpec.AtrLen ? _atr + (tr - _atr) / _n : (_atr * (AutoSizeSpec.AtrLen - 1) + tr) / AutoSizeSpec.AtrLen;   // running mean first, then Wilder smoothing
        _prevClose = c.Close;

        var d = _s.OnCandle(c);
        double w = double.IsFinite(d.TargetWeight) ? d.TargetWeight : 0;
        int dir = Math.Abs(w) < 1e-9 ? 0 : Math.Sign(w);
        if (dir == 0) { _dir = 0; return new Decision(0, d.ExitPrice); }
        if (dir != _dir)                                                                // a new trade (or a flip): decide its size now
        {
            if (!TrySize(Math.Min(Math.Abs(w), 1), c.Close)) { _dir = 0; return new Decision(0, d.ExitPrice); }   // cannot size it safely: stay out, and look again next candle
            _dir = dir;
        }
        return new Decision(dir * _lev, d.ExitPrice);                                   // size stays fixed for the life of the trade
    }

    private bool TrySize(double conviction, double price)
    {
        if (_n < AutoSizeSpec.AtrLen || _atr <= 0 || price <= 0) return false;
        double stopDist = _a.AtrMult * _atr / price, risk = _a.RiskPct / 100;
        double lev = risk / stopDist * conviction;
        lev = Math.Min(lev, _a.MaxLeverage);
        if (_a.MaxNotional > 0 && _a.Capital > 0) lev = Math.Min(lev, _a.MaxNotional / _a.Capital);
        if (_a.MinQty > 0 && _a.Capital > 0)
        {
            double minLev = _a.MinQty * price / _a.Capital;                             // the smallest position the exchange will take
            if (lev < minLev)
            {
                bool fitsCaps = minLev <= _a.MaxLeverage + 1e-9 && (_a.MaxNotional <= 0 || minLev * _a.Capital <= _a.MaxNotional + 1e-9);
                if (_a.RaiseToMin && fitsCaps && minLev * stopDist <= risk * 1.5) lev = minLev;   // only if the loss at the minimum size stays within 1.5x what you chose
                else return false;
            }
        }
        if (lev <= 1e-6) return false;
        _lev = lev; _stopDist = stopDist; _takeDist = _a.RewardRisk > 0 ? _a.RewardRisk * stopDist : 0;
        return true;
    }
}