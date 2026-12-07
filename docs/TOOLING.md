# General tooling documentation

## Dependencies

We use `supports-color` as a root dev-dependency because when it is not declared it causes some bugs in pnpm v11.9, leading to duplicate dependencies and alternating constantly between versions of dependencies. The goal is to get it removed if the behavior gets fixed in future pnpm versions.  
To check with a new version, run `pnpm i`, then remove the dependency and `pnpm i` again. If something changes, it's still broken

`@tensorflow/tfjs-node` and its `@mapbox/node-pre-gyp` are unmaintained and depend on vulnerable versions that their APIs prevent us from bumping. `pnpm-workspace.yaml` overrides those dependencies with small local packages in [`patches/`](../patches) that keep the old API the two packages call:

- [`tar-compat`](../patches/tar-compat/index.js): both install by piping downloaded archives into `tar` 7's writable streams, which `tar` 8 removed. The shim keeps that API on top of `tar` 8. To bump `tar`, change its version in `patches/tar-compat/package.json`.
- [`rimraf-compat`](../patches/rimraf-compat/index.js): both delete folders with `rimraf` 2 and 3, which can't run without a vulnerable `glob` 7. They only pass literal paths, so the shim uses `fs.rm` and drops `glob`.

We don't use `pnpm patch` on them because it adds `patch_hash=` to the package folder name, and `make` can't build the tfjs-node addon from a path containing `=`, which happens on every platform without a prebuilt binary (macOS, Windows).  
After changing a shim, check that a clean install still builds tfjs-node: `rm -rf node_modules && pnpm install --config.side-effects-cache=false`.
