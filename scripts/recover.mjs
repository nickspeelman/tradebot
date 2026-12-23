const requested = process.argv.slice(2);
console.log(JSON.stringify({
  mode: "read-only-plan",
  requested,
  steps: [
    "Pause or stop through the authenticated owner console if the current state is uncertain.",
    "Export and verify the append-only ledger before changing code.",
    "Deploy a forward-compatible fix; never roll back experiment state or wipe SQLite.",
    "Run the authenticated bounded reconcile action once, then verify holds and generation.",
    "Restore a backup only to a disposable namespace and compare ledger digests."
  ],
  mutatedState: false
}, null, 2));
