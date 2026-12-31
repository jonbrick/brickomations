// cli/meeting-links.js — sorting Granola meetings into work / personal / nothing,
// and writing one link note per meeting. Every name here is made up.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { assert, assertEqual } = require("./helpers");
const { run } = require("../cli/meeting-links");

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const SUM = "work/cortex/meetings/summaries/2030-03/03-04";
const WORK = "work/cortex/meetings/processed/2030-03/03-04";
const PERSONAL = "personal/meetings/processed/2030-03/03-04";

function summary(title, attendees) {
  return [
    "---",
    `title: ${title}`,
    "attendees:",
    ...attendees.map((a) => `  - ${a}`),
    `transcript: "[[work/cortex/meetings/transcripts/2030-03/03-04/2030-03-04-${title}-transcript.md]]"`,
    "---",
    "### Notes",
    "",
  ].join("\n");
}

// A vault where the owner (Pat Owner) has his own personal note, one personal
// friend (Robin Friend), a registry with work people, an ignored bot, and a
// corrections row for a misheard surname.
function fixture() {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-links-"));
  write(v, "work/cortex/people/People Registry.md", [
    "## Tracked",
    "### self",
    "- **Pat Owner** | email: `pat@example.com` | relationship: self | aliases: Pat, Owner, Pat Owner",
    "### peer",
    "- **Dana Worker** | email: `dana@example.com` | relationship: peer | aliases: Dana, Dana W",
    "- **Lee Colleague** | email: `lee@example.com` | relationship: peer | aliases: Lee",
    "## Triage",
    "- **Sam Waiting** | email: _unknown_ | source: 2030-02-01",
    "## Ignored",
    "- **Scheduler Bot** | email: `bot@example.com` | reason: automated bot",
    "",
  ].join("\n"));
  write(v, "work/cortex/people/Dana Worker.md", "---\nname: Dana Worker\n---\n");
  write(v, "personal/people/Pat Owner.md", "---\nname: Pat Owner\naliases: [Pat]\n---\n");
  write(v, "personal/people/Robin Friend.md", "---\nname: Robin Friend\naliases: [Robin, Robbie Friend]\n---\n");
  write(v, "_automation/claude/corrections.md", [
    "| Heard | Correct | Context |",
    "| ----- | ------- | ------- |",
    "| Lee Colleage | Lee Colleague | misheard surname |",
    "| Robbin | Robin | one word: a transcript fix, not a name |",
    "",
  ].join("\n"));
  write(v, "work/cortex/people/_review.md", "# Review\n\n- **Old Unknown** (no email) — seen 2030-01-01\n");
  return v;
}

const read = (v, rel) => fs.readFileSync(path.join(v, rel), "utf8");
const exists = (v, rel) => fs.existsSync(path.join(v, rel));
const SINCE = "2030-03-01";

module.exports = {
  "the owner's own personal note doesn't make a work meeting personal"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Dana Worker"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.work, 1, "work");
    assertEqual(r.personal, 0, "personal");
    const note = read(v, `${WORK}/2030-03-04-Design sync-notes.md`);
    assert(note.includes('  - "[[Pat Owner]]"\n  - "[[Dana Worker]]"'), note);
    assert(note.includes('title: "Design sync"'), note);
    assert(note.includes(`summary: "[[${SUM}/2030-03-04-Design sync-notes]]"`), note);
    assert(note.includes("transcript: \"[[work/cortex/meetings/transcripts/"), note);
    assert(!exists(v, `${PERSONAL}/2030-03-04-Design sync-notes.md`), "no personal note");
  },

  "one personal attendee sends the meeting to personal"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Dinner plans-notes.md`, summary("Dinner plans", ["Pat Owner", "Robin Friend", "Dana Worker"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.personal, 1, "personal");
    assertEqual(r.work, 0, "work");
    assert(exists(v, `${PERSONAL}/2030-03-04-Dinner plans-notes.md`), "personal note");
    assert(!exists(v, `${WORK}/2030-03-04-Dinner plans-notes.md`), "no work note");
    assert(exists(v, `${SUM}/2030-03-04-Dinner plans-notes.md`), "summary stays where Granola put it");
  },

  "a full-name alias of a personal person counts"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Coffee-notes.md`, summary("Coffee", ["Pat Owner", "Robbie Friend"]));
    run({ vault: v, since: SINCE });
    assert(read(v, `${PERSONAL}/2030-03-04-Coffee-notes.md`).includes('"[[Robin Friend]]"'), "canonical name");
  },

  "a short alias never matches"() {
    const v = fixture();
    // "Robin" alone is a one-word alias of the personal friend; "Lee" of a work peer.
    write(v, `${SUM}/2030-03-04-Standup-notes.md`, summary("Standup", ["Pat Owner", "Robin", "Lee"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.work, 1, "work, not personal");
    const note = read(v, `${WORK}/2030-03-04-Standup-notes.md`);
    assert(note.includes('"[[Robin]]"') && note.includes('"[[Lee]]"'), "linked as written, not resolved");
    assert(!note.includes("Robin Friend") && !note.includes("Lee Colleague"), note);
  },

  "an owner-only meeting writes nothing"() {
    const v = fixture();
    const before = read(v, "work/cortex/people/_review.md");
    write(v, `${SUM}/2030-03-04-Chat with someone-notes.md`, summary("Chat with someone", ["Pat Owner"]));
    write(v, `${SUM}/2030-03-04-Solo-notes.md`, summary("Solo", ["Pat"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.ownerOnly, 2, "owner-only");
    assertEqual(r.written.length, 0, "written");
    assert(!exists(v, WORK) && !exists(v, PERSONAL), "no processed folders");
    assertEqual(read(v, "work/cortex/people/_review.md"), before, "_review.md untouched");
  },

  "ignored names don't count as other attendees"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Interview-notes.md`, summary("Interview", ["Pat Owner", "Scheduler Bot"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.ownerOnly, 1, "bot + owner = owner-only");
  },

  "corrections fix a misheard full name"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Review-notes.md`, summary("Review", ["Pat Owner", "Lee Colleage"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.review.length, 0, "not unknown");
    assert(read(v, `${WORK}/2030-03-04-Review-notes.md`).includes('"[[Lee Colleague]]"'), "corrected");
  },

  "nothing is written twice"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Dana Worker"]));
    write(v, `${SUM}/2030-03-04-Old meeting-notes.md`, summary("Old meeting", ["Pat Owner", "Dana Worker"]));
    write(v, `${PERSONAL}/2030-03-04-Old meeting-notes.md`, "processor's note\n"); // processed before
    run({ vault: v, since: SINCE });
    const first = read(v, `${WORK}/2030-03-04-Design sync-notes.md`);
    const r2 = run({ vault: v, since: SINCE });
    assertEqual(r2.already, 2, "both already linked");
    assertEqual(r2.written.length, 0, "second run writes nothing");
    assertEqual(read(v, `${WORK}/2030-03-04-Design sync-notes.md`), first, "unchanged");
    assertEqual(read(v, `${PERSONAL}/2030-03-04-Old meeting-notes.md`), "processor's note\n", "old note untouched");
    assert(!exists(v, `${WORK}/2030-03-04-Old meeting-notes.md`), "no work copy of an old personal note");
  },

  "unknown names go to _review.md once"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Kickoff-notes.md`, summary("Kickoff", ["Pat Owner", "Casey Newcomer", "Sam Waiting", "Old Unknown"]));
    write(v, `${SUM}/2030-03-04-Kickoff 2-notes.md`, summary("Kickoff 2", ["Pat Owner", "Casey Newcomer"]));
    const r = run({ vault: v, since: SINCE });
    assertEqual(r.review.join(","), "Casey Newcomer", "only the new name, once");
    const review = read(v, "work/cortex/people/_review.md");
    assertEqual(review.split("Casey Newcomer").length - 1, 1, "one line");
    assert(/seen 2030-03-04 in \[\[2030-03-04-Kickoff( 2)?-notes\]\] — added by meeting-links/.test(review), review);
    assert(read(v, `${WORK}/2030-03-04-Kickoff-notes.md`).includes('"[[Casey Newcomer]]"'), "still wikilinked");
  },

  "dry run writes nothing"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Casey Newcomer"]));
    const before = read(v, "work/cortex/people/_review.md");
    const r = run({ vault: v, since: SINCE, dryRun: true });
    assertEqual(r.work, 1, "counted");
    assert(!exists(v, WORK), "no note");
    assertEqual(read(v, "work/cortex/people/_review.md"), before, "no review line");
  },

  "a brief iCloud lock on read, note write and _review.md append is retried"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Kickoff-notes.md`, summary("Kickoff", ["Pat Owner", "Casey Newcomer"]));
    const locked = new Set(["read:summary", "write:note", "write:review"]);
    const lockOnce = (tag) => {
      if (!locked.delete(tag)) return;
      const e = new Error("Unknown system error -11: Unknown system error -11");
      e.errno = -11;
      e.code = "Unknown system error -11";
      throw e;
    };
    const realRead = fs.readFileSync;
    const realWrite = fs.writeFileSync;
    fs.readFileSync = function (file, ...rest) {
      if (String(file).endsWith("2030-03-04-Kickoff-notes.md") && String(file).includes("/summaries/")) lockOnce("read:summary");
      return realRead.call(this, file, ...rest);
    };
    fs.writeFileSync = function (file, ...rest) {
      if (String(file).includes("/processed/")) lockOnce("write:note");
      if (String(file).endsWith("_review.md")) lockOnce("write:review");
      return realWrite.call(this, file, ...rest);
    };
    let r;
    try {
      r = run({ vault: v, since: SINCE });
    } finally {
      fs.readFileSync = realRead;
      fs.writeFileSync = realWrite;
    }
    assertEqual(locked.size, 0, "every lock was hit");
    assertEqual(r.errors.length, 0, `errors: ${r.errors.join("; ")}`);
    assertEqual(r.work, 1, "work");
    assert(read(v, `${WORK}/2030-03-04-Kickoff-notes.md`).includes('"[[Casey Newcomer]]"'), "note written");
    assertEqual(read(v, "work/cortex/people/_review.md").split("Casey Newcomer").length - 1, 1, "one review line");
  },

  "an existing note is never overwritten, even when it appears mid-run"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Dana Worker"]));
    // Lands between the "already linked?" check and the write.
    const realWrite = fs.writeFileSync;
    fs.writeFileSync = function (file, ...rest) {
      if (String(file).includes("/processed/") && !fs.existsSync(file)) realWrite.call(this, file, "someone else's note\n");
      return realWrite.call(this, file, ...rest);
    };
    let r;
    try {
      r = run({ vault: v, since: SINCE });
    } finally {
      fs.writeFileSync = realWrite;
    }
    assertEqual(r.errors.length, 0, "no error");
    assertEqual(r.already, 1, "counted as already linked");
    assertEqual(r.work, 0, "not counted as written");
    assertEqual(read(v, `${WORK}/2030-03-04-Design sync-notes.md`), "someone else's note\n", "untouched");
  },

  "no People Registry: stops with an error and writes nothing"() {
    const v = fixture();
    fs.unlinkSync(path.join(v, "work/cortex/people/People Registry.md"));
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Dana Worker"]));
    const before = read(v, "work/cortex/people/_review.md");
    let err = null;
    try {
      run({ vault: v, since: SINCE });
    } catch (e) {
      err = e;
    }
    assert(err && /People Registry not found/.test(err.message), `error: ${err && err.message}`);
    assert(!exists(v, WORK) && !exists(v, PERSONAL), "no processed folders");
    assertEqual(read(v, "work/cortex/people/_review.md"), before, "_review.md untouched");
  },

  "a registry with no self entry: stops with an error and writes nothing"() {
    const v = fixture();
    const reg = "work/cortex/people/People Registry.md";
    write(v, reg, read(v, reg).replace("relationship: self", "relationship: peer"));
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Dana Worker"]));
    let err = null;
    try {
      run({ vault: v, since: SINCE });
    } catch (e) {
      err = e;
    }
    assert(err && /no "relationship: self" entry/.test(err.message), `error: ${err && err.message}`);
    assert(!exists(v, WORK) && !exists(v, PERSONAL), "nothing filed, as personal or otherwise");
  },

  "summaries before --since are left alone"() {
    const v = fixture();
    write(v, `${SUM}/2030-03-04-Design sync-notes.md`, summary("Design sync", ["Pat Owner", "Dana Worker"]));
    const r = run({ vault: v, since: "2030-03-05" });
    assertEqual(r.scanned, 0, "scanned");
  },
};
