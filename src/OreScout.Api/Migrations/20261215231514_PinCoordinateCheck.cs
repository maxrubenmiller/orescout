using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace OreScout.Api.Migrations
{
    /// <inheritdoc />
    public partial class PinCoordinateCheck : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddCheckConstraint(
                name: "ck_pins_coordinates",
                schema: "public",
                table: "pins",
                sql: "lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_pins_coordinates",
                schema: "public",
                table: "pins");
        }
    }
}
