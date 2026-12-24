{
  description = "Real-time multimodal transit router & Run-O-Meter for Hungary (Effect 4 + React 19 + Bun + Safe Rust McRAPTOR + SQLite)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      bun = pkgs.bun;

      src = pkgs.lib.cleanSource ./.;

      # Zero-crate, #![forbid(unsafe_code)] native Rust McRAPTOR binary
      raptorRs = pkgs.stdenv.mkDerivation {
        pname = "transit-raptor";
        version = "2.0.0-${self.shortRev or "dirty"}";
        src = pkgs.lib.cleanSource ./packages/raptor-rs;

        nativeBuildInputs = [ pkgs.rustc ];

        buildPhase = ''
          runHook preBuild
          rustc --edition=2021 -C opt-level=3 -C lto=thin -C codegen-units=1 -C strip=symbols \
            src/main.rs -o transit-raptor
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p $out/bin
          cp transit-raptor $out/bin/transit-raptor
          runHook postInstall
        '';
      };

      bunDeps = pkgs.stdenvNoCC.mkDerivation {
        pname = "transit-runner-bun-deps";
        version = "2.0.0";
        inherit src;

        nativeBuildInputs = [
          bun
          pkgs.cacert
        ];

        dontConfigure = true;
        dontFixup = true;

        buildPhase = ''
          export HOME=$TMPDIR
          export BUN_INSTALL_CACHE_DIR=$TMPDIR/bun-cache
          bun install --frozen-lockfile --no-progress --ignore-scripts --backend=copyfile
        '';

        installPhase = ''
          mkdir -p $out
          cp -a node_modules $out/
          for pkg in packages/*; do
            if [ -d "$pkg/node_modules" ]; then
              mkdir -p "$out/$pkg"
              cp -a "$pkg/node_modules" "$out/$pkg/"
            fi
          done
        '';

        outputHashAlgo = "sha256";
        outputHashMode = "recursive";
        outputHash = "sha256-FE5NlzO3xyKxZPfaZ0Co2x6mKVmmYHB2hk2HhWwYeK4=";
      };

      transit-runner = pkgs.stdenv.mkDerivation {
        pname = "transit-runner";
        version = "2.0.0-${self.shortRev or "dirty"}";
        inherit src;

        nativeBuildInputs = [
          bun
          pkgs.makeWrapper
        ];

        configurePhase = ''
          runHook preConfigure
          cp -a ${bunDeps}/node_modules ./node_modules
          chmod -R u+w ./node_modules
          for pkg in packages/*; do
            if [ -d "${bunDeps}/$pkg/node_modules" ]; then
              cp -a "${bunDeps}/$pkg/node_modules" "$pkg/node_modules"
              chmod -R u+w "$pkg/node_modules"
            fi
          done
          # Expose bun as node in build PATH so #!/usr/bin/env node scripts run via bun
          mkdir -p $TMPDIR/bin
          ln -s ${bun}/bin/bun $TMPDIR/bin/node
          export PATH="$TMPDIR/bin:$PATH"
          patchShebangs node_modules packages/*/node_modules
          runHook postConfigure
        '';

        buildPhase = ''
          runHook preBuild
          export HOME=$TMPDIR
          bun run build
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p $out/lib/transit-runner/server $out/lib/transit-runner/web $out/bin

          cp -r packages/server/dist $out/lib/transit-runner/server/
          cp -r packages/web/dist $out/lib/transit-runner/web/

          makeWrapper ${bun}/bin/bun $out/bin/transit-runner \
            --add-flags "$out/lib/transit-runner/server/dist/main.js" \
            --set STATIC_DIR "$out/lib/transit-runner/web/dist" \
            --set RAPTOR_BIN "${raptorRs}/bin/transit-raptor" \
            --set NODE_ENV "production"

          runHook postInstall
        '';

        meta.mainProgram = "transit-runner";
      };
    in
    {
      packages.${system} = {
        default = transit-runner;
        inherit transit-runner raptorRs;
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = [
          bun
          pkgs.rustc
          pkgs.cargo
        ];
      };
    };
}
