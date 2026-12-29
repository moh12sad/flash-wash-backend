# Branch isolation and management

Run the main branch migration before starting the API, including when upgrading
a Phase 1 database. The API requires transactional MongoDB. Startup checks
ownership and branch-local unique indexes before scheduling jobs.

The main branch owns the original customer flow at `/`. An authenticated staff
request selects a branch with `X-Branch-Id`. The default is the main branch.
Workers use their current assignment and session version. Admins and operations
managers can list and switch branches. Only admins can manage them.

The request scope in `utils/branchScope.js` filters Mongoose queries and writes.
Use its insert helper for new operational records. Native collection operations,
aggregation pipelines and jobs need explicit ownership filters. Worker login
and phone uniqueness are global. Historical worker lookups are limited to
current and former assignments. The all-time earnings endpoint is admin-only.
Admin reports accept scope=branch, all or compare. Combined reports calculate
ratios from the combined records. Individual reports keep the selected branch.

## Booking and messaging

The root URL keeps its original browser keys. New branch URLs use /b/:slug.
Public booking calls use X-Booking-Branch for the slug. Existing external rating
links resolve their order's branch from the ID and expose only the rating fields.
A normalized mobile number identifies the customer. A company-wide partial
unique index covers pending, waiting and washing orders. Existing checkout keys
and payment references remain globally protected.

The WhatsApp number is shared. Inbox operations use authenticated branch context.
X-Inbox: unassigned selects the queue for both staff roles. An explicitly quoted
outbound message must match the sender. Otherwise only a single matching order
branch without conflicting conversation history qualifies. An operator can move
a whole unassigned conversation into a branch, merging previous history there.
Review all queued messages for that phone before assigning it.

Copying includes package terms, hours, days off, commissions and payment accounts.
Images, logos, geographic fields, people and transactions are not cloned.
Deletion requires no staff or history and removes only local configuration.
Deactivation stops new orders and allows existing work to finish.

## Maintenance runbook

Use a restored replica set for rehearsal. Never connect test runs to production. Allow for two
full scans inside one snapshot transaction. If transaction limits are exceeded,
stop and plan a larger migration window or a different backfill strategy.

1. Obtain release approval. Stop incoming writes, including webhooks, and stop
   all app instances, WhatsApp schedulers and monthly expense jobs. Drain requests.
   Take a database backup and verify a restore. Record the backup reference.
2. Set `BRANCH_MIGRATION_URI` securely in the maintenance process with an explicit
   database path. The tool never reads the application DB variable or config file.
   Use a read-only account for the initial preview where possible.
3. Run `node scripts/mainBranch.js --dry-run` and review the target, missing
   ownership counts and financial totals. Dry-run is the default. It creates no
   collections or indexes. Stop on unexpected totals, accounts or ownership.
   Invalid or duplicate active phone identities block rollout. Resolve conflicting
   orders through the existing operating workflow before retrying.
4. Only for approved application, set `BRANCH_MIGRATION_DATABASE` to the exact
   database name, `BRANCH_VERIFIED_BACKUP` to the verified backup reference and
   `BRANCH_WRITERS_PAUSED=yes`. These are operator attestations. The script cannot
   independently verify a backup or prevent other processes from writing.
5. Run `node scripts/mainBranch.js --apply`. The new branch and operational indexes are
   provisioned outside the transaction and may remain on failure. Main creation
   and assignment of null or absent ownership are atomic. The tool checks original
   document content excluding ownership, counts and paid non-cancelled revenue,
   costs, commissions, expenses and net profit before committing.
   The backfill also verifies normalized phone identities. After verification only
   the old package name and WhatsApp conversation phone indexes are retired in
   favor of branch-specific uniqueness. Global checkout, worker phone, payment
   reference and Meta message protections remain in place.
6. Repeat dry-run. On an existing multi-branch database the tool refuses missing
   or unknown ownership rather than guessing. Explicitly unassigned inbox rows
   remain unassigned. Require zero pending rows, zero missing customer keys and
   matching financial totals. Verify checkout,
   active orders, worker access and historical reports before reopening traffic.
   On failure keep writers stopped, inspect the preview and transaction outcome,
   and use the verified recovery plan if needed. Never reset records to retry.
