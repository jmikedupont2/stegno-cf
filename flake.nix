{
  description = "stegno-cf — Stegno carrier studio (SG v2 DCT-QIM WASM codec, site, Worker)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      version = "0.1.0";
    in
    {
      packages.${system} = {
        # SG v2 DCT-QIM codec, built from Rust source to wasm32-unknown-unknown.
        stegno-wasm = pkgs.stdenvNoCC.mkDerivation {
          pname = "stegno-wasm";
          inherit version;
          src = ./wasm;
          nativeBuildInputs = [ pkgs.rustc pkgs.lld ];
          dontConfigure = true;
          buildPhase = ''
            runHook preBuild
            rustc --edition 2021 --target wasm32-unknown-unknown -O \
              --crate-type cdylib \
              -C linker=${pkgs.lld}/bin/wasm-ld \
              src/lib.rs -o stegno_wasm.wasm
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            mkdir -p $out
            cp stegno_wasm.wasm $out/stegno_wasm.wasm
            runHook postInstall
          '';
        };

        # Static site bundle: HTML, JS, sample images, and the built WASM codec.
        stegno-site = pkgs.stdenvNoCC.mkDerivation {
          pname = "stegno-site";
          inherit version;
          src = ./public;
          dontConfigure = true;
          dontBuild = true;
          installPhase = ''
            runHook preInstall
            mkdir -p $out
            cp index.html app.js sample-cover.jpg sample-share.jpg $out/
            cp ${self.packages.${system}.stegno-wasm}/stegno_wasm.wasm $out/stegno_wasm.wasm
            runHook postInstall
          '';
        };

        # Cloudflare Worker deploy bundle (asset host, share store, relay).
        stegno-worker = pkgs.stdenvNoCC.mkDerivation {
          pname = "stegno-worker";
          inherit version;
          src = ./.;
          dontConfigure = true;
          dontBuild = true;
          installPhase = ''
            runHook preInstall
            mkdir -p $out
            cp worker.js wrangler.toml deploy.py README.md $out/
            cp -r ${self.packages.${system}.stegno-site} $out/public
            runHook postInstall
          '';
        };

        default = self.packages.${system}.stegno-site;
      };
    };
}
