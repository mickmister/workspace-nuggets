{
  description = "Scoped private Backlog document qualification (not the operational Go CLI)";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/50ab793786d9de88ee30ec4e4c24fb4236fc2674";
  outputs = { self, nixpkgs }: let
    systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" "x86_64-darwin" ];
  in { devShells = nixpkgs.lib.genAttrs systems (system: let pkgs = import nixpkgs { inherit system; }; in {
    default = pkgs.mkShell { packages = [ pkgs.nodejs_22 pkgs.git pkgs.ripgrep ]; };
  }); };
}
