(function () {
  const isNode = typeof process !== "undefined" && process.versions?.node;
  const nodeFs = isNode ? require("fs") : null;
  const rawArgs = isNode ? process.argv.slice(2) : scriptArgs.slice(-4);
  if (rawArgs.length < 4) throw new Error("usage: subscription-refresh.js STATE JOBS OUT APP_JS");
  const [statePath, jobsPath, outputPath, appPath] = rawArgs;

  const readText = (path) => isNode
    ? nodeFs.readFileSync(path, "utf8")
    : std.loadFile(path);
  const writeText = (path, value) => {
    if (isNode) {
      nodeFs.writeFileSync(path, value);
      return;
    }
    const file = std.open(path, "w");
    if (!file) throw new Error(`cannot open ${path}`);
    file.puts(value);
    file.close();
  };
  const printLine = (value) => {
    if (isNode) console.log(value);
    else std.out.puts(value + "\n");
  };

  // app.js is the single source of truth for subscription parsing. Extract
  // its pure parser block rather than maintaining a second router-only parser.
  const appSource = readText(appPath);
  const parserStart = appSource.indexOf("function createDefaultProxyConfig()");
  const parserEnd = appSource.indexOf("// Build xray outbound", parserStart);
  if (parserStart < 0 || parserEnd < 0) throw new Error("subscription parser block not found in app.js");

  globalThis.eval(appSource.slice(parserStart, parserEnd));

  const stableId = (subId, key) => {
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `proxy-${subId}-${hash.toString(16).padStart(8, "0")}`;
  };

  const state = JSON.parse(readText(statePath));
  const jobs = readText(jobsPath).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  let refreshed = 0, failed = 0, addedTotal = 0, removedTotal = 0;

  for (const job of jobs) {
    const profile = (state.profiles || []).find((item) => item.id === job.profileId);
    const sub = profile && (profile.subscriptions || []).find((item) => item.id === job.subId);
    if (!profile || !sub || !subscriptionRefreshEnabled(sub)) continue;
    sub.lastRefreshAttempt = job.now;
    if (!job.ok) {
      sub.lastError = String(job.error || "scheduled fetch failed").slice(0, 200);
      failed++;
      continue;
    }
    const parsed = parseSubscriptionText(decodeSubscriptionBody(job.bodyBase64));
    if (!parsed.configs.length || parsed.errors.length) {
      sub.lastError = parsed.invalidIdentity ? "invalid profile or duplicate rimeId" :
        parsed.errors.length ? "subscription parse failed; previous keys kept" : "scheduled refresh returned no recognised keys";
      failed++;
      continue;
    }

    const { added, kept, removed, activeRemoved } = mergeSubscription(
      profile, sub.id, parsed.configs, key => stableId(sub.id, key)
    );
    sub.lastFetched = job.now;
    sub.updateIntervalHours = normalizeUpdateIntervalHours(job.updateIntervalHours);
    if (!subscriptionRefreshEnabled(sub)) sub.autoFailover = false;
    sub.lastError = activeRemoved ? "active key disappeared upstream; kept last-known config" : null;
    sub.lastRefreshStats = { added, kept, removed };
    refreshed++;
    addedTotal += added;
    removedTotal += removed;
  }

  writeText(outputPath, JSON.stringify(state, null, 2) + "\n");
  printLine(`subscription_refresh refreshed=${refreshed} failed=${failed} added=${addedTotal} removed=${removedTotal}`);
})();
