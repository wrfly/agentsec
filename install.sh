#!/bin/sh
# Put curia on PATH. Nothing else is installed: hooks are passed per session via --settings.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
chmod +x "$here/bin/curia" "$here/bin/curia-agy-statusline" "$here/bin/claude-ark-deepseek" "$here/bin/claude-ferry" "$here/bin/ttadk-pool"
mkdir -p "$HOME/.local/bin"
ln -sf "$here/bin/curia" "$HOME/.local/bin/curia"
ln -sf "$here/bin/curia-agy-statusline" "$HOME/.local/bin/curia-agy-statusline"
ln -sf "$here/bin/claude-ark-deepseek" "$HOME/.local/bin/claude-ark-deepseek"
ln -sf "$here/bin/claude-ferry" "$HOME/.local/bin/claude-ferry"
ln -sf "$here/bin/ttadk-pool" "$HOME/.local/bin/ttadk-pool"
rm -f "$HOME/.local/bin/cmux" "$HOME/.local/bin/aidecamp"
echo "linked $HOME/.local/bin/curia -> $here/bin/curia"
echo "linked $HOME/.local/bin/curia-agy-statusline -> $here/bin/curia-agy-statusline"
echo "linked $HOME/.local/bin/claude-ark-deepseek -> $here/bin/claude-ark-deepseek"
echo "linked $HOME/.local/bin/claude-ferry -> $here/bin/claude-ferry"
echo "linked $HOME/.local/bin/ttadk-pool -> $here/bin/ttadk-pool"
