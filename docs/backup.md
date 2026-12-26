# Back up and restore

`conduit backup` copies everything Conduit knows about its runs into one folder, while the
engine keeps running. `conduit backup verify` checks such a folder. A restore is the
procedure below.

A plain copy of `/data` is not a backup. SQLite keeps recent writes in `-wal` files beside
the databases, and a copy made file by file can hold a state database and a journal that do
not belong together.

## Make a backup

Run it as the user that runs the engine, which is `conduit` in the image:

```bash
docker exec --user conduit <container> bun --no-env-file --config=/dev/null src/cli/main.ts backup /backup/conduit
docker exec --user conduit <container> bun --no-env-file --config=/dev/null src/cli/main.ts backup verify /backup/conduit
```

`/backup` is a folder that you mount into the container and that `conduit` can write to.
Name a folder inside it. The mount itself cannot be replaced, and the command refuses it.

The command refuses to run as another user than the owner of the state database, root
included. Root could leave files beside the databases that the engine cannot open.

| In the backup | |
|---|---|
| `conduit.sqlite` | The state database: runs, cards, checkpoints, the outbox, events. |
| `conduit.journal.sqlite` | The journal. |
| `harness-sessions/` | The stored conversation of each [keyed session](./harness-containment.md#keyed-sessions-on-agent-sdk), also of those kept by a [`run_as`](./harness-containment.md#keyed-sessions-under-run_as) login. |
| `manifest.json` | Engine version, schema version, start and end time, and the size and SHA-256 of every file. |

**Run folders are not in it.** They are in the project root, below `.conduit/runs/`. A run
that was still in progress, held or parked needs its folder to continue after a restore. If
the project root is lost too, such a run fails or is held at the first station that reads a
file from it, and only the record of finished runs is of use. Back up the project root as
well if you need to continue runs. Flow files, `engine.yaml` and secrets are not in the
backup either.

The folder has mode 0700 and its files 0600, because transcripts and journals can hold what
your flows work on. Conduit does not schedule, encrypt or upload backups.

### What a backup promises

- **It replaces the previous one whole.** The new backup is built in a hidden folder beside
  the destination, `.<name>.partial-<random>`, and renamed into place when every file is
  written and checked. After an error, a full disk or a kill, the previous backup is still
  there and unchanged. The next backup removes what a killed one left. The disk needs room
  for both.
- **It replaces nothing else.** An existing destination must be empty or an earlier backup.
- **Runs go on.** The copies hold no write lock and take no run slot. While a database is
  copied its `-wal` file cannot shrink, so it grows with what the runs write.
- **It changes no schema.** A database of an older or newer version is copied as it is, and
  `verify` reports the version.
- **The journal is never behind the state database.** The state database is copied first.
  The kernel writes a card's journal rows before it moves the card, so the later copy has the
  rows behind everything in the state copy.

`verify` finds damage and missing files. It does not prove who wrote the backup: the
checksums are not signed, so someone who can write to the folder can also change them.

### Exit codes

| Code | `backup` | `backup verify` |
|---|---|---|
| 0 | The backup is complete. | The backup is intact and complete. |
| 1 | Nothing was written. The previous backup is unchanged. | The folder is not a backup, or a file is missing, changed or extra. Do not restore it. |
| 3 | The backup was written, but some keyed sessions are not in it. | The backup is intact, but some keyed sessions are not in it. |

A session that a call is using cannot be copied. The command waits up to 15 seconds for all
such sessions together, then leaves the busy ones out, names them and exits 3. The
databases are complete in that case. After a restore, a session that was left out starts
fresh, as it does when its files are lost. A backup that exits 3 still replaces the previous
one, so a session that is always busy does not stop your backups. To keep earlier ones, write
to a folder with a date in its name.

Sessions kept by a `run_as` login can only be read as that login, so the command needs the
capabilities the engine has. A process started with `docker exec --user conduit` does not
have them. Start the backup through the same script as the engine:

```bash
docker exec --user root <container> conduit-entry backup /backup/conduit
```

It becomes `conduit` before it starts anything. Without the capabilities those sessions are
named as left out, and the command exits 3.

### JSON

With `--json`, stdout holds one object. `backup` prints `conduit.backup_result/v1` and
`backup verify` prints `conduit.backup_verify/v1`. An error is `conduit.error/v1`, as for the
[run commands](./run-json.md#errors).

| Field | |
|---|---|
| `path` | The folder. |
| `complete` | False when a session was left out. |
| `engine_version` | The version of Conduit that made it. |
| `state_schema_version`, `journal_schema_version` | The versions stamped on the databases. The journal carries none today, so its value is `null`: it goes with the state database. |
| `started_at`, `finished_at` | ISO-8601 UTC. Everything after `started_at` may be missing. |
| `files`, `bytes` | How many files, and their size together. |
| `sessions` | `included` is a number. `skipped` lists `flow`, `station`, `key` and `reason`. |
| `ok`, `problems` | `verify` only. Each problem has `code`, `path` and `message`. The codes are `not_a_backup`, `manifest_invalid`, `file_missing`, `file_changed`, `file_unexpected` and `database_damaged`. |

When there is no manifest that can be read, `verify` prints only `path`, `ok` and `problems`.

## Restore

1. **Stop every process that uses the databases**: the listener, `conduit run` and `resume`,
   `watch`, and other containers with the same volume.

2. **Check the backup.** Go on only after exit code 0 or 3.

3. **Check the version.** `verify` prints the schema version of the state database. The
   engine you start next must support it. A newer engine migrates an older database when it
   opens it. An older engine cannot open a newer one; `verify` says so when it is run with
   that engine. See [State DB schema and the image
   pin](./installation.md#state-db-schema-and-the-image-pin).

4. **Move the current files aside and copy the backup in**, with the owners the engine needs.
   Keep the old files: step 5 needs them. Never leave an old `-wal` or `-shm` file beside a
   restored database, because SQLite would apply it. This script does both. Run it as root
   in a container with the state volume and the backup, and not in a running engine:

   <!-- restore-script: scripts/test-container-backup.sh runs this block -->
   ```sh
   set -eu
   data=/data backup=/backup/conduit old=/data/before-restore
   mkdir -m 700 "$old"
   for name in conduit.sqlite conduit.journal.sqlite harness-sessions; do
     for file in "$data/$name" "$data/$name-wal" "$data/$name-shm" "$data/$name-journal"; do
       if [ -e "$file" ]; then mv "$file" "$old/"; fi
     done
     if [ -e "$backup/$name" ]; then
       cp -R "$backup/$name" "$data/$name"
       chown -R conduit:conduit "$data/$name"
     fi
   done
   # Sessions of a run_as login are in a folder named after its user id, and belong to it.
   for slot in "$data"/harness-sessions/*/run-as/*/; do
     if [ -d "$slot" ]; then chown -R "$(basename "$slot")" "$slot"; fi
   done
   chown conduit:conduit "$old"
   ```

   The script stops at once when `before-restore` exists. If an earlier try
   failed halfway, delete the files in `/data` that have the same names as those in
   `before-restore`, move those back, remove the empty folder, and run the script again.

   For example, with the script in `restore.sh`:

   ```bash
   docker run --rm -i --user root --entrypoint sh \
     -v conduit_data:/data -v /srv/conduit-backup:/backup:ro conduit-engine <restore.sh
   ```

   If `CONDUIT_STATE_DB` or `CONDUIT_JOURNAL_DB` name other files, use those names for the
   restored files. `harness-sessions/` goes beside the state database. A `run_as` login
   must have the same user id as before. If it does not, rename its folder below `run-as/`
   and give that folder to the new id.

5. **Look for effects that the restored database does not know about.** The kernel records
   that an [effectful station](../SPEC.md#effectful-stations-rev-1-c3--side-effects-arent-pure)
   ran, so that a resumed run does not publish or charge twice. A station that ran after
   the backup is not recorded in it. Its run would do it again. **The listener resumes
   interrupted runs by itself, so do this before you start it.** With the old files, this
   lists such effects:

   <!-- effects-query: scripts/test-container-backup.sh runs this block -->
   ```sh
   bun -e '
     const { Database } = require("bun:sqlite");
     const db = new Database("/data/conduit.sqlite");
     db.query("ATTACH ? AS old").run("/data/before-restore/conduit.sqlite");
     const rows = db.query(`SELECT COALESCE(cards.run_id, NULLIF(owner, "")) AS run, card, station, confirmed
       FROM (SELECT NULLIF(run_id, "default") AS owner, payload_json->>"$.card" AS card,
               payload_json->>"$.station" AS station, delivered_at IS NOT NULL AS confirmed
             FROM old.outbox
             WHERE (id, idempotency_key) NOT IN (SELECT id, idempotency_key FROM main.outbox)) effect
       LEFT JOIN old.cards ON cards.id = card AND COALESCE(owner, "") IN (cards.run_id, "")`).all();
     console.table(rows);'
   ```

   `confirmed` is 0 when the station started and the engine did not see it finish. An empty
   `run` means that the old database no longer had the run, because it was deleted. Versions
   before schema 21 [did not record which run acted](./installation.md#upgrading-to-schema-version-21).
   For an effect from such a version, and for one of the run `default`, every run that has a
   card with that id is listed. For a message to a channel, `card` is the channel.

   With the script in `effects.sh`, and before the listener starts:

   ```bash
   docker run --rm -i --entrypoint sh -v conduit_data:/data conduit-engine <effects.sh
   ```

   It runs as `conduit`, the user of the image. If the old files are lost, look in the
   systems your flows publish to, for everything after `started_at` of the backup.

   For each run in the list, decide what to do. `conduit run delete --run <id>` keeps the
   listener from resuming it, and you finish its work by hand. If doing it twice does no
   harm, leave the run. A run that is in the list and not in the restored database started
   after the backup. Conduit does not know it and does not resume it. There is one
   exception: an event that was accepted before the backup and launched after it is launched
   again.

6. **Start the engine.** `conduit doctor` opens the databases and migrates them if they are
   older. If a flow has a `retention` block, then check what a cleanup would remove, with the
   listener still stopped: see [run folders](#what-you-see-after-a-restore) below.
   After that, `conduit run status --run <id>` shows a run as it was at the backup. A held
   run can be answered, and a parked or interrupted one resumes. Remove `before-restore` when you no longer need it.

### What you see after a restore

- **The journal can be slightly ahead.** It was copied after the state database, so it can
  hold rows of steps that the restored cards have not reached, and of runs that the state
  database does not know. When such a step runs again, `conduit journal inspect` shows its
  spans twice. The token and cost figures of `run status` and `run usage` come from the
  journal, so they include the first time. That is what was billed. A gate rejection in those
  rows counts toward the rework cap. A reply that arrived in that moment may have to be given
  again.
- **A session can be ahead too.** A key whose station ran again after the state database was
  copied has that later conversation in the backup, and the station sends its prompt into it
  once more, as after any [interrupted call](./harness-containment.md#keyed-sessions-on-agent-sdk).
- **Events received after the backup are unknown.** A sender that delivers one again starts
  it again.
- **Run folders can be ahead.** With [`retention`](../SPEC.md#removing-old-run-folders-retention),
  the restored database can name runs whose files were removed after the backup. A later
  pass can also have filled such a folder again.
  - **Before you start the listener**, run `conduit doctor`, which brings an older database to
    this engine's schema version. Then run `conduit runs prune <flow.yaml> --dry-run` and
    read what it would remove, or take the `retention` block out of the flow. The listener
    runs a cleanup when it starts.
  - **Recent files stay for the full age limit**, unless the folders are over
    `max_size_gb`. A run's age counts from the newest modification time in its folder, so
    files that a later pass wrote are not removed because of an old row. A run whose folder is gone is skipped. A folder of a run that the database
    does not know is reported and left alone. A cleanup that the backup caught halfway is
    finished only if every file is older than its start; otherwise the run is kept as
    `folder_newer`.
  - **What can still go wrong:** the old database does not know how a later pass ended. Once
    the files are older than the limit, or the folders are over `max_size_gb`, a run that it
    calls completed can be removed even if a later pass was held or failed.
  - **`conduit resume` refuses a run whose folder is gone**, and so does the listener, which
    sends one alert and stops trying. If `keep` patterns left some files, the folder exists.
    The resume then goes ahead, and the run fails or is held at the first station that needs
    a file that was removed. Look at `conduit runs prune --dry-run` and the old database's
    `run status` before you resume an old run by hand. `conduit run delete --run <id>`
    removes one that has nothing left to continue from.
  - **A new pass** of a keyed run starts with what is in the folder. It is refused when the
    backup caught that run's cleanup halfway and the folder has newer files. Move the folder
    away, and the next pass starts with an empty one.
  - If you restore the project root too, keep the modification times (`cp -a`, `rsync -a`,
    `tar`). Otherwise every run's age starts again.
