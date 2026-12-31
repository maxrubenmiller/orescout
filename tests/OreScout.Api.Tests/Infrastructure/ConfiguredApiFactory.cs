using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using OreScout.Api.Services;

namespace OreScout.Api.Tests.Infrastructure;

/// <summary>
/// Like <see cref="ApiFactory"/>, but with a chosen environment and arbitrary settings, for tests of
/// startup guards and configurable limits. Settings are applied after the safe defaults, so a test
/// can override any of them (an empty string models a set-but-blank environment variable).
/// </summary>
public sealed class ConfiguredApiFactory(string environment, IReadOnlyDictionary<string, string?> settings,
    Action<IServiceCollection>? configureServices = null)
    : WebApplicationFactory<Program>
{
    public FakeAssessmentService Assessment { get; } = new();

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment(environment);
        builder.UseSetting("ApiKey", ApiFactory.ApiKey);
        builder.UseSetting("Nominatim:ContactEmail", "tests@example.org");
        builder.UseSetting("Geoapify:ApiKey", "test-geoapify-key");
        builder.UseSetting("ConnectionStrings:Postgres",
            "Host=127.0.0.1;Port=1;Database=none;Username=none;Password=none;Timeout=2");
        foreach (var (k, v) in settings)
            builder.UseSetting(k, v);
        builder.ConfigureServices(services =>
        {
            services.RemoveAll<IAssessmentService>();
            services.AddSingleton<IAssessmentService>(Assessment);
            configureServices?.Invoke(services);
        });
    }

    public HttpClient CreateAuthedClient(string key = ApiFactory.ApiKey)
    {
        var client = CreateClient();
        client.DefaultRequestHeaders.Add("X-Api-Key", key);
        return client;
    }
}
