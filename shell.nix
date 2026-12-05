{ pkgs ? import <nixpkgs> {} }:

let
  poetryWithPlugins = pkgs.poetry.withPlugins (p: [
    p.poetry-plugin-export
  ]);
in
pkgs.mkShell {
  packages = with pkgs; [
    python311
    poetryWithPlugins
    stdenv.cc.cc.lib
    zlib
  ];

  shellHook = ''
    export LD_LIBRARY_PATH="${pkgs.stdenv.cc.cc.lib}/lib:${pkgs.zlib}/lib:$LD_LIBRARY_PATH"

    poetry config virtualenvs.in-project true --local
    poetry env use ${pkgs.python311}/bin/python >/dev/null

    poetry install --with evaluation --no-interaction

    if [ -f ".venv/bin/activate" ]; then
      source .venv/bin/activate
    else
      echo "Error: Poetry did not create .venv correctly."
      return 1
    fi

    echo ""
    echo "Development environment ready"
    echo "Python: $(python --version)"
    echo "Interpreter: $(which python)"
    echo "Poetry environment: $(poetry env info --path)"
  '';
}