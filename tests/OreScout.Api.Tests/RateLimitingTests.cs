using System.Net;
using System.Net.Http.Json;
using OreScout.Api.Models;
using OreScout.Api.Tests.Infrastructure;

namespace OreScout.Api.Tests;

/// <summary>Per-client limits (SR-003): over the configured limit → 429 in the standard error shape.</summary>
public class RateLimitingTests
{
    [Fact]
    public async Task Assessment_over_the_limit_gets_429_with_the_error_shape()
    {
        using var f = new ConfiguredApiFactory("Testing", new Dictionary<string, string?>
        {
            ["RateLimiting:AssessmentPerMinute"] = "3",
        });
        var client = f.CreateAuthedClient();

        for (var i = 0; i < 3; i++)
            Assert.Equal(HttpStatusCode.OK,
                (await client.GetAsync("/api/v1/assessment?lat=39.5&lng=-117")).StatusCode);

        var res = await client.GetAsync("/api/v1/assessment?lat=39.5&lng=-117");
        Assert.Equal(HttpStatusCode.TooManyRequests, res.StatusCode);
        Assert.True(res.Headers.Contains("Retry-After"));
        var body = await res.Content.ReadFromJsonAsync<ApiError>();
        Assert.Equal("rate_limited", body!.Error.Code);

        // Other buckets are independent.
        Assert.NotEqual(HttpStatusCode.TooManyRequests,
            (await client.GetAsync("/api/v1/entitlements")).StatusCode);
    }

    [Fact]
    public async Task Pin_writes_have_their_own_tighter_limit()
    {
        using var f = new ConfiguredApiFactory("Testing", new Dictionary<string, string?>
        {
            ["RateLimiting:PinWritesPerMinute"] = "2",
        });
        var client = f.CreateAuthedClient();

        // Invalid bodies still count: the limiter runs before validation and auth.
        for (var i = 0; i < 2; i++)
            Assert.Equal(HttpStatusCode.BadRequest,
                (await client.PostAsJsonAsync("/api/v1/pins", new { lat = 95.0, lng = 0.0, title = "x" })).StatusCode);

        Assert.Equal(HttpStatusCode.TooManyRequests,
            (await client.PostAsJsonAsync("/api/v1/pins", new { lat = 95.0, lng = 0.0, title = "x" })).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests,
            (await client.DeleteAsync($"/api/v1/pins/{Guid.NewGuid()}")).StatusCode);
    }

    [Fact]
    public async Task Unauthenticated_requests_are_limited_too()
    {
        using var f = new ConfiguredApiFactory("Testing", new Dictionary<string, string?>
        {
            ["RateLimiting:DefaultPerMinute"] = "1",
        });
        var client = f.CreateClient();   // no key

        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/v1/meta")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/api/v1/meta")).StatusCode);
    }
}
