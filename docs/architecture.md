# Architecture

Each run starts with a plan that assigns scripts to matrix jobs. When
those jobs finish, the **Summary** job compares their reports with
the original assignments. That comparison lets it distinguish a challenge
with no tests from one whose runner stopped before returning a result.

[Workflow](../.github/workflows/test.yml) |
[Planning](#planning) |
[Scheduling](#scheduling) |
[Execution](#execution) |
[Result collection](#result-collection)

## Data flow

```mermaid
flowchart TD
    caller["Calling workflow"] --> plan["Plan jobs"]
    source["Dojo checkout"] --> plan
    history["Last successful push"] -.->|Measurements| plan
    plan -->|Matrix and plan| first["Batch 1"]
    plan -->|Matrix and plan| other["Batch 2"]
    plan -->|Expected results| summary["Summary"]
    first -->|Job log| summary
    other -->|Job log| summary
    summary --> check["Job summary and totals"]
```

When a run has no runnable scripts, GitHub skips the matrix and goes
straight to **Summary** for the coverage report. If planning fails,
the same job reports the planning error. Canceling the run skips the
combined job.

| Data | Where it goes |
| --- | --- |
| Dojo package | Stays on the planning runner for validation |
| Matrix | GitHub uses it to start jobs and set timeouts |
| Compressed plan | Job outputs for the matrix and the combined check |
| Files and scripts | Each test runner's checkout of the dojo |
| Batch measurements | The current run's job logs |
| Timing history | The successful summary job's log for a later push |

All jobs run on `ubuntu-latest` with Node.js 26. The planner passes
its dojo-ci commit to the other jobs so they run the same TypeScript
code even if the workflow ref moves during a run. Only the planner
installs the publisher and its dependencies.

## Planning

[`src/cli.ts`](../src/cli.ts) loads the repository settings and calls
[`inventory`](../src/scope.ts). The inventory covers the complete dojo,
including challenges with no tests.

1. **Build the package.** The [publisher adapter](../src/platform/index.ts)
   prepares a temporary source tree, calls the upstream builder and checks
   the paths in the package. It records a digest for each challenge tree
   and variant.
2. **Discover scripts.** [Discovery](../src/selection/discovery.ts)
   associates each script with its challenge, visibility, content digest,
   timing policy and encrypted dependencies.
3. **Select challenges.** [Base resolution](../src/github/base.ts) chooses
   the comparison commit. [Selection](../src/scope.ts) compares the current
   inventory with the previous run or follows file dependencies in a Git
   diff. See [selection rules](workflow.md#selection).
4. **Check coverage.** The [planner](../src/planner.ts) separates runnable
   cases from locked scripts, untested challenges and blocked assignments.
   A missing image can block one set of tests while other batches run.

A case identifies one script for one challenge and, where applicable,
one variant. For example, `public/test` and `private/test` are distinct
cases even when they have the same filename. A retry adds an attempt to
the original case.

### Plan transfer

The matrix contains the batch ID, display name, timeout and unlock flag.
The [full plan](../src/plan-file.ts) also carries the selected IDs, script
assignments, checkout paths, runtime settings and expected digests.
A fresh generation ID ties each batch report to that plan.

The [transfer code](../src/github/transfer.ts) compresses the plan with
XZ, encodes it as Base64 and splits it across up to four job outputs.
To fit the [GitHub job output limit][outputs], it drops optional script
history first, then reduces image history to runtime profile hints.
Planning fails if the required assignments still do not fit.

## Scheduling

The [scheduler](../src/scheduler/index.ts) groups work by image. A module
can use several images, and a single image can span several modules.
Suppose two modules share image A and a third uses image B. With three
available runners, one possible schedule splits the twelve checks for A
across two jobs. The third job needs only B.

```mermaid
flowchart TD
    basics["Basics"] -->|4 checks| a["Image A"]
    advanced["Advanced"] -->|8 checks| a
    tools["Tools"] -->|2 checks| b["Image B"]
    a -->|6 checks| one["Job 1"]
    a -->|6 checks| two["Job 2"]
    b -->|2 checks| three["Job 3"]
```

**Job budgets.** Even a script that usually finishes in seconds can have
a long timeout. The [budget calculation](../src/scheduler/budgets.ts)
allows for initialization, an explicit readiness wait and script time on
each attempt. The planner can split a challenge's scripts across jobs
while keeping all attempts of a given case together.

**Image groups.** A batch uses one image. When two references resolve to
the same platform digest, they can share a batch. Splitting a large group
across runners reduces queue time within a job, but each additional runner
must prepare the image again. The [runtime model](../src/scheduler/runtime.ts)
charges for VM startup once per Firecracker batch and tracks Docker and
guest worker capacity separately.

**Duration estimates.** For scripts with history, the
[estimator](../src/scheduler/estimates.ts) accounts for variation in
runtime and the cost of retries. For a new script it looks for at least
three timings of the same kind in the same module, then across modules,
and finally across all scripts. It takes the median of the first group
that qualifies, or uses 12 seconds if none does.

**Schedule choice.** The [forecast](../src/scheduler/forecast.ts) combines
those estimates with the cost of image pulls and any extra time needed
to unlock files. To compare feasible schedules under the chosen
[objective](configuration.md#scheduling-objectives), the
[search](../src/scheduler/search.ts) uses branch-and-bound for small
search spaces and local search for larger ones.

If all twelve checks for A fit in one wave of workers, a second job
would repeat image setup without shortening that wave. The scheduler
can keep them together. Use [manual sizing](configuration.md#workers-and-manual-sizing)
to request a specific job count or batch size.

## Execution

Each job restores its assignment and starts [image preparation](../src/images/warm.ts)
while it installs dependencies and checks out the dojo. Jobs that require
encrypted files unlock them before [assignment verification](../src/assignments.ts).
The runner stages generated files and recomputes the assignment digest
from the selected trees and scripts. For scripts that need an unlock,
the plan records the script ID without comparing encrypted bytes with
plaintext. A missing or still-encrypted script stops the batch.

The workspace image supplies the operating system and tools. For a
challenge with its own files, the [archive builder](../src/engine/archive.ts)
packs the common files and selected variant into a tar stream for Docker
to extract under `/challenge`. This lets many challenges share a base
image without rebuilding it when a challenge changes. The runner sends
the test script in a separate archive after initialization succeeds.

### Runtime selection

In `auto` mode, the runner checks the host first, even when an earlier
run needed a VM.

```mermaid
flowchart TD
    probe{"Host preflight"} -->|Pass| direct["Host Docker"]
    probe -->|Host mismatch| vm["Boot one VM for the batch"]
    probe -->|Other error| stop["Report setup failure"]
    vm --> guest{"Guest preflight"}
    guest -->|Pass| nested["Guest Docker over vsock"]
    guest -->|Fail| stop
```

Only a host incompatibility triggers the fallback. Once the
[runtime selector](../src/engine/runtime.ts) chooses an engine, the
entire batch uses it, including any retries.
[Platform compatibility](platform.md#firecracker-batches) describes the
guest, the host requirements and the checks each profile must pass.

### Attempts and retries

A worker runs one attempt at a time. The [queue](../src/runner/dispatch.ts)
assigns longer scripts first when timings are available. Idle workers can
take pending work from another queue. The [worker limit](../src/runner/workers.ts)
adjusts concurrency within the available capacity.

```mermaid
sequenceDiagram
    participant W as Worker
    participant D as Docker daemon
    W->>D: Create a fresh container
    W->>D: Copy challenge files when present
    W->>D: Start container and initialize as root
    alt Startup succeeds
        W->>D: Copy script and run as UID 1000
        D-->>W: Script output, timing and exit code
    else Startup fails
        D-->>W: Startup diagnostics and timing
    end
    W->>D: Remove container
```

If a script needs a retry, the [engine](../src/engine/index.ts)
repeats initialization in a fresh container with a new flag. Scripts
that already passed keep their results. When the remaining job budget
allows, workers finish pending scripts before taking retries. With less
time available, a worker finishes its current script's retries first.

## Result collection

The [checkpoint writer](../src/report/checkpoint.ts) records a result when
all cases assigned to a challenge in that batch finish. The **Record batch
results** step runs even after a failed step. If no checkpoint exists, it
records the failed setup stage. If a checkpoint ends mid-write, the
[payload reader](../src/github/payload.ts) can recover complete rows.

The [collector](../src/github/collect.ts) looks up the latest attempt of
each matrix job, reads the recording step and falls back to the full job
log. It checks the generation and batch ID before accepting a report.
The [validator](../src/report/validate.ts) then checks the assigned cases,
verdicts and attempt history.

The [aggregator](../src/report/aggregate.ts) merges split batches by
challenge ID. Suppose two jobs share a challenge, and the first reports
a successful check while the second never returns a report. The challenge
gets **No result** and the combined check fails, even though the first
job passed.

Finally, [reporting](../src/report/index.ts) writes one GitHub job summary
and the `totals` output. The workflow uploads no artifacts and creates
no Actions cache entries. [Local execution](local.md#results) also writes
JSON and TSV files.

[outputs]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idoutputs
