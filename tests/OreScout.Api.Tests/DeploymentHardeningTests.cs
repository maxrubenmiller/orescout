using System.Net;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using OreScout.Api.Models;
using OreScout.Api.Services;
using OreScout.Api.Tests.Infrastructure;

namespace OreScout.Api.Tests;

/// <summary>
/// The public-demo deployment (deploy/vm): the pins switch, the production database guard,
/// trusted-proxy client addresses for the rate limiter, no-store on API responses, and the
/// geocoding daily budget.
/// </summary>
public class DeploymentHardeningTests
{
    private static Dictionary<string, string?> S(params (string Key, string? Value)[] kv) =>
        kv.ToDictionary(p => p.Key, p => p.Value);

    private static void AssertRefusesToStart(string env, Dictionary<string, string?> settings, string messagePart)
    {
        using var f = new ConfiguredApiFactory(env, settings);
        var ex = Assert.ThrowsAny<Exception>(() => f.CreateClient());
        var messages = new List<string>();
        for (Exception? e = ex; e is not null; e = e.InnerException) messages.Add(e.Message);
        Assert.Contains(messages, m => m.Contains(messagePart, StringComparison.Ordinal));
    }

    // ---- Pins switch ---------------------------------------------------------------------------

    private static async Task AssertEveryPinRouteIs404(HttpClient client)
    {
        var id = Guid.NewGuid();
        var pin = new { lat = 39.5, lng = -117.0, title = "x" };
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/v1/pins")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync($"/api/v1/pins/{id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsJsonAsync("/api/v1/pins", pin)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PutAsJsonAsync($"/api/v1/pins/{id}",
            new { title = "x", status = "visited" })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.DeleteAsync($"/api/v1/pins/{id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await client.GetAsync($"/api/v1/pins/{id}/export?format=gpx")).StatusCode);
    }

    [Fact]
    public async Task Pins_off_makes_every_pin_route_404_even_with_a_valid_key()
    {
        using var f = new ConfiguredApiFactory("Testing", S(("Features:Pins", "false")));
        await AssertEveryPinRouteIs404(f.CreateAuthedClient());
    }

    [Fact]
    public async Task Production_fails_closed_with_pins_off_when_the_switch_is_unset()
    {
        using var f = new ConfiguredApiFactory("Production", S());
        await AssertEveryPinRouteIs404(f.CreateAuthedClient());
    }

    [Fact]
    public async Task Pins_stay_on_outside_Production_when_the_switch_is_unset()
    {
        using var f = new ConfiguredApiFactory("Testing", S());
        // An invalid body reaches validation (400), proving the route is mapped; nothing persists.
        var res = await f.CreateAuthedClient().PostAsJsonAsync("/api/v1/pins", new { lat = 95.0, lng = 0.0, title = "x" });
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
    }

    [Fact]
    public void An_unparseable_pins_switch_refuses_to_start() =>
        AssertRefusesToStart("Production", S(("Features:Pins", "maybe")), "Features:Pins must be true or false");

    [Fact]
    public async Task Pin_routes_still_require_the_key_when_off()
    {
        using var f = new ConfiguredApiFactory("Testing", S(("Features:Pins", "false")));
        Assert.Equal(HttpStatusCode.Unauthorized, (await f.CreateClient().GetAsync("/api/v1/pins")).StatusCode);
    }

    // ---- Production database guard ------------------------------------------------------------

    [Fact]
    public void Production_refuses_the_postgres_owner_account() =>
        AssertRefusesToStart("Production",
            S(("ConnectionStrings:Postgres", "Host=db;Database=miningapp;Username=postgres;Password=Zx81-real-secret")),
            "postgres owner account");

    [Theory]
    [InlineData("orescout_app")]
    [InlineData("postgres")]
    [InlineData("tileserv")]
    public void Production_refuses_committed_development_passwords(string password) =>
        AssertRefusesToStart("Production",
            S(("ConnectionStrings:Postgres", $"Host=db;Database=miningapp;Username=orescout_app;Password={password}")),
            "committed development password");

    [Fact]
    public void Production_refuses_a_connection_string_without_a_password() =>
        AssertRefusesToStart("Production",
            S(("ConnectionStrings:Postgres", "Host=db;Database=miningapp;Username=orescout_app")),
            "has no password");

    [Fact]
    public void Production_refuses_a_blank_connection_string() =>
        AssertRefusesToStart("Production", S(("ConnectionStrings:Postgres", "")), "ConnectionStrings:Postgres is not configured");

    [Fact]
    public async Task Development_keeps_the_committed_local_connection_string()
    {
        using var f = new ConfiguredApiFactory("Development",
            S(("ConnectionStrings:Postgres", "Host=127.0.0.1;Port=1;Database=miningapp;Username=orescout_app;Password=orescout_app;Timeout=2")));
        Assert.Equal(HttpStatusCode.OK, (await f.CreateAuthedClient().GetAsync("/api/v1/entitlements")).StatusCode);
    }

    // ---- Trusted-proxy client addresses -------------------------------------------------------

    private const string TestPeerHeader = "X-Test-Peer";
    private const string CaddyAddress = "10.9.0.2";

    /// <summary>
    /// The in-memory test server has no real socket, so this sets the connection's peer address from
    /// a test-only header before the API's own pipeline runs (startup filters run first).
    /// </summary>
    private sealed class FakePeerStartupFilter : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (ctx, nxt) =>
            {
                var peer = ctx.Request.Headers[TestPeerHeader].ToString();
                ctx.Connection.RemoteIpAddress = IPAddress.Parse(string.IsNullOrEmpty(peer) ? CaddyAddress : peer);
                await nxt();
            });
            next(app);
        };
    }

    private static ConfiguredApiFactory BehindCaddy() => new("Testing",
        S(("ForwardedHeaders:KnownProxies:0", CaddyAddress), ("RateLimiting:DefaultPerMinute", "1")),
        services => services.AddSingleton<IStartupFilter, FakePeerStartupFilter>());

    private static HttpRequestMessage Req(string? peer, string? xff, string? cfConnectingIp = null)
    {
        var m = new HttpRequestMessage(HttpMethod.Get, "/api/v1/entitlements");
        m.Headers.Add("X-Api-Key", ApiFactory.ApiKey);
        if (peer is not null) m.Headers.Add(TestPeerHeader, peer);
        if (xff is not null) m.Headers.Add("X-Forwarded-For", xff);
        if (cfConnectingIp is not null) m.Headers.Add("CF-Connecting-IP", cfConnectingIp);
        return m;
    }

    [Fact]
    public async Task Two_clients_behind_the_trusted_proxy_get_separate_buckets()
    {
        using var f = BehindCaddy();
        var c = f.CreateClient();

        Assert.Equal(HttpStatusCode.OK, (await c.SendAsync(Req(null, "203.0.113.1"))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.SendAsync(Req(null, "203.0.113.1"))).StatusCode);
        // A different client through the same proxy has its own bucket.
        Assert.Equal(HttpStatusCode.OK, (await c.SendAsync(Req(null, "203.0.113.2"))).StatusCode);
    }

    [Fact]
    public async Task Forwarded_headers_from_an_untrusted_peer_are_ignored()
    {
        using var f = BehindCaddy();
        var c = f.CreateClient();
        const string attacker = "198.51.100.7";

        Assert.Equal(HttpStatusCode.OK, (await c.SendAsync(Req(attacker, "203.0.113.10"))).StatusCode);
        // Changing X-Forwarded-For (or adding CF-Connecting-IP) does not buy a fresh bucket.
        Assert.Equal(HttpStatusCode.TooManyRequests,
            (await c.SendAsync(Req(attacker, "203.0.113.11", cfConnectingIp: "203.0.113.12"))).StatusCode);
    }

    [Fact]
    public async Task CF_Connecting_IP_alone_does_not_pick_the_bucket_even_via_the_proxy()
    {
        using var f = BehindCaddy();
        var c = f.CreateClient();

        Assert.Equal(HttpStatusCode.OK, (await c.SendAsync(Req(null, "203.0.113.20", "203.0.113.30"))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests,
            (await c.SendAsync(Req(null, "203.0.113.20", "203.0.113.31"))).StatusCode);
    }

    [Fact]
    public void An_invalid_trusted_proxy_refuses_to_start() =>
        AssertRefusesToStart("Testing", S(("ForwardedHeaders:KnownProxies:0", "not-an-ip")), "invalid IP");

    // ---- no-store ------------------------------------------------------------------------------

    [Fact]
    public async Task Api_responses_and_errors_are_no_store()
    {
        using var f = new ApiFactory();
        var ok = await f.CreateAuthedClient().GetAsync("/api/v1/entitlements");
        Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        Assert.Contains("no-store", ok.Headers.CacheControl!.ToString());

        var unauthorized = await f.CreateClient().GetAsync("/api/v1/meta");
        Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);
        Assert.Contains("no-store", unauthorized.Headers.CacheControl!.ToString());
    }

    // ---- Geocoding daily budget ---------------------------------------------------------------

    private sealed class ManualClock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Fact]
    public void Budget_stops_at_the_daily_limit_and_resets_the_next_UTC_day()
    {
        var clock = new ManualClock(new DateTimeOffset(2027, 1, 5, 23, 59, 0, TimeSpan.Zero));
        var budget = new GeocodeBudget(2, clock);

        Assert.True(budget.TryConsume());
        Assert.True(budget.TryConsume());
        Assert.False(budget.TryConsume());

        clock.Now = clock.Now.AddMinutes(2);   // 00:01 UTC next day
        Assert.True(budget.TryConsume());
    }

    [Fact]
    public void Budget_below_one_refuses() =>
        Assert.Throws<InvalidOperationException>(() => new GeocodeBudget(0, TimeProvider.System));

    [Fact]
    public void Budget_IsSpent_reports_without_consuming()
    {
        var clock = new ManualClock(new DateTimeOffset(2027, 1, 5, 12, 0, 0, TimeSpan.Zero));
        var budget = new GeocodeBudget(1, clock);
        Assert.False(budget.IsSpent);
        Assert.False(budget.IsSpent);           // asking twice takes nothing
        Assert.True(budget.TryConsume());
        Assert.True(budget.IsSpent);
        clock.Now = clock.Now.AddDays(1);
        Assert.False(budget.IsSpent);           // a new UTC day is not spent
    }

    private sealed class CountingHandler : HttpMessageHandler
    {
        public int Calls;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            { Content = new StringContent("{\"results\":[]}") });
        }
    }

    private static GeoapifyGeocoder Geoapify(CountingHandler handler, GeocodeBudget budget) => new(
        new HttpClient(handler) { BaseAddress = new Uri("https://geoapify.invalid") },
        new GeocodeCache(1000),
        new Microsoft.Extensions.Configuration.ConfigurationBuilder().Build(),
        new GeoapifyKey("test-key"), budget,
        Microsoft.Extensions.Logging.Abstractions.NullLogger<GeoapifyGeocoder>.Instance);

    [Fact]
    public async Task A_cancelled_search_does_not_use_the_budget()
    {
        var budget = new GeocodeBudget(1, TimeProvider.System);
        var handler = new CountingHandler();
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Geoapify(handler, budget).SearchAsync("budget-cancel-test", cts.Token));
        Assert.Equal(0, handler.Calls);
        Assert.False(budget.IsSpent);           // still available for a real search
    }

    [Fact]
    public async Task A_spent_budget_never_reaches_the_provider()
    {
        var budget = new GeocodeBudget(1, TimeProvider.System);
        var handler = new CountingHandler();
        var geocoder = Geoapify(handler, budget);
        await geocoder.SearchAsync("budget-spend-test-one", CancellationToken.None);
        Assert.Equal(1, handler.Calls);
        await Assert.ThrowsAsync<GeocodeBudgetExhaustedException>(() => geocoder.SearchAsync("budget-spend-test-two", CancellationToken.None));
        Assert.Equal(1, handler.Calls);
    }

    private sealed class SpentGeocoder : IGeocoder
    {
        public Task<GeocodeResponse> SearchAsync(string query, CancellationToken ct) =>
            throw new GeocodeBudgetExhaustedException();
    }

    [Fact]
    public async Task Spent_budget_gives_a_clear_503_and_assessments_keep_working()
    {
        using var f = new ConfiguredApiFactory("Testing", S(), services =>
        {
            services.RemoveAll<IGeocoder>();
            services.AddSingleton<IGeocoder, SpentGeocoder>();
        });
        var client = f.CreateAuthedClient();

        var res = await client.GetAsync("/api/v1/geocode?q=Moab");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        var body = await res.Content.ReadFromJsonAsync<ApiError>();
        Assert.Equal("geocode_budget_exhausted", body!.Error.Code);

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/v1/assessment?lat=39.5&lng=-117")).StatusCode);
    }
}
