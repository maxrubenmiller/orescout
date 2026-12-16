using System.Net;
using System.Text.Json;
using OreScout.Api.Tests.Infrastructure;

namespace OreScout.Api.Tests;

/// <summary>
/// The wire shape of /assessment: verdicts live in a <c>rules</c> list, one entry per collecting
/// rule set, so rockhound rule sets can be added later without breaking clients or saved pins.
/// </summary>
public class AssessmentContractTests(ApiFactory factory) : IClassFixture<ApiFactory>
{
    [Fact]
    public async Task Verdicts_are_a_list_of_rule_sets_not_top_level_fields()
    {
        var res = await factory.CreateAuthedClient().GetAsync("/api/v1/assessment?lat=39.5&lng=-117");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        var root = doc.RootElement;

        Assert.False(root.TryGetProperty("collectingStatus", out _));
        var rules = root.GetProperty("rules");
        Assert.Equal(JsonValueKind.Array, rules.ValueKind);
        var locatable = Assert.Single(rules.EnumerateArray());
        Assert.Equal("locatable", locatable.GetProperty("regime").GetString());
        Assert.False(string.IsNullOrEmpty(locatable.GetProperty("label").GetString()));
        Assert.Equal("GREEN", locatable.GetProperty("collectingStatus").GetString());
    }
}
