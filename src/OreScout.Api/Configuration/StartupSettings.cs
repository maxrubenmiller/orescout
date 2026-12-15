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

/// <summary>The resolved API key, registered as a singleton for <see cref="Middleware.ApiKeyMiddleware"/>.</summary>
public sealed record ApiKeySetting(string Value);
