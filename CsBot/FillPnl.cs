namespace CsBot;

/// <summary>One order of the fill list with what it cost and what it earned. T is unix seconds.</summary>
public sealed record FillRow(long T, string Side, double Price, double Qty, double Fee, double Gross, double Net, double PosAfter, bool Closes);

/// <summary>
/// Profit and fees per order, worked out from the fill list with the same average-entry accounting the simulated account uses.
///   Fee   = the fill's own fee (trading fee + GST). TDS is not part of it (the account card shows TDS separately) and slippage is already inside the fill price.
///   Gross = profit realised by this fill: only a fill that closes or reduces a position has any (closed quantity x (fill price - average entry), sign for shorts).
///   Net   = Gross - Fee. An opening fill therefore shows just its fee as a small loss, and the NET column of all fills adds up to the realised profit after all fees.
/// A fill that flips the position closes the old side and opens the rest as a new position at the fill price.
/// </summary>
public static class FillPnl
{
    private static long Unix(DateTime d) => new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Utc)).ToUnixTimeSeconds();

    public static FillRow[] Compute(IReadOnlyList<Fill> fills)
    {
        var rows = new List<FillRow>(fills.Count);
        double units = 0, avg = 0;
        foreach (var f in fills)
        {
            double dq = f.Side == "buy" ? f.Qty : -f.Qty, gross = 0;
            bool closes = false;
            if (units == 0 || Math.Sign(dq) == Math.Sign(units))
            {
                avg = (avg * Math.Abs(units) + f.Price * f.Qty) / (Math.Abs(units) + f.Qty);        // opening or adding: new average entry
                units += dq;
            }
            else
            {
                double closeQty = Math.Min(f.Qty, Math.Abs(units));
                gross = closeQty * (f.Price - avg) * Math.Sign(units);
                closes = true;
                units += dq;
                if (Math.Abs(units) < 1e-12) { units = 0; avg = 0; }                               // flat again
                else if (Math.Sign(dq) == Math.Sign(units)) avg = f.Price;                          // flipped through zero: the rest is a new position
            }
            rows.Add(new FillRow(Unix(f.Time), f.Side, f.Price, f.Qty, f.Fee, gross, gross - f.Fee, units, closes));
        }
        return rows.ToArray();
    }
}