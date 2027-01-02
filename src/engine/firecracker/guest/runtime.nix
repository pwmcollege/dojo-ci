{ platform }:

let
  workspace = platform + "/workspace";
  lock = builtins.fromJSON (builtins.readFile (workspace + "/flake.lock"));
  nixpkgs = lock.nodes.nixpkgs.locked;

  pkgs = import (builtins.fetchTarball {
    url = "https://codeload.github.com/NixOS/nixpkgs/tar.gz/${nixpkgs.rev}";
    sha256 = nixpkgs.narHash;
  }) {
    system = "x86_64-linux";
  };

  kataContainersSrc = pkgs.fetchzip {
    url = "https://github.com/kata-containers/kata-containers/archive/refs/tags/4.5.0.tar.gz";
    hash = "sha256-l/CPjZ5MoHQApnSienBuGBC5rXcTZsa5RQNUZ9Xacp0=";
  };

  kernel = import (workspace + "/platform/container/kernel.nix") {
    inherit pkgs kataContainersSrc;
  };

  firecracker = pkgs.fetchurl {
    url = "https://github.com/firecracker-microvm/firecracker/releases/download/v1.19.0/firecracker-v1.19.0-x86_64.tgz";
    hash = "sha256-QA7TM3SsrQq5ONBGK/zEuGqXLqCuNsjKqrLPncnfXUo=";
  };
in
{
  inherit pkgs;

  binaries = pkgs.runCommand "dojo-ci-firecracker" { } ''
    mkdir -p "$out"
    tar -xzf ${firecracker} --wildcards '*/firecracker-v1.19.0-x86_64'
    install -m 755 */firecracker-v1.19.0-x86_64 "$out/firecracker"
    ln -s ${kernel}/share/kata-containers/vmlinux.container "$out/vmlinux"
  '';
}
