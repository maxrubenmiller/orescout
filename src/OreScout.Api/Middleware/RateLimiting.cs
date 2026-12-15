using System.Globalization;
using System.Text.Json;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;
using OreScout.Api.Models;

namespace OreScout.Api.Middleware;

/// <summary>
/// Per-client-IP request limits (fixed one-minute windows), configured under "RateLimiting".
/// Every request falls into exactly one bucket — assessment, pin writes, geocode, or everything
/// else — and each client IP gets its own counter per bucket. Over the limit → 429 with the usual
/// { error: { code, message } } body and a Retry-After header.
///
/// Loopback is deliberately NOT exempt: behind a reverse proxy every request arrives from a local
/// address, so an exemption would switch the limiter off in production. Local test scripts that
/// need more headroom raise the numbers through config instead (see launchSettings.json), and
/// RateLimiting:Enabled=false is honoured only in Development.
///
/// Note: the partition key is the connection's remote address. Behind a proxy that must be the
/// real client address (ForwardedHeaders), or every user shares one bucket.
/// </summary>
public static class RateLimiting
{
    public sealed class Settings
    {
        public bool Enabled { get; set; } = true;
        public int AssessmentPerMinute { get; set; } = 60;
        public int PinWritesPerMinute { get; set; } = 20;
        public int GeocodePerMinute { get; set; } = 30;
        public int DefaultPerMinute { get; set; } = 120;
    }

    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    /// <summary>Registers the limiter. Returns false when limiting is disabled (Development only).</summary>
    public static bool AddOreScoutRateLimiting(this WebApplicationBuilder builder)
    {
        var s = builder.Configuration.GetSection("RateLimiting").Get<Settings>() ?? new Settings();

        if (!s.Enabled)
        {
            if (!builder.Environment.IsDevelopment())
                throw new InvalidOperationException(
                    "RateLimiting:Enabled=false is only allowed in Development. Raise the per-minute " +
                    "limits instead if more headroom is needed.");
            return false;
        }

        foreach (var (name, value) in new[]
                 {
                     ("AssessmentPerMinute", s.AssessmentPerMinute), ("PinWritesPerMinute", s.PinWritesPerMinute),
                     ("GeocodePerMinute", s.GeocodePerMinute), ("DefaultPerMinute", s.DefaultPerMinute),
                 })
            if (value < 1)
                throw new InvalidOperationException($"RateLimiting:{name} must be at least 1 (got {value}).");

        builder.Services.AddRateLimiter(o =>
        {
            o.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(ctx =>
            {
                var (bucket, limit) = Classify(ctx.Request, s);
                var ip = ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown";
                return RateLimitPartition.GetFixedWindowLimiter($"{bucket}|{ip}", _ =>
                    new FixedWindowRateLimiterOptions
                    {
                        PermitLimit = limit,
                        Window = TimeSpan.FromMinutes(1),
                        QueueLimit = 0,
                        AutoReplenishment = true,
                    });
            });

            o.OnRejected = async (ctx, ct) =>
            {
                var res = ctx.HttpContext.Response;
                res.StatusCode = StatusCodes.Status429TooManyRequests;
                res.ContentType = "application/json";
                if (ctx.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retry))
                    res.Headers.RetryAfter =
                        ((int)Math.Ceiling(retry.TotalSeconds)).ToString(CultureInfo.InvariantCulture);
                await res.WriteAsync(JsonSerializer.Serialize(
                    new ApiError(new ApiErrorBody("rate_limited",
                        "Too many requests. Please wait a moment and try again.")), Web), ct);
            };
        });
        return true;
    }

    private static (string Bucket, int Limit) Classify(HttpRequest req, Settings s)
    {
        var path = req.Path;
        if (path.StartsWithSegments("/api/v1/assessment"))
            return ("assessment", s.AssessmentPerMinute);
        if (path.StartsWithSegments("/api/v1/geocode"))
            return ("geocode", s.GeocodePerMinute);
        if (path.StartsWithSegments("/api/v1/pins")
            && (HttpMethods.IsPost(req.Method) || HttpMethods.IsPut(req.Method) || HttpMethods.IsDelete(req.Method)))
            return ("pin-writes", s.PinWritesPerMinute);
        return ("default", s.DefaultPerMinute);
    }
}
