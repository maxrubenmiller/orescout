using System.Text.Json;
using OreScout.Api.Configuration;
using OreScout.Api.Models;

namespace OreScout.Api.Middleware;

/// <summary>
/// POC auth (docs/planning/PROJECT_PLAN.md §6.2): a single static key on the X-Api-Key header.
/// NOT a security control — it only deters trivial drive-by hits for a private,
/// single-user POC. /api/v1/health is exempt so monitoring can reach it.
/// Replaced wholesale by JWT bearer when OreScout goes public (§6.2 migration).
/// </summary>
/// The key is resolved and validated once at startup (StartupSettings.ResolveApiKey): the process
/// refuses to start without a usable key, so there is no "no key configured" path left here.
public class ApiKeyMiddleware(RequestDelegate next, ApiKeySetting apiKey)
{
    private const string HeaderName = "X-Api-Key";

    private readonly string _expectedKey = apiKey.Value;

    public async Task InvokeAsync(HttpContext context)
    {
        var path = context.Request.Path;

        // Exempt the readiness probe.
        if (path.StartsWithSegments("/api/v1/health"))
        {
            await next(context);
            return;
        }

        if (!context.Request.Headers.TryGetValue(HeaderName, out var provided)
            || !string.Equals(provided, _expectedKey, StringComparison.Ordinal))
        {
            await WriteError(context, StatusCodes.Status401Unauthorized,
                "unauthorized", "Missing or invalid X-Api-Key header.");
            return;
        }

        await next(context);
    }

    private static async Task WriteError(HttpContext ctx, int status, string code, string message)
    {
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "application/json";
        var payload = new ApiError(new ApiErrorBody(code, message));
        await ctx.Response.WriteAsync(JsonSerializer.Serialize(payload,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    }
}
