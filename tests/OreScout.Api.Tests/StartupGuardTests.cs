using System.Net;
using OreScout.Api.Configuration;
using OreScout.Api.Tests.Infrastructure;

namespace OreScout.Api.Tests;

/// <summary>
/// Outside Development the API must refuse to start with the committed default key, a set-but-blank
/// ORESCOUT_API_KEY, the placeholder geocoder contact, or rate limiting switched off (SR-001/SR-010).
/// Development keeps working with the committed defaults.
/// </summary>
public class StartupGuardTests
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

    [Fact]
    public void Production_refuses_the_committed_default_key() =>
        AssertRefusesToStart("Production", S(("ApiKey", StartupSettings.DefaultDevApiKey)),
            "committed development default");

    [Fact]
    public void Production_refuses_the_default_key_supplied_through_the_env_var() =>
        AssertRefusesToStart("Production", S((StartupSettings.ApiKeyEnvVar, StartupSettings.DefaultDevApiKey)),
            "committed development default");

    [Fact]
    public void Production_refuses_a_set_but_blank_env_var_key() =>
        AssertRefusesToStart("Production", S((StartupSettings.ApiKeyEnvVar, "   ")), "set but empty");

    [Fact]
    public void Any_environment_refuses_when_no_key_is_configured() =>
        AssertRefusesToStart("Development", S(("ApiKey", "")), "No API key is configured");

    [Fact]
    public void Production_refuses_the_placeholder_geocoder_contact() =>
        AssertRefusesToStart("Production",
            S(("Nominatim:ContactEmail", StartupSettings.PlaceholderGeocoderContact)), "geocoder contact");

    [Fact]
    public void Production_refuses_a_missing_geocoder_contact() =>
        AssertRefusesToStart("Production", S(("Nominatim:ContactEmail", "")), "geocoder contact");

    [Fact]
    public void Production_refuses_disabled_rate_limiting() =>
        AssertRefusesToStart("Production", S(("RateLimiting:Enabled", "false")), "only allowed in Development");

    [Fact]
    public async Task Production_starts_with_a_real_key()
    {
        using var f = new ConfiguredApiFactory("Production", S(("ApiKey", "a-real-production-key")));
        var res = await f.CreateAuthedClient("a-real-production-key")
            .GetAsync("/api/v1/assessment?lat=39.5&lng=-117");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
    }

    [Fact]
    public async Task Development_accepts_the_default_key_and_ignores_a_blank_env_var()
    {
        using var f = new ConfiguredApiFactory("Development", S(
            ("ApiKey", StartupSettings.DefaultDevApiKey),
            (StartupSettings.ApiKeyEnvVar, ""),
            ("Nominatim:ContactEmail", StartupSettings.PlaceholderGeocoderContact)));

        // The blank env var must not wipe out the configured key.
        var res = await f.CreateAuthedClient(StartupSettings.DefaultDevApiKey)
            .GetAsync("/api/v1/assessment?lat=39.5&lng=-117");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
    }

    [Fact]
    public async Task A_non_blank_env_var_key_wins_over_config()
    {
        using var f = new ConfiguredApiFactory("Production", S(
            ("ApiKey", "config-key"), (StartupSettings.ApiKeyEnvVar, "env-key")));
        Assert.Equal(HttpStatusCode.OK,
            (await f.CreateAuthedClient("env-key").GetAsync("/api/v1/assessment?lat=39.5&lng=-117")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await f.CreateAuthedClient("config-key").GetAsync("/api/v1/assessment?lat=39.5&lng=-117")).StatusCode);
    }
}
