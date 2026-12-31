using System.Net;
using Microsoft.AspNetCore.HttpOverrides;

namespace OreScout.Api.Middleware;

/// <summary>
/// Trusting X-Forwarded-For from the gateway (deploy/vm: cloudflared → Caddy → API), configured
/// under "ForwardedHeaders".
/// <para>
/// The rate limiter partitions by <c>Connection.RemoteIpAddress</c>. Behind a proxy that is the
/// proxy's address, so every visitor would share one bucket. With this on, the address is taken from
/// X-Forwarded-For, but ONLY when the connection itself comes from a configured proxy
/// (<c>KnownProxies</c> IPs or <c>KnownNetworks</c> CIDRs). A header sent by anyone else is ignored,
/// so clients cannot pick their own bucket. Only the last hop is used (ForwardLimit = 1): Caddy
/// rebuilds the header from Cloudflare's CF-Connecting-IP, and anything a client prepended is
/// discarded there.
/// </para>
/// <para>No proxies configured (local development) → the middleware is not added at all.</para>
/// </summary>
public static class ForwardedHeadersSetup
{
    /// <summary>Registers the options. Returns true when at least one trusted proxy is configured.</summary>
    public static bool AddOreScoutForwardedHeaders(this WebApplicationBuilder builder)
    {
        var section = builder.Configuration.GetSection("ForwardedHeaders");
        var proxies = section.GetSection("KnownProxies").Get<string[]>() ?? [];
        var networks = section.GetSection("KnownNetworks").Get<string[]>() ?? [];
        if (proxies.Length == 0 && networks.Length == 0)
            return false;

        var parsedProxies = proxies.Select(p => IPAddress.TryParse(p.Trim(), out var ip)
            ? ip
            : throw new InvalidOperationException($"ForwardedHeaders:KnownProxies has an invalid IP '{p}'.")).ToList();
        var parsedNetworks = networks.Select(n => System.Net.IPNetwork.TryParse(n.Trim(), out var net)
            ? net
            : throw new InvalidOperationException($"ForwardedHeaders:KnownNetworks has an invalid CIDR '{n}'.")).ToList();

        builder.Services.Configure<ForwardedHeadersOptions>(o =>
        {
            o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
            o.ForwardLimit = 1;
            // The defaults trust loopback; replace them with exactly what is configured.
            o.KnownProxies.Clear();
            o.KnownIPNetworks.Clear();
            foreach (var ip in parsedProxies) o.KnownProxies.Add(ip);
            foreach (var net in parsedNetworks) o.KnownIPNetworks.Add(net);
        });
        return true;
    }
}
