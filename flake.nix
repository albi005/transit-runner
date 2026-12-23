{
  description = "Real-time multimodal transit router & Run-O-Meter for Hungary (Effect 4 + React 19 + SQLite)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  };

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      nodejs = pkgs.nodejs_24;
      pnpm = pkgs.pnpm;

      transit-runner = pkgs.stdenv.mkDerivation (finalAttrs: {
        pname = "transit-runner";
        version = "2.0.0-${self.shortRev or "dirty"}";

        src = pkgs.lib.cleanSource ./.;

        pnpmDeps = pkgs.fetchPnpmDeps {
          inherit (finalAttrs) pname version src;
          inherit pnpm;
          fetcherVersion = 4;
          hash = "sha256-rFeTsK3GKMRWXJhIvbZe0gx05wC9Im34hS19e106qI8=";
        };

        nativeBuildInputs = [
          nodejs
          pnpm
          pkgs.pnpmConfigHook
          pkgs.makeWrapper
        ];

        buildPhase = ''
          runHook preBuild
          pnpm build
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p $out/lib/transit-runner $out/bin

          cp -r package.json pnpm-workspace.yaml node_modules $out/lib/transit-runner/
          mkdir -p $out/lib/transit-runner/packages/shared \
                   $out/lib/transit-runner/packages/server \
                   $out/lib/transit-runner/packages/web

          cp -r packages/shared/package.json packages/shared/dist packages/shared/node_modules \
                $out/lib/transit-runner/packages/shared/
          cp -r packages/server/package.json packages/server/dist packages/server/node_modules \
                $out/lib/transit-runner/packages/server/
          cp -r packages/web/dist $out/lib/transit-runner/packages/web/

          makeWrapper ${nodejs}/bin/node $out/bin/transit-runner \
            --add-flags "$out/lib/transit-runner/packages/server/dist/main.js" \
            --set STATIC_DIR "$out/lib/transit-runner/packages/web/dist" \
            --set NODE_ENV "production"

          runHook postInstall
        '';

        meta.mainProgram = "transit-runner";
      });
    in
    {
      packages.${system} = {
        default = transit-runner;
        inherit transit-runner;
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = [
          nodejs
          pnpm
        ];
      };
    };
}
