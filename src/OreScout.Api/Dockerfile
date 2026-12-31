# OreScout API image for the public demo (deploy/vm). Build context: the repository root.
#   docker build -f src/OreScout.Api/Dockerfile -t orescout/api .
# Produces the API (runs as the non-root "app" user on :8080) plus /app/efbundle, a self-contained
# EF Core migrations bundle that seed.sh runs as the database owner, so the server needs no SDK.

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
ARG TARGETARCH
WORKDIR /src
COPY Directory.Build.props OreScout.slnx ./
COPY src/OreScout.Api/OreScout.Api.csproj src/OreScout.Api/packages.lock.json src/OreScout.Api/
RUN dotnet restore src/OreScout.Api/OreScout.Api.csproj --locked-mode
COPY src/OreScout.Api/ src/OreScout.Api/
RUN dotnet publish src/OreScout.Api/OreScout.Api.csproj -c Release --no-restore -o /out
# Migrations bundle for the image's own architecture (amd64 on the VM, arm64 on an Apple-silicon
# rehearsal). dotnet-ef is pinned to the EF Core version the project references.
RUN dotnet tool install --tool-path /tools dotnet-ef --version 10.0.9 \
 && RID=$([ "$TARGETARCH" = "arm64" ] && echo linux-arm64 || echo linux-x64) \
 && /tools/dotnet-ef migrations bundle --project src/OreScout.Api/OreScout.Api.csproj \
      --configuration Release --self-contained -r "$RID" -o /out/efbundle

FROM mcr.microsoft.com/dotnet/aspnet:10.0
# curl only for the container healthcheck.
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out ./
ENV ASPNETCORE_HTTP_PORTS=8080 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1
USER $APP_UID
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://localhost:8080/api/v1/health || exit 1
ENTRYPOINT ["dotnet", "OreScout.Api.dll"]
