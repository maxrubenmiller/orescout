namespace OreScout.Api.Configuration;

/// <summary>
/// Settings that must be right before the API serves a single request. Each one is resolved once at
/// startup and, outside Development, a missing or shipped-default value stops the process with a
/// clear error instead of letting it run misconfigured (the same fail-loud pattern as the
/// ConnectionStrings:Postgres guard in Program.cs).
/// </summary>
public static class StartupSettings
{
    /// <summary>The key committed in appsettings.json for local development. Never valid elsewhere.</summary>
    public const string DefaultDevApiKey = "dev-local-key-change-me";

    /// <summary>The geocoder contact committed in appsettings.json. Never valid outside Development.</summary>
    public const string PlaceholderGeocoderContact = "dev-placeholder@example.invalid";

    public const string ApiKeyEnvVar = "ORESCOUT_API_KEY";
    public const string GeocoderContactEnvVar = "ORESCOUT_GEOCODER_CONTACT";
    public const string GeoapifyKeyEnvVar = "ORESCOUT_GEOAPIFY_API_KEY";

    public const string ProviderGeoapify = "geoapify";
    public const string ProviderNominatim = "nominatim";

    /// <summary>
    /// Which place-search provider to run, with the one secret it needs. Geocoder:Provider picks
    /// it (default geoapify).
    /// <list type="bullet">
    /// <item>geoapify: needs a key. ORESCOUT_GEOAPIFY_API_KEY wins over Geoapify:ApiKey when
    /// non-blank. Outside Development a missing key or a set-but-blank variable refuses to start;
    /// in Development a missing key falls back to Nominatim so a fresh clone still runs.</item>
    /// <item>nominatim: needs a contact address, with the same rules as before
    /// (<see cref="ResolveGeocoderContact"/>).</item>
    /// </list>
    /// </summary>
    public static GeocoderChoice ResolveGeocoder(IConfiguration cfg, IHostEnvironment env)
    {
        var provider = (cfg["Geocoder:Provider"] ?? ProviderGeoapify).Trim().ToLowerInvariant();
        var dev = env.IsDevelopment();

        if (provider == ProviderGeoapify)
        {
            var fromEnv = cfg[GeoapifyKeyEnvVar];
            if (fromEnv is not null && string.IsNullOrWhiteSpace(fromEnv) && !dev)
                throw new InvalidOperationException(
                    $"{GeoapifyKeyEnvVar} is set but empty. Set it to the real Geoapify key or unset it.");
            var key = !string.IsNullOrWhiteSpace(fromEnv) ? fromEnv.Trim() : cfg["Geoapify:ApiKey"]?.Trim();
            if (!string.IsNullOrWhiteSpace(key))
                return new GeocoderChoice(ProviderGeoapify, key, null, FellBack: false);
            if (!dev)
                throw new InvalidOperationException(
                    $"No Geoapify key is configured. Set {GeoapifyKeyEnvVar} (or Geoapify:ApiKey), " +
                    "or set Geocoder:Provider to nominatim.");
            return new GeocoderChoice(ProviderNominatim, null, ResolveGeocoderContact(cfg, env), FellBack: true);
        }

        if (provider == ProviderNominatim)
            return new GeocoderChoice(ProviderNominatim, null, ResolveGeocoderContact(cfg, env), FellBack: false);

        throw new InvalidOperationException(
            $"Unknown Geocoder:Provider '{provider}'. Use {ProviderGeoapify} or {ProviderNominatim}.");
    }

    /// <summary>
    /// The effective X-Api-Key value. ORESCOUT_API_KEY wins over ApiKey, but only when it holds
    /// something: a set-but-blank variable must not wipe out the configured key. Outside
    /// Development a blank variable, a missing key, or the committed default all refuse to start.
    /// </summary>
    public static string ResolveApiKey(IConfiguration cfg, IHostEnvironment env) =>
        Resolve(cfg, env, ApiKeyEnvVar, "ApiKey", DefaultDevApiKey, "API key");

    /// <summary>
    /// Contact address sent to Nominatim in the User-Agent (OSM usage policy). Same rules as the
    /// API key: ORESCOUT_GEOCODER_CONTACT wins over Nominatim:ContactEmail when non-blank, and
    /// outside Development an unset value or the committed placeholder refuses to start.
    /// </summary>
    public static string ResolveGeocoderContact(IConfiguration cfg, IHostEnvironment env) =>
        Resolve(cfg, env, GeocoderContactEnvVar, "Nominatim:ContactEmail",
            PlaceholderGeocoderContact, "geocoder contact");

    /// <summary>
    /// "OreScout/0.1 (contact)", the same shape the app has always sent. With the Development
    /// placeholder the contact is left out: Nominatim answers 403 to example-domain addresses, and a
    /// placeholder is not a contact anyway. Outside Development the placeholder never gets this far.
    /// </summary>
    public static string BuildNominatimUserAgent(string contact) =>
        contact == PlaceholderGeocoderContact
            ? "OreScout/0.1 (development build; no contact configured)"
            : $"OreScout/0.1 ({contact})";

    /// <summary>Passwords committed for local development (docker-compose.yml, db/01_init.sql,
    /// appsettings.json). Never valid outside Development.</summary>
    private static readonly string[] DevDefaultDbPasswords = ["postgres", "orescout_app", "tileserv"];

    /// <summary>
    /// Outside Development the API must connect as its least-privilege role with a real password:
    /// refuse a missing connection string, the <c>postgres</c> owner/superuser, a blank password, or
    /// any of the committed development passwords. (Development keeps the appsettings.json default.)
    /// </summary>
    public static string ResolveConnectionString(IConfiguration cfg, IHostEnvironment env)
    {
        var cs = cfg.GetConnectionString("Postgres");
        if (string.IsNullOrWhiteSpace(cs))
            throw new InvalidOperationException("ConnectionStrings:Postgres is not configured.");
        if (env.IsDevelopment())
            return cs;

        Npgsql.NpgsqlConnectionStringBuilder b;
        try { b = new Npgsql.NpgsqlConnectionStringBuilder(cs); }
        catch (ArgumentException ex)
        {
            throw new InvalidOperationException("ConnectionStrings:Postgres is not a valid connection string.", ex);
        }

        if (string.Equals(b.Username, "postgres", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                "ConnectionStrings:Postgres uses the postgres owner account. Outside Development the API " +
                "must connect as the least-privilege orescout_app role.");
        if (string.IsNullOrWhiteSpace(b.Password))
            throw new InvalidOperationException(
                "ConnectionStrings:Postgres has no password. Set the orescout_app password from the environment.");
        if (DevDefaultDbPasswords.Contains(b.Password, StringComparer.Ordinal))
            throw new InvalidOperationException(
                "ConnectionStrings:Postgres uses a committed development password. Set a real " +
                $"database password before running outside Development (environment: {env.EnvironmentName}).");
        return cs;
    }

    /// <summary>
    /// Whether the pin endpoints are served. Features:Pins wins when set; otherwise pins are ON
    /// everywhere except Production, which fails closed (the public demo has no per-user ownership).
    /// </summary>
    public static bool ResolvePinsEnabled(IConfiguration cfg, IHostEnvironment env)
    {
        var raw = cfg["Features:Pins"];
        if (string.IsNullOrWhiteSpace(raw))
            return !env.IsProduction();
        if (bool.TryParse(raw.Trim(), out var v))
            return v;
        throw new InvalidOperationException($"Features:Pins must be true or false (got '{raw}').");
    }

    private static string Resolve(IConfiguration cfg, IHostEnvironment env,
        string envVar, string configKey, string devDefault, string label)
    {
        // Env vars reach IConfiguration through the default provider, so tests can set them too.
        var fromEnv = cfg[envVar];
        var fromConfig = cfg[configKey]?.Trim();
        var dev = env.IsDevelopment();

        if (fromEnv is not null && string.IsNullOrWhiteSpace(fromEnv) && !dev)
            throw new InvalidOperationException(
                $"{envVar} is set but empty. Set it to the real {label} or unset it.");

        var value = !string.IsNullOrWhiteSpace(fromEnv) ? fromEnv.Trim() : fromConfig;

        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException(
                $"No {label} is configured. Set {envVar} (or {configKey}).");

        if (!dev && string.Equals(value, devDefault, StringComparison.Ordinal))
            throw new InvalidOperationException(
                $"The {label} is still the committed development default. Set {envVar} to a real " +
                $"value before running outside Development (environment: {env.EnvironmentName}).");

        return value;
    }
}

/// <summary>The place-search provider chosen at startup. <c>FellBack</c> is true when Development
/// had no Geoapify key and dropped to Nominatim.</summary>
public sealed record GeocoderChoice(string Provider, string? GeoapifyKey, string? Contact, bool FellBack);

/// <summary>The resolved API key, registered as a singleton for <see cref="Middleware.ApiKeyMiddleware"/>.</summary>
public sealed record ApiKeySetting(string Value);
