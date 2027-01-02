{ platform }:

let
  workspace = platform + "/workspace";
  inherit (import ../../src/engine/firecracker/guest/runtime.nix { inherit platform; }) pkgs binaries;

  runtime = import (workspace + "/runtime") {
    inherit pkgs;
    name = "workspace-boot-probe";
    workspacePackages = pkgs.buildEnv {
      name = "boot-tools";
      paths = [ pkgs.bashInteractive pkgs.coreutils ];
    };
    runtimeServices = [ ];
  };

  store = import (workspace + "/platform/store.nix") {
    inherit pkgs;
    workspaceRuntime = runtime;
  };
in
pkgs.runCommand "workspace-boot-probe" { nativeBuildInputs = [ pkgs.file ]; } ''
  mkdir -p "$out"
  ln -s ${binaries}/firecracker "$out/firecracker"
  ln -s ${binaries}/vmlinux "$out/vmlinux"

  cp -L ${pkgs.pkgsStatic.busybox}/bin/busybox "$out/busybox"
  file "$out/busybox" | grep -E 'statically linked|static-pie linked'

  ln -s ${store} "$out/store.erofs"
  printf '%s\n' ${runtime} > "$out/profile"
''
