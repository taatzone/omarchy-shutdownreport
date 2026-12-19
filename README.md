# Shutdown Report

An Omarchy bar widget that tells you why your last shutdown took so long, and what held it up. It stays out of your bar after a clean shutdown, and shows up when one needs a look.

![Shutdown Report demo](demo.gif)

When a program won't stop, Linux waits for it before turning off, then force-closes it. On most systems that's the "A stop job is running…" wait of up to a minute and a half; Omarchy cuts it to a few seconds, so it's easy to miss that it happens every time. Shutdown Report reads the end of each past boot in the system log and shows up when the last shutdown:

- **Was held up by something new**: a program that had to be force-closed, which you haven't pressed Got it for
- **Took 30 seconds or more**
- **Didn't happen at all**: the power was cut, the power button was held down, or the machine froze or crashed

Click it to see each program that made the shutdown wait, how long it waited, what had to be force-closed, and what to do: close the window first, or the command that shows that program's log. Under that are your earlier shutdowns, one line each, and how long your system waits before force-closing.

Only programs that made the shutdown wait count. Leftovers killed the moment their program stopped cost nothing and aren't listed.

**Got it** hides the icon until something new holds up a shutdown. A program you've seen before brings it back only if the shutdown was slow.

## Install

```bash
omarchy plugin add https://github.com/taatzone/omarchy-shutdownreport --enable
```

A shutdown is in the log only after the next start, so the first time you'll see your earlier ones. Press **Got it** once you've read them.

Bind a key to open the card, even while the icon is hidden:

```
omarchy-shell io.github.taatzone.shutdownreport toggle
```

or to press Got it without opening it:

```
omarchy-shell io.github.taatzone.shutdownreport gotIt
```

## What it runs

Nothing leaves your machine. When the shell starts and when the card opens, it runs fixed commands with no user input in them:

- `journalctl -b -N -o json -n 1500 -g <pattern>` for each of the last 10 boots (`-b -1` to `-b -10`), to read the end of each. It only reads lines written by systemd itself, systemd-logind and your own user's systemd, matched on fields the journal sets itself, so another program can't fake a shutdown line. Each boot is cut to its last 400 KB and the whole scan to 4.1 MB before the shell reads it. They're stopped after 30 seconds in all; on the machine it was written on they take under a second and about 1 MB.
- A short `sh` script that reads the Got it file and systemd's stop timeouts (`systemctl show -p DefaultTimeoutStopUSec`, and the same with `--user`). It's stopped after 8 seconds.

The pattern is `PATTERN` and the scan is `SCAN`, both in [Model.js](Model.js).

The one file it writes is `~/.local/state/io.github.taatzone.shutdownreport/seen.json` (under `$XDG_STATE_HOME` if you set it). It holds the last boot you pressed Got it on and the names of the programs you've seen hold a shutdown up.

The system journal is readable if your user is in the `wheel` or `systemd-journal` group, and Omarchy's default user is in `wheel`. If it can't read it, the card says so.

## How it counts

A shutdown starts at logind's "System is rebooting." (or powering off) and ends at the last line the log kept, a moment before the disks are unmounted, so the real time is a little longer. Times come from the monotonic clock, which doesn't jump when the wall clock is corrected at boot.

A program held the shutdown up when systemd logged that stopping it timed out. The wait is from when it began stopping to when it was force-closed. If your user session timed out because a program in it did, only that program is listed.

A past boot with no shutdown in the log ended without one. Only the newest is called that, since an older boot can have lost its end to log rotation.

## Tests

```bash
node tests/model.test.js
```

The tests include the ends of six real boots of a Dell Inspiron 7347 running Omarchy, one with a wall clock that jumped during boot. Five of its six shutdowns waited on a SearXNG container. The rest are made-up shutdowns: a 90-second wait, a crash, a rotated log, markup in a program's name and a junk state file. The scan itself is run against a stand-in `journalctl` to check what it asks for and that it's cut to size.

## Remove

```bash
omarchy plugin remove io.github.taatzone.shutdownreport
rm -rf ~/.local/state/io.github.taatzone.shutdownreport
```

## License

MIT
