using Microsoft.EntityFrameworkCore;
using Npgsql;
using OreScout.Api.Configuration;
using OreScout.Api.Data;
using OreScout.Api.Endpoints;
using OreScout.Api.Middleware;
using OreScout.Api.Services;

var builder = WebApplication.CreateBuilder(args);

// Outside Development: refuses the postgres owner account, a blank password and the committed
// development passwords (StartupSettings.ResolveConnectionString).
var connString = StartupSettings.ResolveConnectionString(builder.Configuration, builder.Environment);

// Fail-loud guards: outside Development the API refuses to start with the
// committed default key, a set-but-blank ORESCOUT_API_KEY, a missing Geoapify key, or (when the
// Nominatim provider is chosen) the placeholder geocoder contact.
var apiKey = StartupSettings.ResolveApiKey(builder.Configuration, builder.Environment);
var geocoder = StartupSettings.ResolveGeocoder(builder.Configuration, builder.Environment);
builder.Services.AddSingleton(new ApiKeySetting(apiKey));
var pinsEnabled = StartupSettings.ResolvePinsEnabled(builder.Configuration, builder.Environment);
var trustedProxies = builder.AddOreScoutForwardedHeaders();

// Request body cap: the largest legitimate body is a pin (200-char title +
// 4000-char notes), so the 30 MB Kestrel default only helps an attacker.
builder.WebHost.ConfigureKestrel(k =>
    k.Limits.MaxRequestBodySize = builder.Configuration.GetValue<long?>("Limits:MaxRequestBodyBytes") ?? 64 * 1024);

// Per-client-IP rate limits; see Middleware/RateLimiting.cs.
var rateLimited = builder.AddOreScoutRateLimiting();

// ---- Services --------------------------------------------------------------
builder.Services.AddOpenApi();

// EF Core owns public.pins (§6.11).
builder.Services.AddDbContext<OreScoutDbContext>(o => o.UseNpgsql(connString));

// Raw data source for the assessment/health/meta queries (PostGIS functions).
builder.Services.AddSingleton(NpgsqlDataSource.Create(connString));

builder.Services.AddScoped<IAssessmentService, AssessmentService>();

// Paywall seam (§6.14 / decision #45): the single entitlement chokepoint. Stub grants everything
// today — swap this registration for a plan-reading implementation to turn the paywall on.
builder.Services.AddSingleton<OreScout.Api.Entitlements.IEntitlementService,
    OreScout.Api.Entitlements.GrantAllEntitlementService>();

// In-memory caches shielding the external upstreams (§6.10): geocode 24h, MLRS claims 1h. Each is
// size-bounded and separate — see Services/BoundedCaches.cs.
builder.Services.AddSingleton(new GeocodeCache(
    builder.Configuration.GetValue<long?>("Caching:GeocodeMaxEntries") ?? 10_000));
// Global daily cap on upstream place searches (cache hits are free), under the provider's plan.
builder.Services.AddSingleton(new GeocodeBudget(
    builder.Configuration.GetValue<int?>("Geocoder:DailyUpstreamBudget") ?? 2500, TimeProvider.System));
builder.Services.AddSingleton(new ClaimsCache(
    builder.Configuration.GetValue<long?>("Caching:ClaimsMaxEntries") ?? 20_000));

// Central 5xx chokepoint: core-dependency-down → 503, bugs → 500, structured logging (§6.3 #33).
// AddProblemDetails is only the fallback for paths the handler declines (e.g. client cancellation);
// the handler itself writes the canonical { error: { code, message } } shape on real failures.
builder.Services.AddExceptionHandler<GlobalExceptionHandler>();
builder.Services.AddProblemDetails();

// Live BLM MLRS claims check (typed HttpClient; per-request 10s timeout in the service).
builder.Services.AddHttpClient<IClaimsService, MlrsClaimsService>(http =>
    http.DefaultRequestHeaders.UserAgent.ParseAdd("OreScout/0.1"));

// Place search: one typed HttpClient for whichever provider startup chose — single egress point.
if (geocoder.Provider == StartupSettings.ProviderGeoapify)
{
    builder.Services.AddSingleton(new GeoapifyKey(geocoder.GeoapifyKey!));
    builder.Services.AddHttpClient<IGeocoder, GeoapifyGeocoder>((sp, http) =>
    {
        var cfg = sp.GetRequiredService<IConfiguration>();
        http.BaseAddress = new Uri(cfg["Geoapify:BaseUrl"] ?? "https://api.geoapify.com");
        http.DefaultRequestHeaders.UserAgent.ParseAdd("OreScout/0.1");
        http.Timeout = TimeSpan.FromSeconds(10);
    });
}
else
{
    builder.Services.AddHttpClient<IGeocoder, NominatimGeocoder>((sp, http) =>
    {
        var cfg = sp.GetRequiredService<IConfiguration>();
        http.BaseAddress = new Uri(cfg["Nominatim:BaseUrl"] ?? "https://nominatim.openstreetmap.org");
        // OSM usage policy wants a contact in the UA; the address comes from config/env, never source.
        http.DefaultRequestHeaders.UserAgent.ParseAdd(StartupSettings.BuildNominatimUserAgent(geocoder.Contact!));
        http.Timeout = TimeSpan.FromSeconds(10);
    });
}
builder.Services.AddHttpClient(); // default client (tileserv health probe)

// CORS — explicit allow-list, never wildcard (§6.2).
var origins = builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>() ?? [];
builder.Services.AddCors(o => o.AddDefaultPolicy(p =>
    p.WithOrigins(origins).AllowAnyHeader().AllowAnyMethod()));

var app = builder.Build();

if (geocoder.FellBack)
    app.Logger.LogWarning("No Geoapify key configured; place search is using Nominatim (Development only). " +
        "Set {EnvVar} to use Geoapify.", StartupSettings.GeoapifyKeyEnvVar);
else
    app.Logger.LogInformation("Place search provider: {Provider}", geocoder.Provider);
if (!pinsEnabled)
    app.Logger.LogInformation("Pins are disabled (Features:Pins); every /api/v1/pins route returns 404.");

// ---- Pipeline --------------------------------------------------------------
if (app.Environment.IsDevelopment())
    app.MapOpenApi();

// Order: CORS outermost so its headers are applied even on the error response the handler writes
// (the frontend is cross-origin and must be able to read the 503 body). The exception handler then
// wraps the API-key middleware + all endpoints.
// Behind the gateway the real client address arrives in X-Forwarded-For. Applied first so the rate
// limiter partitions by client, and only when the request comes from a configured trusted proxy.
if (trustedProxies)
    app.UseForwardedHeaders();
app.UseCors();
// API responses are per-request and never shared-cacheable (errors included).
app.Use(async (ctx, next) =>
{
    ctx.Response.OnStarting(() =>
    {
        if (ctx.Request.Path.StartsWithSegments("/api"))
            ctx.Response.Headers.CacheControl = "no-store";
        return Task.CompletedTask;
    });
    await next();
});
app.UseExceptionHandler();
// Rate limiting runs before the key check so unauthenticated floods are limited too.
if (rateLimited)
    app.UseRateLimiter();
app.UseMiddleware<ApiKeyMiddleware>();

app.MapApiV1(pinsEnabled);

app.Run();
