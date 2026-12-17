using System.Text.Json;
using OreScout.Api.Services;

namespace OreScout.Api.Tests;

/// <summary>Mapping of Geoapify autocomplete results to our place results.</summary>
public class GeoapifyParseTests
{
    private static readonly HashSet<string> Supported = ["AZ", "NV", "CA", "CO", "UT", "NM", "OR", "ID"];

    private static List<OreScout.Api.Models.GeocodeResult> Parse(string json) =>
        GeoapifyGeocoder.Parse(JsonDocument.Parse(json).RootElement, Supported);

    [Fact]
    public void Keeps_supported_states_and_trims_the_country()
    {
        var r = Parse("""
            {"results":[
              {"formatted":"Oatman, AZ, United States of America","state_code":"AZ","lat":35.02,"lon":-114.38,"result_type":"city"},
              {"formatted":"Coloma, MI, United States of America","state_code":"MI","lat":42.18,"lon":-86.30,"result_type":"city"}
            ]}
            """);
        var only = Assert.Single(r);
        Assert.Equal("Oatman, AZ", only.Label);
        Assert.Equal(35.02, only.Lat);
        Assert.Equal(-114.38, only.Lng);
        Assert.Equal("city", only.Type);
    }

    [Fact]
    public void Drops_bare_state_rows_and_rows_without_coordinates_or_state()
    {
        var r = Parse("""
            {"results":[
              {"formatted":"CO, United States of America","state_code":"CO","lat":39.7,"lon":-105.6,"result_type":"city"},
              {"formatted":"Nowhere, NV","state_code":"NV","result_type":"city"},
              {"formatted":"Somewhere","lat":1,"lon":2}
            ]}
            """);
        Assert.Empty(r);
    }

    [Fact]
    public void Missing_results_array_is_empty_not_an_error() =>
        Assert.Empty(Parse("""{"type":"FeatureCollection"}"""));
}
