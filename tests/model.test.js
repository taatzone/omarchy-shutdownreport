// Run with: node tests/model.test.js
const fs = require("fs")
const os = require("os")
const { execFileSync } = require("child_process")
const path = require("path")
const assert = require("assert")

const source = fs.readFileSync(path.join(__dirname, "..", "Model.js"), "utf8").replace(/^\.pragma library\s*/, "")
const M = new Function(source + "\nreturn { clean, appName, kindOf, keyOf, parseBoot, shutdown, parseShutdowns, alert, acknowledge, parseSeen, seenJson, parseTimeout, splitStatus, seconds, PATTERN, SECTION, SLOW, BOOTS, SCAN, MAX_BOOT, MAX_INPUT }")()

let passed = 0
function test(name, fn) {
  try { fn(); passed++ } catch (e) { console.error("FAIL " + name + "\n  " + e.message); process.exitCode = 1 }
}

// The ends of six real boots of a Dell Inspiron 7347 running Omarchy, newest
// first (boot IDs replaced, the user name and USB labels taken out). Five of
// the six shutdowns waited on a podman container (SearXNG); older ones also
// on open terminals, the input method and upower.
const REAL = fs.readFileSync(path.join(__dirname, "fixtures", "real-shutdowns.txt"), "utf8")

const B1 = "a".repeat(32), B2 = "b".repeat(32), B3 = "c".repeat(32)
const T0 = Date.parse("2026-12-20T20:00:00Z")

// A journal line: at `s` seconds into the shutdown (monotonic), with the
// wall clock optionally off by `skew` ms.
function line(message, s, opts) {
  const o = opts || {}
  const mono = Math.round((1000 + s) * 1e6)
  const e = { MESSAGE: message, _BOOT_ID: o.boot || B1, __MONOTONIC_TIMESTAMP: String(mono), __REALTIME_TIMESTAMP: String((T0 + Math.round(s * 1000) + (o.skew || 0)) * 1000) }
  if (o.unit) e.UNIT = o.unit
  if (o.user) e.USER_UNIT = o.user
  return JSON.stringify(e)
}
function boots(...sections) { return sections.join("\n" + M.SECTION + "\n") }

// A shutdown where a terminal and a background service hold things up.
function stuck(boot) {
  const o = { boot }
  return [
    line("System is powering down.", 0, o),
    line("Stopping foot...", 0.2, { ...o, user: "app-Hyprland-foot-1a2b3c4d.scope" }),
    line("Stopping My sync daemon...", 0.3, { ...o, user: "mysync.service" }),
    line("app-Hyprland-foot-1a2b3c4d.scope: Stopping timed out. Killing.", 2.2, { ...o, user: "app-Hyprland-foot-1a2b3c4d.scope" }),
    line("app-Hyprland-foot-1a2b3c4d.scope: Killing process 42 (vim) with signal SIGKILL.", 2.2, { ...o, user: "app-Hyprland-foot-1a2b3c4d.scope" }),
    line("mysync.service: State 'stop-sigterm' timed out. Killing.", 90.3, { ...o, user: "mysync.service" }),
    line("mysync.service: Killing process 77 (mysyncd) with signal SIGKILL.", 90.3, { ...o, user: "mysync.service" }),
    line("user@1000.service: State 'stop-sigterm' timed out. Killing.", 91, { ...o, unit: "user@1000.service" }),
    line("Unmounting /home...", 92, o),
  ].join("\n")
}

// ---- pieces

test("app scopes are named after their app", () => {
  assert.strictEqual(M.appName("app-Hyprland-foot-7acbe1f6.scope"), "foot")
  assert.strictEqual(M.appName("app-Hyprland-com.google.Chrome-9526.scope"), "com.google.Chrome")
  assert.strictEqual(M.appName("app-Hyprland-org.gnome.Nautilus-2f9a1c0e.scope"), "org.gnome.Nautilus")
  assert.strictEqual(M.appName("searxng.service"), "")
  assert.strictEqual(M.keyOf("app-Hyprland-foot-7acbe1f6.scope", true), "app:foot")
  assert.strictEqual(M.keyOf("searxng.service", true), "user:searxng.service")
  assert.strictEqual(M.keyOf("upower.service", false), "system:upower.service")
  assert.strictEqual(M.keyOf("user@1000.service", false), "session:user@1000.service")
})

test("journalctl's pattern finds every line the parser uses", () => {
  const re = new RegExp(M.PATTERN)
  for (const s of ["System is rebooting.", "System is powering down.", "Stopping foot...", "Stopped foot.",
    "searxng.service: Stopping timed out. Terminating.", "upower.service: State 'stop-sigterm' timed out. Killing.",
    "upower.service: Killing process 1553 (upowerd) with signal SIGKILL.", "Unmounting /home..."])
    assert.ok(re.test(s), s)
})

test("timeouts from systemctl", () => {
  assert.strictEqual(M.parseTimeout("DefaultTimeoutStopUSec=5s\n"), 5000)
  assert.strictEqual(M.parseTimeout("DefaultTimeoutStopUSec=1min 30s"), 90000)
  assert.strictEqual(M.parseTimeout("DefaultTimeoutStopUSec=100ms"), 100)
  assert.strictEqual(M.parseTimeout("DefaultTimeoutStopUSec=infinity"), -1)
  assert.strictEqual(M.parseTimeout(""), -1)
})

test("log text is cleaned for display", () => {
  assert.strictEqual(M.clean("a\u0000b‮c\nd", 40), "a b c d")
  assert.strictEqual(M.clean("x".repeat(200), 10), "x".repeat(9) + "…")
})

// ---- the real machine

test("real log: six clean shutdowns, newest first", () => {
  const list = M.parseShutdowns(REAL)
  assert.strictEqual(list.length, 6)
  assert.ok(list.every(s => s.clean))
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].start > list[i].start)
  assert.deepStrictEqual(list.map(s => Math.round(s.duration / 100) / 10), [12.1, 5.9, 15.3, 10.3, 12.1, 8.4])
})

test("real log: SearXNG held up five of the six", () => {
  const list = M.parseShutdowns(REAL)
  assert.deepStrictEqual(list.map(s => s.culprits.some(c => c.key === "user:searxng.service")), [true, true, true, true, true, false])
  const c = list[0].culprits[0]
  assert.strictEqual(c.name, "SearXNG private search engine")
  assert.strictEqual(c.kind, "user")
  assert.ok(c.wait > 4000 && c.wait < 4500)
  assert.deepStrictEqual(c.killed, ["conmon", "catatonit", "passt.avx2", "podman"])
})

test("real log: the older ones name the terminal, the input method and upower", () => {
  const s = M.parseShutdowns(REAL)[5]
  assert.deepStrictEqual(s.culprits.map(c => c.key), ["system:upower.service", "app:foot", "user:omarchy-fcitx5.service"])
  assert.deepStrictEqual(s.culprits[1].killed, ["foot", "agy"])
})

test("real log: leftovers killed at once aren't culprits, nor is the user manager", () => {
  for (const s of M.parseShutdowns(REAL))
    for (const c of s.culprits) {
      assert.notStrictEqual(c.unit, "at-spi-dbus-bus.service")
      assert.notStrictEqual(c.unit, "wayland-wm@hyprland.desktop.service")
      assert.notStrictEqual(c.kind, "session")
    }
})

test("real log: the icon shows until Got it, then stays away for the same culprits", () => {
  const list = M.parseShutdowns(REAL)
  const a = M.alert(list, M.parseSeen(""))
  assert.strictEqual(a.show, true)
  assert.deepStrictEqual(a.fresh, ["user:searxng.service"])
  const seen = M.parseSeen(M.seenJson(M.acknowledge(list, M.parseSeen(""))))
  assert.strictEqual(M.alert(list, seen).show, false)
  assert.ok(seen.keys.includes("app:foot") && seen.keys.includes("system:upower.service"))
})

// ---- made-up shutdowns

test("a stuck terminal and service: waits measured from when each began stopping", () => {
  const [s] = M.parseShutdowns(stuck(B1))
  assert.strictEqual(s.clean, true)
  assert.strictEqual(s.duration, 92000)
  assert.strictEqual(s.slow, true)
  assert.deepStrictEqual(s.culprits.map(c => [c.key, c.wait, c.killed.join()]), [
    ["user:mysync.service", 90000, "mysyncd"],
    ["app:foot", 2000, "vim"],
  ])
  assert.strictEqual(s.culprits[0].name, "My sync daemon")
})

test("a new culprit brings the icon back after Got it; a known one doesn't", () => {
  const known = M.parseShutdowns(stuck(B2))
  const seen = M.acknowledge(known, { boot: "", keys: [] })
  const next = M.parseShutdowns(stuck(B1))
  // Same culprits on a later boot, but 92 s is slow, so it still shows.
  assert.strictEqual(M.alert(next, seen).show, true)
  assert.deepStrictEqual(M.alert(next, seen).fresh, [])
  const quick = [line("System is rebooting.", 0), line("Stopping foot...", 0.1, { user: "app-Hyprland-foot-1a2b3c4d.scope" }),
    line("app-Hyprland-foot-1a2b3c4d.scope: Stopping timed out. Killing.", 2.1, { user: "app-Hyprland-foot-1a2b3c4d.scope" }), line("Unmounting /home...", 3)].join("\n")
  assert.strictEqual(M.alert(M.parseShutdowns(quick), seen).show, false, "foot is known and it was quick")
  const other = quick.replace(/foot/g, "kitty")
  assert.deepStrictEqual(M.alert(M.parseShutdowns(other), seen).fresh, ["app:kitty"])
})

test("Got it on this boot hides even a slow one", () => {
  const list = M.parseShutdowns(stuck(B1))
  assert.strictEqual(M.alert(list, M.acknowledge(list, null)).show, false)
})

test("a session that ended without a shutdown", () => {
  const crashed = [line("Stopped foot.", 0, { boot: B1 }), line("snapperd.service: Deactivated successfully.", 50, { boot: B1, unit: "snapperd.service" })].join("\n")
  const list = M.parseShutdowns(boots(crashed, stuck(B2)))
  assert.strictEqual(list.length, 2)
  assert.strictEqual(list[0].clean, false)
  assert.strictEqual(list[0].end, T0 + 50000)
  assert.strictEqual(M.alert(list, null).show, true)
  assert.strictEqual(M.alert(list, M.acknowledge(list, null)).show, false)
})

test("only the newest boot can be called unclean", () => {
  const rotated = [line("Stopped foot.", 0, { boot: B2 })].join("\n")
  const list = M.parseShutdowns(boots(stuck(B1), rotated))
  assert.strictEqual(list.length, 1)
})

test("a clean, quick shutdown shows nothing", () => {
  const ok = [line("System is powering down.", 0), line("Stopping foot...", 0.1, { user: "app-Hyprland-foot-1a2b3c4d.scope" }), line("Stopped foot.", 0.3, { user: "app-Hyprland-foot-1a2b3c4d.scope" }), line("Unmounting /home...", 2)].join("\n")
  const [s] = M.parseShutdowns(ok)
  assert.deepStrictEqual(s.culprits, [])
  assert.strictEqual(M.alert([s], null).show, false)
})

test("the wall clock jumping doesn't change durations", () => {
  const jumpy = [line("System is rebooting.", 0, { skew: 0 }), line("Unmounting /home...", 8, { skew: -3 * 3600 * 1000 })].join("\n")
  const [s] = M.parseShutdowns(jumpy)
  assert.strictEqual(s.duration, 8000)
  assert.strictEqual(s.end - s.start, 8000)
})

test("lines out of order are put in order", () => {
  const lines = stuck(B1).split("\n").reverse().join("\n")
  assert.strictEqual(M.parseShutdowns(lines)[0].duration, 92000)
})

test("a user manager timeout counts when nothing under it is named", () => {
  const only = [line("System is rebooting.", 0), line("user@1000.service: State 'stop-sigterm' timed out. Killing.", 5, { unit: "user@1000.service" }), line("Unmounting /home...", 6)].join("\n")
  const [s] = M.parseShutdowns(only)
  assert.deepStrictEqual(s.culprits.map(c => c.key), ["session:user@1000.service"])
})

test("markup and control characters in a description stay plain", () => {
  const evil = [line("System is rebooting.", 0), line('Stopping <img src="https://x.invalid/t">‮evil...', 0.1, { user: "evil.service" }),
    line("evil.service: State 'stop-sigterm' timed out. Killing.", 5, { user: "evil.service" }), line("Unmounting /home...", 6)].join("\n")
  const c = M.parseShutdowns(evil)[0].culprits[0]
  assert.strictEqual(c.name, '<img src="https://x.invalid/t"> evil')   // shown as plain text by the card
  assert.ok(!/[‮\u0000-\u001f]/.test(c.name))
})

test("bad unit names are ignored", () => {
  const bad = [line("System is rebooting.", 0), line("x: State 'stop-sigterm' timed out. Killing.", 5, { user: "bad unit;rm -rf" }), line("Unmounting /home...", 6)].join("\n")
  assert.deepStrictEqual(M.parseShutdowns(bad)[0].culprits, [])
})

// ---- bad input and state

test("junk input gives nothing and never throws", () => {
  for (const t of ["", "nope", "{", boots("", ""), "x".repeat(9000000), JSON.stringify({ MESSAGE: "System is rebooting." })])
    assert.deepStrictEqual(M.parseShutdowns(t), [], t.slice(0, 20))
  assert.deepStrictEqual(M.alert([], null), { show: false, shutdown: null, fresh: [] })
})

// SCAN run by sh against a stand-in journalctl, which logs its arguments and
// prints `lines` JSON lines of `size` bytes for every boot.
function runScan(lines, size) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdownreport-"))
  const log = path.join(dir, "args")
  const pad = "x".repeat(Math.max(0, size - 120))
  fs.writeFileSync(path.join(dir, "journalctl"),
    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> " + JSON.stringify(log) + "\n" +
    "n=0; while [ $n -lt " + lines + " ]; do printf '{\"MESSAGE\":\"Stopping %s.%s\",\"__MONOTONIC_TIMESTAMP\":\"1\",\"__REALTIME_TIMESTAMP\":\"1\"}\\n' $n " + JSON.stringify(pad) + "; n=$((n + 1)); done\n",
    { mode: 0o755 })
  try {
    const out = execFileSync("sh", ["-c", M.SCAN, "sh", M.PATTERN],
      { env: { PATH: dir + ":" + process.env.PATH }, maxBuffer: 64 * 1024 * 1024 }).toString()
    return { out, args: fs.readFileSync(log, "utf8").trim().split("\n") }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test("the scan reads only systemd, logind and this user's systemd", () => {
  const { args } = runScan(1, 200)
  assert.strictEqual(args.length, M.BOOTS)
  const uid = String(os.userInfo().uid)
  args.forEach((a, i) => {
    assert.ok(a.startsWith("-b -" + (i + 1) + " "), a)
    assert.ok(a.includes(" -g " + M.PATTERN + " "), a)
    assert.ok(a.endsWith(" _PID=1 + _SYSTEMD_UNIT=systemd-logind.service + _UID=" + uid +
      " _SYSTEMD_UNIT=user@" + uid + ".service _SYSTEMD_USER_UNIT=init.scope"), a)
  })
})

test("the scan is cut to size before the shell sees it, keeping each boot's end", () => {
  // 3000 lines of 1000 bytes a boot: 3 MB each, 30 MB in all
  const { out } = runScan(3000, 1000)
  assert.ok(Buffer.byteLength(out) <= M.MAX_INPUT, "whole scan " + Buffer.byteLength(out))
  const parts = out.split("\n" + M.SECTION + "\n")
  for (const p of parts.slice(0, -1)) {
    assert.ok(Buffer.byteLength(p) <= M.MAX_BOOT + 1, "one boot " + Buffer.byteLength(p))
    assert.ok(p.includes("Stopping 2999."), "the end of the boot is kept")
    assert.ok(!p.includes("Stopping 0."), "the start of the boot is dropped")
  }
  assert.ok(parts.length >= M.BOOTS, "every boot has its section")
  // the line cut in half by tail is skipped, and nothing throws
  assert.doesNotThrow(() => M.parseShutdowns(out))
})

test("the seen file reads back, and rejects junk", () => {
  const s = { boot: B1, keys: ["app:foot", "user:searxng.service"] }
  assert.deepStrictEqual(M.parseSeen(M.seenJson(s)), s)
  for (const j of ["", "null", "[]", "{", '{"boot":"zz","keys":"x"}', "x".repeat(70000)])
    assert.deepStrictEqual(M.parseSeen(j), { boot: "", keys: [] })
  assert.deepStrictEqual(M.parseSeen('{"boot":"' + B1 + '","keys":["app:foot","evil; rm",5,"nope:x"]}').keys, ["app:foot"])
  const many = { boot: B1, keys: Array.from({ length: 150 }, (_, i) => "app:a" + i) }
  assert.strictEqual(M.parseSeen(M.seenJson(many)).keys.length, 100)
})

test("the status output splits into its parts", () => {
  const p = M.splitStatus(['{"boot":"","keys":[]}', M.SECTION, "DefaultTimeoutStopUSec=5s", M.SECTION, "DefaultTimeoutStopUSec=2s"].join("\n"))
  assert.strictEqual(M.parseTimeout(p.system), 5000)
  assert.strictEqual(M.parseTimeout(p.user), 2000)
})

test("durations", () => {
  assert.deepStrictEqual(M.seconds(12149), { unit: "s", a: 12.1, b: 0 })
  assert.deepStrictEqual(M.seconds(92000), { unit: "min", a: 1, b: 32 })
  assert.deepStrictEqual(M.seconds(-5), { unit: "s", a: 0, b: 0 })
})

console.log(passed + " tests passed")
