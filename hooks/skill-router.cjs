#!/usr/bin/env node
// Hook entry for the skill router. Register it on PostToolUse, PostToolUseFailure and UserPromptSubmit only (see the README in
// ~/reports/stack-review-20261124/ROUTING.md). All logic lives in ~/.claude/scripts/lib/skill-router.cjs so it can be unit-tested.
// If the library is missing or broken this still exits 0 and prints nothing: a routing hint must never be able to fail a session.
'use strict';
try {
  require(require('path').join(require('os').homedir(), '.claude/scripts/lib/skill-router.cjs')).main();
} catch (e) {
  process.exit(0);
}
