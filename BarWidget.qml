import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Shutdown Report: why your last shutdown took so long, and what held it
// up. It stays out of the bar unless the last shutdown waited on something
// you haven't seen before, took 30 seconds or more, or didn't happen at all
// (the power was cut, or it froze). Click it for each program that held the
// shutdown up, how long it waited, what had to be force-closed, and how to
// find out why. "Got it" hides it until something new holds one up.
//
// Everything comes from the system journal; nothing leaves the machine.
// A shutdown can only be read after the next start, so it reads the ends of
// the last 10 boots once when the shell starts, and again when the card
// opens. The only file it writes is the "Got it" file, in
// $XDG_STATE_HOME/io.github.taatzone.shutdownreport/.
BarWidget {
  id: root
  moduleName: "io.github.taatzone.shutdownreport"

  readonly property string icon: "\u{F0425}"
  readonly property var formatLocale: Qt.locale(Commons.I18n.formatLocale)

  // "loading" until the first read, then "ready" or "unreadable".
  property string status: "loading"
  property bool journalReadable: true
  property bool statusDone: false
  property bool scanDone: false
  property var shutdowns: []
  property var seen: ({ boot: "", keys: [] })
  property real systemTimeout: -1
  property real userTimeout: -1
  property bool popupOpen: false

  readonly property var latest: shutdowns.length > 0 ? shutdowns[0] : null
  readonly property var earlier: shutdowns.slice(1, 8)
  readonly property var verdict: Model.alert(shutdowns, seen)

  visible: verdict.show || popupOpen
  implicitWidth: visible ? button.implicitWidth : 0
  implicitHeight: button.implicitHeight

  // Open, close or toggle the card from a key, even while the icon is hidden,
  // or press Got it:
  //   omarchy-shell io.github.taatzone.shutdownreport toggle
  //   omarchy-shell io.github.taatzone.shutdownreport gotIt
  readonly property bool opened: popupOpen
  function open() { popupOpen = true }
  function close() { popupOpen = false }
  function toggle() { popupOpen = !popupOpen }
  function reload() { root.refresh() }

  Commons.ShellIpc {
    target: "io.github.taatzone.shutdownreport"
    function open(): void { root.open() }
    function close(): void { root.close() }
    function toggle(): void { root.toggle() }
    function gotIt(): void { root.acknowledge() }
  }

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function durationText(ms) {
    var d = Model.seconds(ms)
    if (d.unit === "s") return strings.t("duration.s").arg(Commons.I18n.formatNumber(d.a, d.a % 1 !== 0 ? 1 : 0))
    return strings.t("duration.min").arg(Commons.I18n.formatNumber(d.a)).arg(Commons.I18n.formatNumber(d.b))
  }

  function whenText(ms) {
    return ms > 0 ? new Date(ms).toLocaleString(root.formatLocale, Locale.ShortFormat) : ""
  }

  function dayText(ms) {
    return ms > 0 ? new Date(ms).toLocaleDateString(root.formatLocale, Locale.ShortFormat) : ""
  }

  function fixText(c) {
    if (c.kind === "app") return strings.t("fix.app").arg(c.name)
    if (c.kind === "user") return strings.t("fix.user")
    if (c.kind === "system") return strings.t("fix.system")
    return strings.t("fix.session")
  }

  function earlierText(s) {
    if (!s.clean) return strings.t("earlier.unclean")
    if (s.culprits.length === 0) return strings.t("earlier.clean")
    var names = []
    for (var i = 0; i < s.culprits.length && i < 3; i++) names.push(s.culprits[i].kind === "app" ? s.culprits[i].name : s.culprits[i].unit.replace(/\.service$/, ""))
    return strings.t("earlier.culprits").arg(names.join(", "))
  }

  function timeoutText() {
    if (root.systemTimeout < 0) return ""
    if (root.userTimeout < 0 || root.userTimeout === root.systemTimeout) return strings.t("timeouts.system").arg(durationText(root.systemTimeout))
    return strings.t("timeouts").arg(durationText(root.systemTimeout)).arg(durationText(root.userTimeout))
  }

  function finish() {
    if (!root.statusDone || !root.scanDone) return
    root.status = root.journalReadable ? "ready" : "unreadable"
  }

  // ---- Reading. Fixed commands only: nothing is interpolated.

  // The "Got it" file, systemd's stop timeouts, and whether the journal can
  // be read at all.
  Process {
    id: statusProcess
    command: ["timeout", "-k", "1", "8", "sh", "-c",
      "f=\"${XDG_STATE_HOME:-$HOME/.local/state}/io.github.taatzone.shutdownreport/seen.json\"; " +
      "[ -f \"$f\" ] && head -c 65536 -- \"$f\"; printf '\\n%s\\n' '" + Model.SECTION + "'; " +
      "systemctl show -p DefaultTimeoutStopUSec 2>/dev/null; printf '%s\\n' '" + Model.SECTION + "'; " +
      "systemctl --user show -p DefaultTimeoutStopUSec 2>/dev/null; printf '%s\\n' '" + Model.SECTION + "'; " +
      "[ -n \"$(journalctl -q -n 1 -o cat 2>/dev/null)\" ] && echo readable"]
    stdout: StdioCollector {
      onStreamFinished: {
        var parts = Model.splitStatus(text)
        root.seen = Model.parseSeen(parts.seen)
        root.systemTimeout = Model.parseTimeout(parts.system)
        root.userTimeout = Model.parseTimeout(parts.user)
        root.journalReadable = text.indexOf("\n" + Model.SECTION + "\nreadable") >= 0
        root.statusDone = true
        root.finish()
      }
    }
  }

  // The end of each of the last 10 boots: the last 3000 matching lines of
  // each, newest boot first. The pattern is passed as $1.
  Process {
    id: scanProcess
    command: ["timeout", "-k", "1", "30", "sh", "-c",
      "i=1; while [ $i -le " + Model.BOOTS + " ]; do " +
      "journalctl -b -$i -q --no-pager -o json --output-fields=MESSAGE,UNIT,USER_UNIT -n 3000 -g \"$1\" 2>/dev/null; " +
      "printf '\\n%s\\n' '" + Model.SECTION + "'; i=$((i + 1)); done",
      "sh", Model.PATTERN]
    stdout: StdioCollector {
      onStreamFinished: {
        root.shutdowns = Model.parseShutdowns(text)
        root.scanDone = true
        root.finish()
      }
    }
  }

  function refresh() {
    root.statusDone = false
    root.scanDone = false
    if (!statusProcess.running) statusProcess.running = true
    if (!scanProcess.running) scanProcess.running = true
  }

  // ---- "Got it"
  Process {
    id: saveProcess
    command: []
    onExited: root.broadcast("reload")
  }

  function acknowledge() {
    var next = Model.acknowledge(root.shutdowns, root.seen)
    root.seen = next
    // The JSON comes from Model.seenJson: a hex boot ID and checked unit
    // names. It is passed as an argument, never spliced into the script.
    saveProcess.command = ["timeout", "-k", "1", "8", "sh", "-c",
      "d=\"${XDG_STATE_HOME:-$HOME/.local/state}/io.github.taatzone.shutdownreport\"; " +
      "mkdir -p -- \"$d\" && printf '%s\\n' \"$1\" > \"$d/seen.json.tmp\" && mv -f -- \"$d/seen.json.tmp\" \"$d/seen.json\"",
      "sh", Model.seenJson(next)]
    saveProcess.running = true
    root.popupOpen = false
  }

  Component.onCompleted: refresh()
  onPopupOpenChanged: if (popupOpen) refresh()

  // ---- Bar
  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    active: root.verdict.show
    text: root.verdict.show && root.verdict.shutdown.clean
      ? root.icon + " " + strings.t("duration.s").arg(Commons.I18n.formatNumber(Math.round(root.verdict.shutdown.duration / 1000)))
      : root.icon
    tooltipText: !root.verdict.show ? strings.t("title")
      : root.verdict.shutdown.clean ? strings.t("tooltip") : strings.t("tooltip.unclean")
    onPressed: function(mouseButton) { root.popupOpen = !root.popupOpen }
  }

  // ---- Card
  component Label: Text {
    textFormat: Text.PlainText
    color: Commons.Color.popups.text
    font.family: Style.font.family
    font.pixelSize: Style.font.body
    wrapMode: Text.Wrap
  }

  component Caption: Label {
    color: Commons.Color.muted
    font.pixelSize: Style.font.caption
  }

  component Divider: Rectangle {
    width: parent ? parent.width : 0
    height: 1
    color: Qt.rgba(Commons.Color.popups.text.r, Commons.Color.popups.text.g, Commons.Color.popups.text.b, 0.12)
  }

  component Stat: Item {
    property string label: ""
    property string value: ""
    property color labelColor: Commons.Color.muted
    property color valueColor: Commons.Color.popups.text
    property real split: 0.4
    width: parent ? parent.width : 0
    implicitHeight: Math.max(statLabel.implicitHeight, statValue.implicitHeight)
    Label {
      id: statLabel
      anchors.left: parent.left
      width: parent.width * parent.split
      wrapMode: Text.NoWrap
      elide: Text.ElideRight
      color: parent.labelColor
      text: parent.label
    }
    Label {
      id: statValue
      anchors.right: parent.right
      width: parent.width * (1 - parent.split)
      horizontalAlignment: Text.AlignRight
      color: parent.valueColor
      text: parent.value
    }
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(360))
    contentHeight: popup.fittedContentHeight(column.implicitHeight, Style.space(640))

    Flickable {
      id: flick
      anchors.fill: parent
      contentWidth: width
      contentHeight: column.implicitHeight
      // Scroll only when the card is too tall to fit, so a tap on a touchpad
      // that moves a little can't turn into a flick and swallow a click.
      interactive: contentHeight > height
      clip: true
      boundsBehavior: Flickable.StopAtBounds

      Column {
        id: column
        width: flick.width
        spacing: Style.space(10)

        Label {
          width: parent.width
          text: strings.t("title")
          font.pixelSize: Style.font.subtitle
          font.bold: true
        }

        Label {
          visible: root.status !== "ready" || !root.latest
          width: parent.width
          color: root.status === "unreadable" ? Commons.Color.warning : Commons.Color.muted
          text: root.status === "loading" ? strings.t("loading")
              : root.status === "unreadable" ? strings.t("unreadable")
              : strings.t("none")
        }

        // The last shutdown, in full.
        Column {
          visible: root.status === "ready" && !!root.latest
          width: parent.width
          spacing: Style.space(4)

          Caption { width: parent.width; text: strings.t("last") }
          Label {
            width: parent.width
            font.bold: true
            text: !root.latest ? ""
              : root.latest.clean ? strings.t("last.when").arg(root.whenText(root.latest.start)).arg(root.durationText(root.latest.duration))
              : strings.t("last.whenUnclean").arg(root.whenText(root.latest.end))
          }
          Label {
            width: parent.width
            font.pixelSize: Style.font.bodySmall
            visible: text !== ""
            color: !root.latest ? Commons.Color.muted
              : !root.latest.clean ? Commons.Color.warning
              : root.latest.culprits.length === 0 && !root.latest.slow ? Commons.Color.accent
              : Commons.Color.warning
            text: !root.latest ? ""
              : !root.latest.clean ? strings.t("unclean")
              : root.latest.culprits.length > 0 ? ""
              : root.latest.slow ? strings.t("slow").arg(root.durationText(root.latest.duration))
              : strings.t("clean")
          }
        }

        // What held it up.
        Column {
          visible: root.status === "ready" && !!root.latest && root.latest.culprits.length > 0
          width: parent.width
          spacing: Style.space(8)

          Label { width: parent.width; text: strings.t("waited"); font.bold: true }

          Repeater {
            model: root.latest ? root.latest.culprits : []
            delegate: Column {
              required property var modelData
              width: column.width
              spacing: Style.space(2)
              readonly property bool fresh: root.verdict.fresh.indexOf(modelData.key) >= 0

              Item {
                width: parent.width
                implicitHeight: Math.max(culpritName.implicitHeight, culpritWait.implicitHeight)
                Label {
                  id: culpritName
                  anchors.left: parent.left
                  width: parent.width - culpritWait.implicitWidth - Style.space(10)
                  color: parent.parent.fresh ? Commons.Color.warning : Commons.Color.popups.text
                  text: parent.parent.fresh ? strings.t("culprit.new").arg(modelData.name) : modelData.name
                }
                Label {
                  id: culpritWait
                  anchors.right: parent.right
                  wrapMode: Text.NoWrap
                  text: strings.t("culprit.wait").arg(root.durationText(modelData.wait))
                }
              }
              Caption {
                visible: modelData.killed.length > 0
                width: parent.width
                text: strings.t("culprit.killed").arg(modelData.killed.join(", "))
              }
              Caption {
                width: parent.width
                text: root.fixText(modelData)
              }
              Caption {
                visible: text !== ""
                width: parent.width
                color: Commons.Color.popups.text
                text: modelData.kind === "user" ? "journalctl --user -u " + modelData.unit + " -b -1"
                    : modelData.kind === "system" ? "journalctl -u " + modelData.unit + " -b -1" : ""
              }
            }
          }
        }

        // Earlier shutdowns, one line each.
        Column {
          visible: root.status === "ready" && root.earlier.length > 0
          width: parent.width
          spacing: Style.space(3)
          Divider {}
          Label { width: parent.width; text: strings.t("earlier"); font.bold: true }
          Repeater {
            model: root.earlier
            delegate: Stat {
              required property var modelData
              width: column.width
              split: 0.42
              label: modelData.clean ? strings.t("earlier.row").arg(root.dayText(modelData.start)).arg(root.durationText(modelData.duration)) : root.dayText(modelData.end)
              value: root.earlierText(modelData)
              valueColor: modelData.culprits.length > 0 || !modelData.clean ? Commons.Color.warning : Commons.Color.popups.text
            }
          }
        }

        Caption {
          visible: root.status === "ready" && text !== ""
          width: parent.width
          text: root.timeoutText()
        }

        Divider { visible: root.verdict.show }

        Row {
          visible: root.verdict.show
          width: parent.width
          spacing: Style.space(10)
          Button {
            id: gotIt
            text: strings.t("gotIt")
            bordered: true
            onClicked: root.acknowledge()
          }
          Caption {
            width: parent.width - gotIt.width - parent.spacing
            anchors.verticalCenter: gotIt.verticalCenter
            text: strings.t("gotIt.hint")
          }
        }

        Caption {
          visible: root.status === "ready"
          width: parent.width
          text: strings.tn("window", Model.BOOTS).arg(Commons.I18n.formatNumber(Model.BOOTS))
        }
      }
    }
  }
}
