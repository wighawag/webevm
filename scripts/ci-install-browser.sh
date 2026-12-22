#!/usr/bin/env bash
# CI only: install one Playwright browser and the system packages it needs.
#
#   scripts/ci-install-browser.sh webkit
#
# `playwright install --with-deps` in one go kept running into the job's 20 minute
# limit. Its logs show why: WebKit needs 221 MB of Ubuntu packages, and the package
# mirror a runner is given is sometimes slow enough (2 seconds on a good run, over
# 18 minutes on a bad one) that nothing else gets to run. So the packages get a
# time limit, and a retry leaves that mirror for Ubuntu's own servers. apt keeps what it
# already downloaded, so a retry continues rather than starting over.
#
# DEPS_TIMEOUT sets the limit of each attempt (default 3m).
set -euo pipefail
cd "$(dirname "$0")/.."

browser="$1"
limit="${DEPS_TIMEOUT:-3m}"
playwright=packages/webevm/node_modules/@playwright/test/cli.js
mirrors=/etc/apt/apt-mirrors.txt

# As root, so that `timeout` may kill apt, which Playwright would otherwise start
# through its own sudo, out of reach.
install_deps() {
	sudo timeout --kill-after=20s "$limit" "$(command -v node)" "$playwright" install-deps "$browser"
}

use_ubuntu_mirror() {
	echo "::warning::system packages for $browser were not installed within $limit; retrying from archive.ubuntu.com"
	# Runners do not all start on the same mirror (azure.archive.ubuntu.com,
	# us-west-2.ec2.archive.ubuntu.com), so this keeps Ubuntu's own servers rather
	# than removing a known slow one.
	if [ -f "$mirrors" ]; then
		printf '%s\n' https://archive.ubuntu.com/ubuntu/ https://security.ubuntu.com/ubuntu/ | sudo tee "$mirrors"
	fi
	sudo find /etc/apt \( -name '*.list' -o -name '*.sources' \) -exec \
		sed -i -E 's#//[a-z0-9.-]+\.archive\.ubuntu\.com#//archive.ubuntu.com#g' {} +
	# In case the attempt was stopped while installing rather than downloading.
	sudo dpkg --configure -a
}

if ! install_deps; then
	use_ubuntu_mirror
	install_deps || install_deps
fi
node "$playwright" install "$browser"
