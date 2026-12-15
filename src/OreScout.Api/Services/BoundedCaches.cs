using Microsoft.Extensions.Caching.Memory;

namespace OreScout.Api.Services;

// The two upstream-shielding caches (§6.10) have client-controlled keys (a free-text query; a
// coordinate), so each gets its own size-bounded MemoryCache: every entry has Size = 1, and once
// SizeLimit entries are held, new entries are refused / old ones compacted instead of growing
// without bound. Separate instances so a flood of one kind cannot evict the other.
// Limits: Caching:GeocodeMaxEntries / Caching:ClaimsMaxEntries.

public sealed class GeocodeCache(long sizeLimit) : MemoryCache(new MemoryCacheOptions { SizeLimit = sizeLimit });

public sealed class ClaimsCache(long sizeLimit) : MemoryCache(new MemoryCacheOptions { SizeLimit = sizeLimit });
