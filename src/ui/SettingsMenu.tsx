import React, { useEffect, useRef, useState } from "react";
import type { DesktopBridge } from "../desktop/renderer-api";
import type { Point } from "./presentation";
import { insideMenuTriangle } from "./menu-aim.ts";
import { Icon } from "./Icon";

const thresholdKey = "ab.avatarLongSeconds";
const thresholdRange = { min: 1, max: 3600, step: 1 } as const;

export function useThinkingThreshold() {
  const [seconds, setSeconds] = useState(() => {
    const saved = Number(localStorage.getItem(thresholdKey));
    // Retain in-range legacy values. The editor accepts whole seconds only.
    return saved >= thresholdRange.min && saved <= thresholdRange.max ? saved : 60;
  });
  function save(next: number) {
    setSeconds(next);
    localStorage.setItem(thresholdKey, String(next));
  }
  return { threshold: seconds, onThreshold: save };
}

const groups = [
  { id: "display", name: "显示", icon: "clock" },
  { id: "window", name: "窗口", icon: "window" },
] as const;
type Group = (typeof groups)[number];

function groupOf(row: HTMLElement | null) {
  return row ? groups[Number(row.dataset.group)] ?? null : null;
}

const commands = [
  ["floater", "悬浮条", "shrink"],
  ["dock", "悬浮球", "dock"],
  ["minimize", "最小化", "minimize"],
] as const;

export function SettingsMenu({
  threshold,
  onThreshold,
  onWindow,
}: ReturnType<typeof useThinkingThreshold> & { onWindow: DesktopBridge["window"] }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<Group | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const origin = useRef<Point | null>(null);
  const pending = useRef<{ id: number; target: Group | null } | null>(null);
  const parents = () =>
    Array.from(
      host.current?.querySelectorAll<HTMLButtonElement>("[data-group]") ?? [],
    );

  function cancel() {
    if (pending.current) clearTimeout(pending.current.id);
    pending.current = null;
  }
  function show(group: Group | null) {
    cancel();
    setActive(group);
  }
  function delay(group: Group | null) {
    if (pending.current?.target === group) return;
    cancel();
    if (active === group) return;
    pending.current = {
      target: group,
      id: window.setTimeout(() => show(group), group === null ? 280 : 160),
    };
  }
  function close() {
    show(null);
    setOpen(false);
    origin.current = null;
  }
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!host.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    window.addEventListener("blur", close);
    return () => {
      cancel();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  function aim(event: React.PointerEvent) {
    if (event.pointerType !== "mouse") return;
    const element = event.target as Element;
    const point = { x: event.clientX, y: event.clientY };
    if (submenu.current?.contains(element)) {
      origin.current = null;
      cancel();
      return;
    }
    const row = element.closest<HTMLElement>("[data-group]");
    const next = groupOf(row);
    if (
      active !== null &&
      next !== active &&
      origin.current &&
      submenu.current &&
      insideMenuTriangle(
        origin.current,
        point,
        submenu.current.getBoundingClientRect(),
      )
    ) {
      cancel();
      return;
    }
    origin.current = row ? point : null;
    delay(next);
  }
  function enter(group: Group) {
    show(group);
    requestAnimationFrame(() =>
      submenu.current?.querySelector<HTMLElement>("input,button")?.focus(),
    );
  }
  function keys(e: React.KeyboardEvent) {
    if (!open) return;
    if (e.nativeEvent.isComposing) return;
    const child = submenu.current?.contains(e.target as Node) ? submenu.current : null;
    const rows = parents();
    const group = e.target instanceof HTMLButtonElement ? groupOf(e.target) : null;
    const editing = e.target instanceof HTMLInputElement;
    if (e.key === "Escape" || (child && e.key === "ArrowRight" && !editing)) {
      if (active !== null) {
        (rows.find((row) => groupOf(row) === active) ?? trigger.current)?.focus();
        show(null);
      } else {
        close();
        trigger.current?.focus();
      }
    } else if (e.key === "ArrowLeft" && group) {
      enter(group);
    } else if (
      ["ArrowUp", "ArrowDown"].includes(e.key) &&
      !editing
    ) {
      const items = child
        ? Array.from(child.querySelectorAll("button"))
        : rows;
      const current = items.indexOf(e.target as HTMLButtonElement);
      const next =
        current < 0
          ? 0
          : (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
            items.length;
      if (!child) show(null);
      items[next]?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function save(input: HTMLInputElement, editing = false) {
    const seconds = input.valueAsNumber;
    if (input.validity.valid && Number.isInteger(seconds)) onThreshold(seconds);
    else if (!editing) input.value = String(threshold);
  }

  return (
    <div className="preferences" ref={host} onKeyDown={keys}>
      <button
        className="icon-button settings-toggle"
        ref={trigger}
        title="设置"
        aria-label="设置"
        aria-expanded={open}
        aria-controls="display-settings"
        onClick={(e) => {
          if (open) return close();
          setOpen(true);
          if (!e.detail) requestAnimationFrame(() => parents()[0]?.focus());
        }}
      >
        <Icon name="settings" />
      </button>
      {open && (
        <div
          className="menu"
          id="display-settings"
          role="group"
          aria-label="设置"
          onPointerMove={aim}
          onPointerLeave={() => {
            if (!submenu.current?.contains(document.activeElement)) delay(null);
          }}
        >
          {groups.map((group, i) => (
            <button
              key={group.id}
              data-group={i}
              aria-expanded={active === group}
              onClick={(e) => (e.detail ? show(group) : enter(group))}
            >
              <Icon name="left" />
              {group.name}
              <Icon name={group.icon} />
            </button>
          ))}
          {active !== null && (
            <div
              className="submenu"
              key={active.id}
              ref={submenu}
              role="group"
              aria-label={active.name}
            >
              {active.id === "display" ? (
                <label>
                  思考较久阈值（秒）
                  <input
                    type="number"
                    {...thresholdRange}
                    defaultValue={threshold}
                    onChange={(e) => save(e.currentTarget, true)}
                    onBlur={(e) => save(e.currentTarget)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        save(e.currentTarget);
                        close();
                        trigger.current?.focus();
                      }
                    }}
                  />
                </label>
              ) : (
                commands.map(([command, label, icon]) => (
                  <button
                    key={command}
                    onClick={() => {
                      close();
                      onWindow(command);
                    }}
                  >
                    <Icon name={icon} />
                    {label}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
