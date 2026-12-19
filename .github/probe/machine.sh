#!/bin/bash
# Facts about the machine. Never fails the job.
set +e
echo "run=$GITHUB_RUN_ID attempt=$GITHUB_RUN_ATTEMPT workflow_commit=$GITHUB_SHA code=$(git rev-parse HEAD) dirty=$(git status --porcelain --untracked-files=all | wc -l | tr -d ' ')"
echo "node=$(node --version) image=${ImageOS:-} ${ImageVersion:-} cores=$(sysctl -n hw.ncpu) memory=$(sysctl -n hw.memsize)"
sw_vers; uname -a; csrutil status
xcode-select -p; xcodebuild -version; /usr/bin/swift --version 2>&1
echo "tmpdir=$TMPDIR"; uptime; vm_stat | head -5
df -k / /Users/Shared "$TMPDIR" "$RUNNER_TEMP"; df -i /
hdiutil info
true
