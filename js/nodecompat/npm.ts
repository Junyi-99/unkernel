// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// npm and npx on nodecompat's node. Without these the guest's `npm` is the one
// of a Node.js installed in the guest (the kw shim), which runs emulated.

// npm itself is fetched on first use; global installs go to ~/.local, whose
// bin directory is on PATH (nodecompat's node has no tree of its own).
const SCRIPT = `#!/bin/sh
ver=\${KW_NPM_VERSION:-11.21.3}
dir=$HOME/.local/share/npm/$ver
if [ ! -f "$dir/bin/npm-cli.js" ]; then
	echo "\${0##*/}: installing npm $ver" >&2
	url=https://registry.npmjs.org/npm/-/npm-$ver.tgz
	part=$dir.part.$$
	mkdir -p "$part" &&
		if command -v wget >/dev/null; then wget -qO- "$url"; else curl -fsSL "$url"; fi | tar -xzf - -C "$part" &&
		[ -f "$part/package/bin/npm-cli.js" ] && rm -rf "$dir" && mv "$part/package" "$dir"
	rm -rf "$part"
	[ -f "$dir/bin/npm-cli.js" ] || { echo "\${0##*/}: cannot install npm $ver from $url" >&2; exit 127; }
fi
[ -n "$npm_config_prefix" ] || grep -qs '^prefix *=' "$HOME/.npmrc" || export npm_config_prefix="$HOME/.local"
exec /run/kw/bin/node "$dir/bin/\${0##*/}-cli.js" "$@"
`;

/** A shell command, to run as root once the guest is up, that puts `npm` and `npx` beside nodecompat's `node`. */
export const NPM_SETUP = `cat > /run/kw/bin/npm <<'KWNPM'
${SCRIPT}KWNPM
chmod 755 /run/kw/bin/npm && ln -sf npm /run/kw/bin/npx`;
