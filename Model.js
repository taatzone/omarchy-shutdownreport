.pragma library

// Pure parsing for Shutdown Report, kept free of QML so the tests in tests/
// can run it under node. Every input is command output: it is bounded and
// checked, and nothing here throws on bad input.
//
// A shutdown is read from the end of a past boot's journal. It starts at
// logind's "System is rebooting." (or powering off, or halting) and ends at
// the last line the journal kept, a moment before the disks were unmounted.
// Times inside a boot use the monotonic clock, which never jumps the way the
// wall clock can at boot. A program held the shutdown up when systemd logged
// that stopping it timed out; leftovers killed at once after their program
// had stopped cost nothing and aren't counted.

var BOOTS = 10              // past boots read
var BOOT_LINES = 1500       // newest matching lines asked for, per boot
var MAX_BOOT = 400000       // bytes kept from the end of each boot, before the shell sees them
var MAX_INPUT = 4100000     // bytes of the whole scan, cut before the shell buffers it
var MAX_LINE = 65536
var MAX_NAME = 96
var SLOW = 30000            // a shutdown this long (ms) is slow even with no culprit named
var MAX_SEEN = 100
var SECTION = "--8<--"

// What journalctl is asked to match (`-g`) in each past boot.
var PATTERN = "System is (rebooting|powering down|powering off|halting)|^Stopping |^Stopped |" +
  "Deactivated successfully|timed out|with signal SIGKILL|Failed with result|Main process exited|^Unmount|Reached target"

// The scan: the end of each past boot, newest first, one SECTION after each.
// $1 is PATTERN. Only lines written by trusted senders are read, matched on
// fields journald sets itself, so other programs can't add lines that look
// like a shutdown: systemd (PID 1), systemd-logind, and this user's own
// systemd manager (the init.scope of user@UID.service). Each boot is cut to
// its last MAX_BOOT bytes (the shutdown is at the end) and the whole output
// to MAX_INPUT bytes, by tail and head, so the shell never buffers more.
var SCAN =
  "u=$(id -u); i=1; " +
  "while [ $i -le " + BOOTS + " ]; do " +
  "journalctl -b -$i -q --no-pager -o json --output-fields=MESSAGE,UNIT,USER_UNIT -n " + BOOT_LINES + " -g \"$1\" " +
  "_PID=1 + _SYSTEMD_UNIT=systemd-logind.service + " +
  "_UID=\"$u\" _SYSTEMD_UNIT=\"user@$u.service\" _SYSTEMD_USER_UNIT=init.scope 2>/dev/null | tail -c " + MAX_BOOT + "; " +
  "printf '\\n%s\\n' '" + SECTION + "'; i=$((i + 1)); " +
  "done | head -c " + MAX_INPUT

var START = /^System is (rebooting|powering down|powering off|halting)\.?$/
var FALLBACK_START = /^Stopped target (Graphical Interface|Multi-User System)\.$/

// A whole number from text, or -1.
function count(value) {
  var s = String(value === undefined || value === null ? "" : value).trim()
  if (!/^\d{1,16}$/.test(s)) return -1
  var n = Number(s)
  return n <= 9007199254740991 ? n : -1
}

function bootId(value) {
  var s = String(value === undefined || value === null ? "" : value).trim().toLowerCase().replace(/-/g, "")
  return /^[0-9a-f]{32}$/.test(s) ? s : ""
}

function unitName(value) {
  var s = typeof value === "string" ? value : ""
  return /^[A-Za-z0-9@._:\\\-]{1,200}$/.test(s) ? s : ""
}

// Text from the log, made safe to show: printable, one line, bounded.
function clean(value, max) {
  var s = typeof value === "string" ? value : ""
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim()
  return s.length > max ? s.slice(0, max - 1) + "…" : s
}

// The app an app scope belongs to: app-Hyprland-foot-7acbe1f6.scope is foot.
function appName(unit) {
  var m = /^app-(?:[A-Za-z0-9]+-)?(.+?)-[0-9a-f]{4,}\.scope$/.exec(unit)
  return m ? m[1].replace(/\\x2d/g, "-") : ""
}

// One boot's lines from `journalctl -o json`, in the order they happened:
//   [{ mono, real, boot, unit, user, message }]   (times in ms)
function parseBoot(text) {
  var lines = (typeof text === "string" ? text : "").split("\n")
  var out = []
  for (var i = 0; i < lines.length; i++) {
    var s = lines[i].trim()
    if (s.charAt(0) !== "{" || s.length > MAX_LINE) continue
    var e
    try { e = JSON.parse(s) } catch (err) { continue }
    if (!e || typeof e !== "object" || typeof e.MESSAGE !== "string") continue
    var mono = count(e.__MONOTONIC_TIMESTAMP), real = count(e.__REALTIME_TIMESTAMP)
    if (mono < 0 || real <= 0) continue
    var user = typeof e.USER_UNIT === "string"
    out.push({
      mono: mono / 1000, real: Math.floor(real / 1000), boot: bootId(e._BOOT_ID),
      unit: unitName(user ? e.USER_UNIT : e.UNIT), user: user, message: e.MESSAGE
    })
  }
  out.sort(function(a, b) { return a.mono - b.mono })
  return out
}

// What kind of thing a unit is, and its key for "Got it":
//   app: a window you had open; user: a background program of yours;
//   session: your login session; system: part of the system.
function kindOf(unit, user) {
  if (appName(unit) !== "") return "app"
  if (/^(user@\d+\.service|session-\d+\.scope)$/.test(unit)) return "session"
  return user ? "user" : "system"
}

function keyOf(unit, user) {
  var kind = kindOf(unit, user)
  return kind + ":" + (kind === "app" ? appName(unit) : unit)
}

// One past boot's shutdown, or null when the boot isn't in the log:
//   { boot, clean, start, end, duration, culprits: [...], slow }
// start and end are wall-clock ms for display; duration is from the
// monotonic clock. A culprit is
//   { key, kind, unit, name, wait, killed: [names], forced }
// where wait is how long the shutdown waited on it (ms).
function shutdown(events) {
  if (events.length === 0) return null
  var boot = events[events.length - 1].boot
  var startAt = -1
  for (var i = events.length - 1; i >= 0; i--)
    if (START.test(events[i].message)) { startAt = i; break }
  if (startAt < 0)
    for (var f = 0; f < events.length; f++)
      if (FALLBACK_START.test(events[f].message)) { startAt = f; break }
  var last = events[events.length - 1]
  if (startAt < 0) return { boot: boot, clean: false, start: last.real, end: last.real, duration: 0, culprits: [], slow: false }

  var first = events[startAt]
  var units = {}
  for (var j = startAt; j < events.length; j++) {
    var e = events[j]
    if (e.unit === "") continue
    var k = (e.user ? "u:" : "s:") + e.unit
    var u = units[k] || (units[k] = { unit: e.unit, user: e.user, stopping: -1, timedOut: -1, last: e.mono, killed: [], description: "" })
    u.last = e.mono
    var m
    if (u.stopping < 0 && (m = /^Stopping (.+)\.\.\.$/.exec(e.message))) {
      u.stopping = e.mono
      u.description = clean(m[1], MAX_NAME)
    }
    if (/timed out\. (Killing|Terminating)\.?$/.test(e.message)) u.timedOut = e.mono
    if ((m = /Killing process \d+ \((.{1,32})\) with signal SIGKILL/.exec(e.message))) {
      var name = clean(m[1], 32)
      if (name !== "" && u.killed.indexOf(name) < 0 && u.killed.length < 8) u.killed.push(name)
    }
  }

  var culprits = []
  var userCulprit = false
  for (var key in units) {
    var x = units[key]
    if (x.timedOut < 0) continue
    var kind = kindOf(x.unit, x.user)
    if (kind === "user" || kind === "app") userCulprit = true
    var from = x.stopping >= 0 ? x.stopping : first.mono
    culprits.push({
      key: keyOf(x.unit, x.user), kind: kind, unit: x.unit,
      name: kind === "app" ? appName(x.unit) : (x.description || x.unit),
      wait: Math.max(0, Math.round(x.timedOut - from)), killed: x.killed, forced: x.killed.length > 0
    })
  }
  // The user manager times out because something under it did; with that
  // something named, it says nothing new.
  if (userCulprit) culprits = culprits.filter(function(c) { return c.kind !== "session" })
  culprits.sort(function(a, b) { return b.wait - a.wait || (a.key < b.key ? -1 : 1) })

  var duration = Math.max(0, Math.round(last.mono - first.mono))
  return {
    boot: boot, clean: true, start: first.real, end: first.real + duration, duration: duration,
    culprits: culprits.slice(0, 12), slow: duration >= SLOW
  }
}

// The scan output, one section per past boot, newest first, as shutdowns
// newest first. Only the newest can be called unclean: an older boot can
// have lost its start to log rotation.
function parseShutdowns(text) {
  var raw = typeof text === "string" ? text : ""
  if (raw.length > MAX_INPUT) return []
  var parts = raw.split("\n" + SECTION + "\n")
  var out = []
  var seenBoots = {}
  for (var i = 0; i < parts.length && i < BOOTS; i++) {
    var events = parseBoot(parts[i])
    var s = shutdown(events)
    if (!s || (s.boot && seenBoots[s.boot])) continue
    if (s.boot) seenBoots[s.boot] = true
    if (!s.clean && out.length > 0) continue
    out.push(s)
  }
  return out
}

// Whether the bar shows: the newest shutdown held something up that
// "Got it" hasn't been pressed for, didn't happen at all, or was slow.
//   { show, shutdown, fresh: [keys not seen before] }
function alert(list, seen) {
  var s = list.length > 0 ? list[0] : null
  if (!s) return { show: false, shutdown: null, fresh: [] }
  var keys = seen && Array.isArray(seen.keys) ? seen.keys : []
  var sameBoot = !!seen && seen.boot !== "" && seen.boot === s.boot
  var fresh = []
  for (var i = 0; i < s.culprits.length; i++)
    if (keys.indexOf(s.culprits[i].key) < 0) fresh.push(s.culprits[i].key)
  var show = !sameBoot && (!s.clean || fresh.length > 0 || s.slow)
  return { show: show, shutdown: show ? s : null, fresh: fresh }
}

// "Got it" remembers the newest shutdown and everything that held one up.
function acknowledge(list, seen) {
  var keys = seen && Array.isArray(seen.keys) ? seen.keys.slice() : []
  for (var i = 0; i < list.length; i++)
    for (var j = 0; j < list[i].culprits.length; j++)
      if (keys.indexOf(list[i].culprits[j].key) < 0) keys.push(list[i].culprits[j].key)
  return { boot: list.length > 0 ? list[0].boot : "", keys: keys.slice(-MAX_SEEN) }
}

function validKey(k) {
  return typeof k === "string" && /^(app|user|session|system):[A-Za-z0-9@._:\\\-]{1,200}$/.test(k)
}

function parseSeen(text) {
  var raw = typeof text === "string" ? text.trim() : ""
  var none = { boot: "", keys: [] }
  if (raw === "" || raw.length > 65536) return none
  var data
  try { data = JSON.parse(raw) } catch (e) { return none }
  if (!data || typeof data !== "object") return none
  var keys = Array.isArray(data.keys) ? data.keys.filter(validKey).slice(-MAX_SEEN) : []
  return { boot: bootId(data.boot), keys: keys }
}

function seenJson(seen) {
  var keys = seen && Array.isArray(seen.keys) ? seen.keys.filter(validKey).slice(-MAX_SEEN) : []
  return JSON.stringify({ boot: bootId(seen && seen.boot), keys: keys })
}

// systemd's stop timeout, from `systemctl show -p DefaultTimeoutStopUSec`:
// "DefaultTimeoutStopUSec=1min 30s" as ms, or -1.
function parseTimeout(text) {
  var m = /DefaultTimeoutStopUSec=([0-9a-z .]{1,40})/.exec(typeof text === "string" ? text : "")
  if (!m) return -1
  var total = 0, found = false
  var re = /(\d+(?:\.\d+)?)\s*(ms|min|s|h|us)/g, p
  while ((p = re.exec(m[1]))) {
    found = true
    var n = Number(p[1])
    total += p[2] === "h" ? n * 3600000 : p[2] === "min" ? n * 60000 : p[2] === "s" ? n * 1000 : p[2] === "ms" ? n : n / 1000
  }
  return found ? Math.round(total) : -1
}

function splitStatus(text) {
  var raw = typeof text === "string" ? text : ""
  if (raw.length > 200000) raw = ""
  var parts = raw.split("\n" + SECTION + "\n")
  return { seen: parts[0] || "", system: parts.length > 1 ? parts[1] : "", user: parts.length > 2 ? parts[2] : "" }
}

// A duration in ms for display: seconds with one decimal under a minute.
function seconds(ms) {
  var s = Math.max(0, ms > 0 ? ms : 0) / 1000
  if (s < 60) return { unit: "s", a: Math.round(s * 10) / 10, b: 0 }
  var whole = Math.round(s)
  return { unit: "min", a: Math.floor(whole / 60), b: whole % 60 }
}
