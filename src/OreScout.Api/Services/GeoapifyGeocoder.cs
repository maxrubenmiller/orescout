using System.Text.Json;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using OreScout.Api.Models;

namespace OreScout.Api.Services;

/// <summary>
/// Place search through the Geoapify autocomplete API (OpenStreetMap data). The browser never sees
/// the provider or its key: /geocode relays the query from the server, so the key stays secret
/// and the per-IP rate limit protects the daily credit quota.
///
/// Like the Nominatim relay it keeps a 24h in-memory cache keyed on the normalized query (empty
/// results are cached too), and spaces upstream calls a little apart so a burst of distinct
/// queries stays inside the plan's requests-per-second limit (free plan: 5/s).
///
/// Results are restricted to the western box (filter=rect) and then trimmed to the supported
/// states. Restricting, rather than only biasing, matters: with a bias alone, names that are
/// common elsewhere ("Rhyolite", "Clear Creek") return only out-of-region places and nothing
/// survives the state trim.
///
/// The key travels in the query string, as Geoapify requires. Never log the request URL; .NET's
/// HttpClient logging redacts query strings by default, and that default must stay on.
/// </summary>
public class GeoapifyGeocoder(HttpClient http, GeocodeCache cache, IConfiguration cfg,
    GeoapifyKey key, GeocodeBudget budget, ILogger<GeoapifyGeocoder> log) : IGeocoder
{
    /// <summary>Shown under place results. Geoapify's free plan requires "Powered by Geoapify";
    /// the data is OpenStreetMap's (ODbL), which always requires its own credit.</summary>
    public const string Attribution = "Search by Geoapify · © OpenStreetMap contributors";

    private static readonly TimeSpan CacheTtl = TimeSpan.FromHours(24);
    private static readonly TimeSpan MinUpstreamInterval = TimeSpan.FromMilliseconds(250);

    // Same box as the Nominatim relay, as lon1,lat1,lon2,lat2 for Geoapify's rect filter.
    private const string WesternRect = "-124.85,31.30,-102.00,49.05";

    private readonly HashSet<string> _supported = new(
        cfg.GetSection("SupportedStates").Get<string[]>() ?? [], StringComparer.OrdinalIgnoreCase);

    private static readonly SemaphoreSlim UpstreamGate = new(1, 1);
    private static DateTimeOffset _nextUpstreamAllowedUtc = DateTimeOffset.MinValue;

    public async Task<GeocodeResponse> SearchAsync(string query, CancellationToken ct)
    {
        var cacheKey = $"geocode:geoapify:{NominatimGeocoder.Normalize(query)}";
        if (cache.TryGetValue(cacheKey, out GeocodeResponse? cached) && cached is not null)
            return cached;

        var response = await SearchUpstreamAsync(query, ct);
        cache.Set(cacheKey, response, new MemoryCacheEntryOptions
        {
            AbsoluteExpirationRelativeToNow = CacheTtl,
            Size = 1,
        });
        return response;
    }

    private async Task<GeocodeResponse> SearchUpstreamAsync(string query, CancellationToken ct)
    {
        // Global daily cap (GeocodeBudget). Fail fast when it is already spent (no queueing); the
        // budget is only charged right before the upstream request, so a request cancelled while
        // waiting for the spacing gate costs nothing.
        if (budget.IsSpent)
            throw new GeocodeBudgetExhaustedException();
        await UpstreamGate.WaitAsync(ct);
        try
        {
            var wait = _nextUpstreamAllowedUtc - DateTimeOffset.UtcNow;
            if (wait > TimeSpan.Zero)
                await Task.Delay(wait, ct);
        }
        finally
        {
            _nextUpstreamAllowedUtc = DateTimeOffset.UtcNow + MinUpstreamInterval;
            UpstreamGate.Release();
        }

        ct.ThrowIfCancellationRequested();
        if (!budget.TryConsume())
            throw new GeocodeBudgetExhaustedException();

        // Never log the free-text query itself: it is often a home address.
        log.LogDebug("Geoapify upstream call (query length {Length})", query.Length);

        var url = "/v1/geocode/autocomplete?format=json&lang=en&limit=15"
            + $"&filter={Uri.EscapeDataString($"rect:{WesternRect}|countrycode:us")}"
            + $"&text={Uri.EscapeDataString(query)}"
            + $"&apiKey={Uri.EscapeDataString(key.Value)}";
        using var resp = await http.GetAsync(url, ct);
        resp.EnsureSuccessStatusCode();

        await using var stream = await resp.Content.ReadAsStreamAsync(ct);
        using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: ct);
        return new GeocodeResponse(Parse(doc.RootElement, _supported), Attribution);
    }

    /// <summary>Maps Geoapify's <c>results</c> array to our results, keeping supported states only.</summary>
    public static List<GeocodeResult> Parse(JsonElement root, IReadOnlySet<string> supported)
    {
        var results = new List<GeocodeResult>();
        if (!root.TryGetProperty("results", out var arr) || arr.ValueKind != JsonValueKind.Array)
            return results;

        foreach (var el in arr.EnumerateArray())
        {
            if (!TryNumber(el, "lat", out var lat) || !TryNumber(el, "lon", out var lng))
                continue;
            var state = Str(el, "state_code")?.ToUpperInvariant();
            if (state is null || !supported.Contains(state))
                continue;
            var label = Str(el, "formatted");
            if (string.IsNullOrWhiteSpace(label))
                continue;
            label = TrimCountry(label);
            // Geoapify sometimes returns a bare-state row ("CO") for a town it half-matched:
            // it carries the state's centroid, not a place, so it is noise in a place search.
            if (string.Equals(label, state, StringComparison.OrdinalIgnoreCase))
                continue;
            results.Add(new GeocodeResult(label, lat, lng, Str(el, "result_type")));
        }
        return results;
    }

    private static string TrimCountry(string label)
    {
        foreach (var suffix in new[] { ", United States of America", ", United States" })
            if (label.EndsWith(suffix, StringComparison.Ordinal))
                return label[..^suffix.Length];
        return label;
    }

    private static string? Str(JsonElement el, string prop) =>
        el.TryGetProperty(prop, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;

    private static bool TryNumber(JsonElement el, string prop, out double value)
    {
        value = 0;
        return el.TryGetProperty(prop, out var p) && p.ValueKind == JsonValueKind.Number
            && p.TryGetDouble(out value);
    }
}

/// <summary>The resolved Geoapify API key, registered as a singleton.</summary>
public sealed record GeoapifyKey(string Value);
