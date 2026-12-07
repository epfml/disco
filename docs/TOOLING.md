# General tooling documentation

## Dependencies

We use `supports-color` as a root dev-dependency because when it is not declared it causes some bugs in pnpm v11.9, leading to duplicate dependencies and alternating constantly between versions of dependencies. The goal is to get it removed if the behavior gets fixed in future pnpm versions.  
To check with a new version, run `pnpm i`, then remove the dependency and `pnpm i` again. If something changes, it's still broken

`@tensorflow/tfjs-node` and its `@mapbox/node-pre-gyp` install by piping downloaded archives into `tar` 7's writable streams, which `tar` 8 removed. To get the security fixes that only ship in `tar` 8, `pnpm-workspace.yaml` overrides their `tar` with [`patches/tar-compat`](../patches/tar-compat/index.js), a small package that keeps the `tar` 7 API they use on top of `tar` 8. We don't use `pnpm patch` on them because it adds `patch_hash=` to the package folder name, and `make` can't build the tfjs-node addon from a path containing `=`, which happens on every platform without a prebuilt binary (macOS, Windows).  
To bump `tar`, change the version in `patches/tar-compat/package.json`, then check that a clean install still builds tfjs-node: `rm -rf node_modules && pnpm install --config.side-effects-cache=false`.
