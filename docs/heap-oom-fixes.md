# LMS Service: JavaScript Heap Out of Memory, Analysis and Fixes

## 1. Incident

The `shiksha-lms-service` pod crashed with:

```
FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory

[31] 250498667 ms: Scavenge 1016.3 (1040.4) -> 1012.9 (1040.7) MB ... allocation failure;
[31] 250498674 ms: Scavenge 1016.5 (1040.7) -> 1013.1 (1048.9) MB ... allocation failure;
```

What the log tells us:

- **Uptime ~2.9 days** (250,498,667 ms) before the crash.
- **Heap limit ~1 GB.** This is Node's default; no `--max-old-space-size` is set.
- **GC freed only ~3 MB per cycle.** Almost all of the 1 GB was memory still in use, not garbage. Either many requests were holding memory at the same time, or something was leaking.
- The last log line before the crash was `console.log(result, 'result')` from the course hierarchy endpoint. That line was the last thing printed, but it is not itself the cause.

## 2. Load and deployment context

| Item | Value |
|---|---|
| Traffic (last 28 days) | 64K new users, 85K returning users, 10–20K users a day at peak |
| Main activity | Learners submitting end-of-module assessments and survey forms |
| Replicas | **1** (`manifest/shiksha-lms-service.yaml`) |
| CPU / memory per pod | 1 CPU, 1500Mi request / 2Gi limit |
| Autoscaling | None |
| Start command | `npm run start:dev` (`nest start --watch`) |

## 3. Root cause (most likely)

Too many requests in progress at the same time on a single pod during peak traffic:

1. A learner submits an assessment or survey, and the frontend reloads
   `GET /courses/:courseId/hierarchy/tracking/:userId`.
2. Each request loads the course, modules, lessons and the learner's tracking records into memory.
3. For **every** assessment, reflection or feedback lesson, the request then makes an **uncached** HTTP call to the assessment service (`GET /tests/:testId`, timeout 10s). All calls start at once with no limit.
4. The assessment service is busy with the same submissions, so it responds slowly. Every waiting request keeps its data in memory.
5. One pod, one CPU, no limit on concurrent requests: in-flight requests pile up until the heap is full, and the process crashes.

Code location: `app/src/courses/courses.service.ts`, around lines 1197–1251 (assessment metadata fetch inside the course hierarchy tracking flow).

## 4. Contributing issues and estimated impact

> These percentages are estimates from reading the code, not measurements. Use a heap snapshot (Fix 5) to confirm.

| # | Issue | Estimated share | Why |
|---|---|---|---|
| 1 | Uncached assessment lookups for each lesson | ~40–50% | They make every hierarchy request slow, and slow requests hold memory longer. The same `testId` is looked up thousands of times a day for the same answer. |
| 2 | Single replica, no autoscaling, no limit on concurrent requests | ~30–40% | All peak traffic goes to one Node process with one CPU. |
| 3 | `console.log(result)` / `console.error(error)` of large objects | ~5–10% | Stdout writes block in Kubernetes. Formatting full test objects and whole axios error objects slows the event loop, so requests stay in progress longer. |
| 4 | Production runs in watch mode (`start:dev`) | ~0% of the app heap | It is a separate process, but it takes ~200–400 MB of the 2Gi pod's memory. |
| 5 | A real memory leak | ~0–20% | Not found in the code. Only a heap snapshot can rule it out. |

## 5. Fixes

Status key: ⬜ Not started · 🟨 In progress · ✅ Done

### Fix 1: Cache assessment metadata in Redis ⬜ (highest impact)

**File:** `app/src/courses/courses.service.ts`

Cache `{ aiEnabled, aiRubricId }` for each `testId` in Redis using the existing `CacheService`, with a short expiry (5–10 minutes).

- Before each HTTP call, check the cache for the key `assessment-meta:{tenantId}:{organisationId}:{testId}`.
- On a cache miss, call the assessment service and store the result.
- Optionally cache a failed lookup for ~30–60s so a failing assessment service is not called over and over.
- Optionally limit concurrent assessment calls (for example, at most 5 per request).

**Expected result:** after the first lookup, a hierarchy request makes no assessment-service calls, so it finishes faster and holds memory for less time.

### Fix 2: Remove large-object logging ⬜

**File:** `app/src/courses/courses.service.ts`

```ts
// Remove
console.log(result, 'result');

// Replace
console.error(error);
// with
this.logger.warn(
  `Failed to fetch assessment metadata for testId=${testId}: status=${error?.response?.status ?? 'N/A'} message=${error?.message}`,
);
```

Also search the codebase for other `console.log` calls on full objects in hot paths, and remove them or switch them to `this.logger.debug`.

### Fix 3: Scale horizontally ⬜

**File:** `manifest/shiksha-lms-service.yaml`

- Raise `replicas` from `1` to at least `3`, **or**
- Add a HorizontalPodAutoscaler (for example min 2, max 5 pods, scaling on CPU and memory use).

Check that the cluster nodes have enough free memory for the extra pods.

### Fix 4: Run the compiled build in production ⬜

**File:** `app/Dockerfile`

```dockerfile
# Before
CMD ["npm", "run", "start:dev"]

# After
CMD ["node", "dist/main"]
```

This removes the TypeScript watcher process and its memory, removes `npm` as the parent process, and runs the already-built `dist/` output.

### Fix 5: Set the heap size and capture a snapshot on crash ⬜

Set through the ConfigMap `shiksha-lms-service-config`, or as `ENV` in the Dockerfile:

```
NODE_OPTIONS=--max-old-space-size=1536 --heapsnapshot-near-heap-limit=2
```

- Keep `--max-old-space-size` at about 75% of the pod memory limit (1536 MB for a 2Gi pod).
- `--heapsnapshot-near-heap-limit=2` writes a `.heapsnapshot` file just before an out-of-memory crash. Load it in Chrome DevTools (Memory tab) to see what was holding the memory.
- If the ConfigMap sets `NODE_OPTIONS`, it overrides the Dockerfile `ENV`.

## 6. Rollout order

1. **Fix 2** (remove logging): smallest change, no risk.
2. **Fix 1** (Redis cache): largest effect on memory and response time.
3. **Fix 5** (heap flags): gives proof if a crash happens again.
4. **Fix 4** (`node dist/main`): deployment change; test in staging first.
5. **Fix 3** (replicas / autoscaler): needs cluster capacity sign-off.

## 7. Verification

- Watch pod memory (`kubectl top pod`, or the monitoring dashboard) through at least one peak-traffic day. Memory should level off instead of climbing to the limit.
- Check the p95 latency of `GET /courses/:courseId/hierarchy/tracking/:userId` before and after Fix 1.
- Count Redis keys matching `assessment-meta:*` to confirm the cache is being used.
- If memory still climbs steadily while traffic is low, treat it as a leak and analyse the heap snapshot from Fix 5.
