namespace OreScout.Api.Models;

// ---- Assessment (canonical response — docs/product/02-legality-engine.md, "Rule sets") ------
// Serialized camelCase (ASP.NET web defaults). The response is split in two:
//   * facts about the LAND, which every rule set shares (manager, unit, claims, data gaps); and
//   * Rules — one verdict per collecting rule set ("regime"). The user never says what they are
//     collecting: every click answers for every rule set we model. Today that is one entry,
//     "locatable" (gold and the other Mining Law minerals). Rockhound rule sets (casual collecting,
//     fossils) are added as further entries; see RuleSets below for the rules of adding one.
// All lists are always arrays (never null) except ActiveClaims, where null = NOT checked.
public record AssessmentResponse
{
    public required List<RuleSetAssessment> Rules { get; init; }
    public string? LandManager { get; init; }
    public string? UnitName { get; init; }
    public string? ProtectionStatus { get; init; }
    public List<ActiveClaim>? ActiveClaims { get; init; }   // null = NOT checked (see DataGaps)
    public List<string> DataGaps { get; init; } = [];
    public string? DataVintage { get; init; }
    public DateTimeOffset AssessmentDate { get; init; }
}

/// <summary>
/// The verdict for one collecting rule set at this point.
/// collectingStatus ∈ GREEN|YELLOW|RED|OUT_OF_REGION.
/// ambiguityType ∈ KNOWN|UNKNOWN|null (non-null only when collectingStatus=YELLOW).
/// </summary>
public record RuleSetAssessment
{
    public required string Regime { get; init; }
    public required string Label { get; init; }
    public required string CollectingStatus { get; init; }
    public string? AmbiguityType { get; init; }
    public required string CollectingStatusReason { get; init; }
    public List<string> Warnings { get; init; } = [];
    public List<string> CannotModel { get; init; } = [];
    public required string Disclaimer { get; init; }
}

/// <summary>
/// The collecting rule sets the engine models. Adding one (the rockhound work):
///   * give it a new, permanent id — never rename or reuse an existing one, because saved pins
///     store these ids in their snapshots;
///   * give it its own verdict logic and its own safety gates; adding it must not change the
///     verdict of any existing rule set;
///   * the web app shows one badge segment per rule set (the "split badge").
/// </summary>
public static class RuleSets
{
    public const string Locatable = "locatable";
    public const string LocatableLabel = "Gold & other locatable minerals";
}

public record ActiveClaim(
    string SerialNumber,
    string? ClaimName,
    string? Type,
    string? Status,      // CSE_DISP: Active | Pending | ...
    string MlrsUrl);

// ---- Standard copy (§6.4 / §8.2) -------------------------------------------
public static class AssessmentText
{
    public static readonly string[] CannotModel =
    [
        "BLM Resource Management Plan local rules",
        "Per-proclamation National Monument restrictions",
        "ESA endangered species habitat closures",
        "Riparian and stream setback rules"
    ];

    public const string Disclaimer =
        "This assessment is for casual hobbyist use (hand panning, sluicing, and surface " +
        "collecting) only. It does not account for BLM Resource Management Plan local rules, " +
        "National Monument proclamation-specific restrictions, or state-specific permit " +
        "requirements. Verify with the managing agency before visiting. Data sourced from BLM " +
        "and USGS public datasets.";
}

// ---- Pins (§4.2 / §6.2) ----------------------------------------------------
public record CreatePinRequest(double Lat, double Lng, string Title, string? Notes, string? Status);
public record UpdatePinRequest(string Title, string? Notes, string Status);

public record PinResponse(
    Guid Id, double Lat, double Lng, string Title, string? Notes, string Status,
    string[] Tags, object? AssessmentSnapshot, DateTimeOffset? AssessmentDate,
    DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt);

// ---- Geocode / Meta / Health ----------------------------------------------
public record GeocodeResult(string Label, double Lat, double Lng, string? Type);
/// <summary>Place results plus the credit line the provider requires next to them (shown under
/// the search dropdown). Null when no attribution applies.</summary>
public record GeocodeResponse(List<GeocodeResult> Results, string? Attribution = null);

/// <summary>
/// RegionGateActive (review finding PP-15): false when public.supported_region is empty, which
/// makes orescout_in_region return true for every point on earth — a documented dev convenience
/// (db/02_classifier.sql), but in production a failed load_supported_region.sh run or an
/// accidental TRUNCATE disables the Stage-0 gate with nothing to notice it by. The consequence is
/// bounded (an out-of-region point matches no legality polygon, so it resolves YELLOW/UNKNOWN,
/// never GREEN), which is why this is a signal rather than a hard failure — but it should never
/// again be silent.
/// </summary>
public record MetaResponse(
    string? PadUsVersion, string? PadUsDate, string? SmaDate, string? ClaimsAsOf,
    string[] SupportedStates, List<DataSourceInfo> DataSources, bool RegionGateActive,
    // Data release this database was seeded with (deploy/vm/seed.sh writes public.meta.release_id);
    // the web app compares it with its own build to prompt stale tabs to reload. Null locally.
    string? ReleaseId = null);

/// <summary>
/// One row of the freshness registry (public.data_sources; docs/DATA_REFRESH_PLAN.md). Additive:
/// the legacy top-level meta fields stay for compatibility; new consumers read this list.
/// MaxAgeDays null = static source (never stale). Stale is computed server-side so every client
/// shows the same verdict.
/// </summary>
public record DataSourceInfo(
    string SourceKey, string? Role, string? Vintage, DateTimeOffset? RefreshedAt,
    int? MaxAgeDays, string? LastGateStatus, bool Stale);

public record HealthResponse(string Status, HealthChecks Checks);
public record HealthChecks(string Postgis, string Tileserv);

// ---- Entitlements (§6.14 / decision #45) -----------------------------------
// One catalogued capability + whether the caller may use it. `Entitled` is the paywall answer
// (all true today); `Tier` ("free"|"paid") lets the UI label paid features. The frontend renders
// its layer list + lock affordance from this list — see web/src/hooks.ts (useEntitlements).
public record FeatureEntitlement(string Id, string Label, string Tier, bool Entitled);
public record EntitlementsResponse(List<FeatureEntitlement> Features);

public record ApiError(ApiErrorBody Error);
public record ApiErrorBody(string Code, string Message);
