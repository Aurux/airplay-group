// AirPlay Group: collects AirPlay (RAOP) outputs under one collapsible row
// in the Quick Settings "Sound Output" menu.
//
// Written against GNOME Shell 51 (js/ui/status/volume.js). Everything with a
// leading underscore on shell objects is private API, so every member is
// checked before use and the extension does nothing if one is missing.
//
// Approach: the shell keeps owning its device rows (they stay in
// slider._deviceItems with their signal handlers and parent menu). We only
// move the AirPlay row *actors* into a scrollable box below our header row,
// and move them back on disable.

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const LOG_PREFIX = '[airplay-group]';
const AIRPLAY_SINK_PREFIX = 'raop_sink.';
const WAIT_INTERVAL_MS = 250;
const WAIT_MAX_TRIES = 240; // 60 s
const HOOKED_METHODS = ['_addDevice', '_removeDevice', '_setActiveDevice'];

const AirPlayHeaderItem = GObject.registerClass({
    Signals: {'toggle': {}},
}, class AirPlayHeaderItem extends PopupMenu.PopupBaseMenuItem {
    _init() {
        super._init({style_class: 'airplay-group-header'});
        this.setOrnament(PopupMenu.Ornament.NONE);

        this._icon = new St.Icon({
            icon_name: 'network-wireless-symbolic',
            style_class: 'popup-menu-icon',
        });
        this.add_child(this._icon);

        const textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._subtitle = new St.Label({
            style_class: 'airplay-group-subtitle',
            visible: false,
        });
        textBox.add_child(this.label);
        textBox.add_child(this._subtitle);
        this.add_child(textBox);
        this.label_actor = this.label;
        // Same layout as PopupImageMenuItem: ornament (tick) after the label.
        this.set_child_above_sibling(this._ornamentIcon, textBox);

        this._arrow = new St.Icon({
            style_class: 'popup-menu-arrow',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._arrow);

        this.add_accessible_state(Atk.StateType.EXPANDABLE);
        this.setExpanded(false);
    }

    // setOrnament() adds 'popup-ornamented-menu-item', which trims the left
    // padding to 6px. The shell's device rows end up without it (12px), so
    // keep it off to line the header's icon up with theirs.
    _updateOrnamentStyle() {
        this.remove_style_class_name('popup-ornamented-menu-item');
    }

    // Clicks (ClickGesture) and Space/Return (key binding) both end up here.
    // Not emitting 'activate' is what keeps the menu open.
    activate(_event) {
        this.emit('toggle');
    }

    setExpanded(expanded) {
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        if (expanded) {
            this._arrow.icon_name = 'pan-down-symbolic';
            this.add_accessible_state(Atk.StateType.EXPANDED);
        } else {
            this._arrow.icon_name = rtl ? 'pan-start-symbolic' : 'pan-end-symbolic';
            this.remove_accessible_state(Atk.StateType.EXPANDED);
        }
    }

    setCount(n) {
        this.label.text = `AirPlay devices (${n})`;
    }

    setActiveName(name) {
        this._subtitle.text = name ?? '';
        this._subtitle.visible = !!name;
    }
});

/**
 * Manages the grouping for one OutputStreamSlider.
 */
class AirPlayGrouper {
    constructor(slider) {
        this._slider = slider;
        this._control = slider._control;
        this._section = slider._deviceSection;
        this._items = slider._deviceItems;

        this._expanded = false;
        this._activeId = null;
        this._airplayCount = 0;
        this._attached = false;
        this._pending = new Set(); // ids whose stream could not be resolved yet
        this._signals = [];
        this._injections = new InjectionManager();
        this._ownBefore = new Map();

        this._header = new AirPlayHeaderItem();
        this._headerToggleId = this._header.connect('toggle',
            () => this._setExpanded(!this._expanded));

        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._scrollView = new St.ScrollView({
            style_class: 'airplay-group-list',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._list,
            visible: false,
        });
    }

    // All changes to shell objects happen here; destroy() undoes any part of it.
    attach() {
        const slider = this._slider;
        this._attached = true;
        this._section.box.add_child(this._header);
        this._section.box.add_child(this._scrollView);

        this._activeId = this._findInitialActiveId();
        this._installHooks();
        this._connect(slider.menu, 'open-state-changed',
            () => this._setExpanded(false));
        this._connect(this._control, 'stream-added', () => this._recheckPending());
        this._connect(this._control, 'stream-changed', () => this._recheckPending());
        // Keep the keyboard-focused row visible inside the scroll view.
        this._connect(global.stage, 'notify::key-focus', () => {
            const focus = global.stage.get_key_focus();
            if (focus && focus.get_parent() === this._list)
                ensureActorVisibleInScrollView(this._scrollView, focus);
        });

        this._relayout();
    }

    _connect(obj, signal, handler) {
        this._signals.push([obj, obj.connect(signal, handler)]);
    }

    _installHooks() {
        const self = this;
        for (const name of HOOKED_METHODS) {
            this._ownBefore.set(name,
                Object.prototype.hasOwnProperty.call(this._slider, name));
            this._injections.overrideMethod(this._slider, name, original =>
                function (...args) {
                    const ret = original.apply(this, args);
                    try {
                        self._afterHook(name, args);
                    } catch (e) {
                        console.error(`${LOG_PREFIX} ${name} hook failed: ${e}`);
                    }
                    return ret;
                });
        }
    }

    _afterHook(name, args) {
        if (name === '_setActiveDevice') {
            this._activeId = args[0];
            this._updateHeader();
        } else {
            this._relayout();
        }
    }

    _findInitialActiveId() {
        for (const [id, item] of this._items) {
            if (item._ornament === PopupMenu.Ornament.CHECK)
                return id;
        }
        const sink = this._control.get_default_sink();
        return sink ? this._control.lookup_device_from_stream(sink)?.get_id() ?? null : null;
    }

    /**
     * @returns {boolean|null} true for AirPlay, false for local, null if the
     *   backing stream cannot be resolved yet.
     */
    _isAirPlay(id) {
        const device = this._control.lookup_output_id(id);
        if (!device)
            return null;
        const streamId = device.get_stream_id();
        if (!streamId)
            return null;
        const stream = this._control.lookup_stream_id(streamId);
        if (!stream)
            return null;
        return (stream.get_name() ?? '').startsWith(AIRPLAY_SINK_PREFIX);
    }

    _recheckPending() {
        if (this._pending.size === 0)
            return;
        for (const id of this._pending) {
            if (this._isAirPlay(id) !== null) {
                this._relayout();
                return;
            }
        }
    }

    _relayout() {
        const box = this._section.box;
        const locals = [];
        const airplay = [];

        this._pending.clear();
        for (const [id, item] of this._items) {
            const air = this._isAirPlay(id);
            if (air === null)
                this._pending.add(id);
            (air ? airplay : locals).push(item);
        }

        // Locals: keep the shell's insertion order, above the header.
        for (const item of locals) {
            if (item.get_parent() === box) {
                box.set_child_below_sibling(item, this._header);
            } else {
                item.get_parent()?.remove_child(item);
                box.insert_child_below(item, this._header);
            }
        }

        // AirPlay: sorted by name, inside the scroll view.
        airplay.sort((a, b) =>
            a.label.text.localeCompare(b.label.text, undefined, {sensitivity: 'base'}));
        for (const item of airplay) {
            if (item.get_parent() === this._list) {
                this._list.set_child_above_sibling(item, null);
            } else {
                item.get_parent()?.remove_child(item);
                this._list.add_child(item);
            }
        }

        // Header and list always last (new rows get appended after them).
        box.set_child_above_sibling(this._header, null);
        box.set_child_above_sibling(this._scrollView, null);

        this._airplayCount = airplay.length;
        this._header.setCount(airplay.length);
        this._header.visible = airplay.length > 0;
        this._updateHeader();
    }

    _setExpanded(expanded) {
        this._expanded = expanded;
        this._updateHeader();
        if (!expanded)
            this._scrollView.vadjustment.value = 0;
    }

    _updateHeader() {
        const hasAny = this._airplayCount > 0;
        this._scrollView.visible = hasAny && this._expanded;
        this._header.setExpanded(this._expanded);

        const activeItem = this._activeId != null ? this._items.get(this._activeId) : null;
        const activeIsAirPlay = !!activeItem && activeItem.get_parent() === this._list;
        this._header.setActiveName(activeIsAirPlay ? activeItem.label.text : null);
        this._header.setOrnament(activeIsAirPlay && !this._expanded
            ? PopupMenu.Ornament.CHECK
            : PopupMenu.Ornament.NONE);
    }

    destroy() {
        if (!this._attached) {
            this._destroyWidgets();
            return;
        }
        this._attached = false;
        this._injections.clear();
        // InjectionManager restores by assignment; drop the own properties we
        // created so the slider falls back to its prototype methods again.
        for (const [name, wasOwn] of this._ownBefore) {
            if (!wasOwn)
                delete this._slider[name];
        }
        this._ownBefore.clear();

        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];

        // Move every row back into the section, in the shell's own order,
        // before destroying anything that might still contain them.
        const box = this._section.box;
        for (const item of this._items.values()) {
            if (item.get_parent() === box) {
                box.set_child_above_sibling(item, null);
            } else {
                item.get_parent()?.remove_child(item);
                box.add_child(item);
            }
        }

        // Never destroy a shell row along with our list.
        this._list.remove_all_children();

        this._destroyWidgets();
        this._pending.clear();
    }

    _destroyWidgets() {
        this._header.disconnect(this._headerToggleId);
        this._list.destroy();
        this._list = null;
        this._scrollView.destroy();
        this._scrollView = null;
        this._header.destroy();
        this._header = null;
    }
}

export default class AirPlayGroupExtension extends Extension {
    enable() {
        this._grouper = null;
        this._waitId = 0;

        if (this._tryAttach())
            return;

        let tries = 0;
        this._waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAIT_INTERVAL_MS, () => {
            if (this._tryAttach() || ++tries >= WAIT_MAX_TRIES) {
                if (tries >= WAIT_MAX_TRIES && !this._grouper)
                    console.warn(`${LOG_PREFIX} sound output indicator never appeared; doing nothing`);
                this._waitId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._waitId, '[airplay-group] wait for volume indicator');
    }

    disable() {
        if (this._waitId) {
            GLib.source_remove(this._waitId);
            this._waitId = 0;
        }
        try {
            this._grouper?.destroy();
        } catch (e) {
            console.error(`${LOG_PREFIX} cleanup failed: ${e}`);
        }
        this._grouper = null;
    }

    /**
     * @returns {boolean} true when waiting should stop (attached, or gave up)
     */
    _tryAttach() {
        const volumeOutput = Main.panel?.statusArea?.quickSettings?._volumeOutput;
        if (!volumeOutput)
            return false;

        const slider = volumeOutput._output;
        const missing = [];
        if (!slider)
            missing.push('_volumeOutput._output');
        else {
            for (const m of ['_deviceSection', '_deviceItems', '_control', 'menu', ...HOOKED_METHODS]) {
                if (!slider[m])
                    missing.push(m);
            }
            if (slider._deviceSection && !slider._deviceSection.box)
                missing.push('_deviceSection.box');
            if (slider._deviceItems && !(slider._deviceItems instanceof Map))
                missing.push('_deviceItems (not a Map)');
        }
        if (missing.length) {
            console.warn(`${LOG_PREFIX} GNOME Shell internals changed (missing: ${missing.join(', ')}); doing nothing`);
            return true;
        }

        let grouper = null;
        try {
            grouper = new AirPlayGrouper(slider);
            grouper.attach();
            this._grouper = grouper;
        } catch (e) {
            console.error(`${LOG_PREFIX} failed to set up, restoring stock menu: ${e}\n${e.stack}`);
            try {
                grouper?.destroy();
            } catch {
                // Already reported above; nothing more to undo.
            }
        }
        return true;
    }
}
