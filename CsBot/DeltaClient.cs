using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace CsBot;

public sealed class DeltaClient : IDisposable
{
    private readonly HttpClient _http;
    private readonly string _key; private readonly byte[] _secret;

    public DeltaClient(string apiKey, string secret, bool india = true)
    {
        _key = apiKey.Trim(); _secret = Encoding.UTF8.GetBytes(secret.Trim());
        _http = new HttpClient { BaseAddress = new Uri(india ? "https://api.india.delta.exchange" : "https://api.delta.exchange"), Timeout = TimeSpan.FromSeconds(30) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("csbot/1.0");   // Delta rejects requests without a User-Agent
    }

    private string Sign(string method, string ts, string path, string query, string body)
    {
        string msg = method + ts + path + query + body;                 // query includes the leading '?'
        return Convert.ToHexString(HMACSHA256.HashData(_secret, Encoding.UTF8.GetBytes(msg))).ToLowerInvariant();
    }

    public async Task<JsonElement> SendAsync(HttpMethod m, string path, IReadOnlyList<KeyValuePair<string, string>>? q = null, object? body = null, CancellationToken ct = default)
    {
        string query = q is { Count: > 0 } ? "?" + string.Join("&", q.Select(k => $"{k.Key}={Uri.EscapeDataString(k.Value)}")) : "";
        string json = body == null ? "" : JsonSerializer.Serialize(body);
        string ts = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture);
        using var req = new HttpRequestMessage(m, path + query);
        req.Headers.Add("api-key", _key); req.Headers.Add("timestamp", ts); req.Headers.Add("signature", Sign(m.Method, ts, path, query, json));
        if (body != null) req.Content = new StringContent(json, Encoding.UTF8, "application/json");
        using var resp = await _http.SendAsync(req, ct);
        string text = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode) throw new HttpRequestException($"HTTP {(int)resp.StatusCode}: {text}");
        using var d = JsonDocument.Parse(text);
        return d.RootElement.TryGetProperty("result", out var r) ? r.Clone() : d.RootElement.Clone();
    }

    /// <summary>Candles (public endpoint). Delta takes seconds and returns at most 2000 per call.</summary>
    public async Task<List<Candle>> GetCandlesAsync(string symbol, int intervalMin, DateTime fromUtc, DateTime toUtc, CancellationToken ct = default)
    {
        var map = new SortedDictionary<long, Candle>();
        long step = intervalMin * 60L, chunk = step * 1500;
        long s0 = new DateTimeOffset(DateTime.SpecifyKind(fromUtc, DateTimeKind.Utc)).ToUnixTimeSeconds();
        long e0 = new DateTimeOffset(DateTime.SpecifyKind(toUtc, DateTimeKind.Utc)).ToUnixTimeSeconds();
        string res = intervalMin switch { 1 => "1m", 5 => "5m", 15 => "15m", 30 => "30m", 60 => "1h", 240 => "4h", 1440 => "1d", _ => throw new ArgumentException("Delta does not support a " + intervalMin + " minute timeframe here.") };
        for (long s = s0; s < e0; s += chunk)
        {
            var r = await SendAsync(HttpMethod.Get, "/v2/history/candles", new[]
            {
                new KeyValuePair<string,string>("resolution", res), new("symbol", symbol),
                new("start", s.ToString()), new("end", Math.Min(s + chunk, e0).ToString())
            }, null, ct);
            if (r.ValueKind == JsonValueKind.Array)
                foreach (var k in r.EnumerateArray())
                {
                    long t = (long)CoinSwitchClient.Num(k, "time");
                    map[t] = new Candle(DateTimeOffset.FromUnixTimeSeconds(t).UtcDateTime, CoinSwitchClient.Num(k, "open"), CoinSwitchClient.Num(k, "high"),
                        CoinSwitchClient.Num(k, "low"), CoinSwitchClient.Num(k, "close"), CoinSwitchClient.Num(k, "volume"));
                }
            await Task.Delay(300, ct);
        }
        return map.Values.ToList();
    }

    public Task<JsonElement> TickerAsync(string symbol, CancellationToken ct = default) => SendAsync(HttpMethod.Get, "/v2/tickers/" + symbol, null, null, ct);
    public Task<JsonElement> ProductAsync(string symbol, CancellationToken ct = default) => SendAsync(HttpMethod.Get, "/v2/products/" + symbol, null, null, ct);   // contract_value, tick_size, settling asset

    /// <summary>size = WHOLE CONTRACTS. side = "buy" or "sell".</summary>
    public Task<JsonElement> PlaceMarketAsync(string symbol, string side, int contracts, bool reduceOnly, string clientId, CancellationToken ct = default) =>
        SendAsync(HttpMethod.Post, "/v2/orders", null, new Dictionary<string, object>
        { ["product_symbol"] = symbol, ["size"] = contracts, ["side"] = side, ["order_type"] = "market_order", ["reduce_only"] = reduceOnly, ["client_order_id"] = clientId }, ct);

    public void Dispose() => _http.Dispose();
}