using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace OreScout.Api.Migrations
{
    /// <summary>
    /// The API connects as the least-privilege orescout_app role (db/01_init.sql, review SR-005),
    /// while migrations run as the owner. Give the app role exactly what the pin endpoints need.
    /// Conditional so a database without the role (one predating 01_init.sql's role block) still
    /// migrates; scripts/ops/apply_db_roles.sh adds the role and re-applies this grant.
    /// </summary>
    public partial class PinsAppRoleGrants : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                DO $$
                BEGIN
                  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orescout_app') THEN
                    GRANT SELECT, INSERT, UPDATE, DELETE ON public.pins TO orescout_app;
                  END IF;
                END
                $$;
                """);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                DO $$
                BEGIN
                  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orescout_app') THEN
                    REVOKE ALL ON public.pins FROM orescout_app;
                  END IF;
                END
                $$;
                """);
        }
    }
}
