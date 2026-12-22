# AirPlay Group

A GNOME Shell extension that groups AirPlay (RAOP) outputs under one collapsible
**AirPlay devices (N)** row at the bottom of the Quick Settings *Sound Output* menu.

```
Sound Output
  Speaker - Ryzen HD Audio Controller
  Headphones - Bose QC Ultra 2 Earbuds   ✓
  HDMI / DisplayPort 1 Output
  AirPlay devices (17)                   ▸
```

- Local outputs stay in the main list, in their normal order.
- AirPlay outputs (PipeWire sinks named `raop_sink.*`) are listed under the row,
  sorted by name. The list scrolls if it is long.
- The row is collapsed every time the menu opens. Clicking it (or Space/Return)
  expands or collapses without closing the menu.
- If the active output is an AirPlay device, the collapsed row shows a tick and
  the device name.
- Devices appearing or disappearing are regrouped automatically; the row hides
  when there are none.
- Disabling the extension restores the stock menu, no restart needed.

Tested on GNOME Shell 51 (Fedora 45, Wayland). It uses private shell internals
(`js/ui/status/volume.js`); if they change, the extension logs a warning and
leaves the menu alone.

## Install (development)

```bash
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/airplay-group@aurux.org
# Wayland: log out and back in so the shell discovers it, then:
gnome-extensions enable airplay-group@aurux.org
```

## How it works

The shell keeps owning its device rows. The extension adds a header row to the
device section, moves the AirPlay row actors into a small scroll view under it
and toggles the scroll view's visibility. `_addDevice`, `_removeDevice` and
`_setActiveDevice` on the output slider are wrapped (instance-level, via
`InjectionManager`) to regroup after the shell's own logic runs. A device is
classified by looking up its stream and checking the sink name prefix; if the
stream isn't known yet it is shown as local and rechecked when streams change.

## Testing

Use a nested shell (GNOME 49+ needs the `mutter-devkit` package):

```bash
dbus-run-session gnome-shell --devkit --wayland
```

Simulate an AirPlay device without touching real ones:

```bash
pactl load-module module-null-sink sink_name=raop_sink.test sink_properties=device.description=FakeAirPlay
pactl unload-module <id>
```

Logs: `journalctl --user -f -o cat /usr/bin/gnome-shell`

## License

MIT. See [LICENSE](LICENSE).
