namespace OreScout.Api.Services;

/// <summary>
/// A global daily cap on UPSTREAM place searches (cache hits never count), kept under the geocoding
/// provider's plan allowance so a busy day or a scripted client cannot exhaust the credits. The day
/// is UTC. In-memory and per-process: correct for the single-instance deployment (deploy/vm). With
/// more than one API instance each would get its own budget (same caveat as the caches, PR-1).
/// When it is spent, /geocode answers 503 geocode_budget_exhausted; the map and assessments are
/// unaffected.
/// </summary>
public sealed class GeocodeBudget
{
    private readonly int _dailyLimit;
    private readonly TimeProvider _clock;
    private readonly Lock _gate = new();
    private DateOnly _day;
    private int _used;

    public GeocodeBudget(int dailyLimit, TimeProvider clock)
    {
        if (dailyLimit < 1)
            throw new InvalidOperationException($"Geocoder:DailyUpstreamBudget must be at least 1 (got {dailyLimit}).");
        _dailyLimit = dailyLimit;
        _clock = clock;
        _day = Today();
    }

    public int DailyLimit => _dailyLimit;

    /// <summary>Takes one upstream call from today's budget; false when it is spent.</summary>
    public bool TryConsume()
    {
        lock (_gate)
        {
            var today = Today();
            if (today != _day)
            {
                _day = today;
                _used = 0;
            }
            if (_used >= _dailyLimit)
                return false;
            _used++;
            return true;
        }
    }

    private DateOnly Today() => DateOnly.FromDateTime(_clock.GetUtcNow().UtcDateTime);
}

/// <summary>Thrown by a geocoder when today's upstream budget is spent.</summary>
public sealed class GeocodeBudgetExhaustedException() : Exception("The daily place-search budget is spent.");
