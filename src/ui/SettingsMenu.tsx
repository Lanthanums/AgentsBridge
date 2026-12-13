import React, { useEffect, useRef, useState } from "react";
import { insideMenuTriangle } from "./menu-aim.mjs";
import { Icon } from "./Icon";

const groups = [
  { name: "显示", icon: "clock" },
  { name: "窗口", icon: "window" },
] as const;
const commands = [
  ["floater", "悬浮条", "shrink"],
  ["dock", "悬浮球", "dock"],
  ["minimize", "最小化", "minimize"],
] as const;

export function SettingsMenu({
  threshold,
  onThreshold,
}: {
  threshold: number;
  onThreshold: (seconds: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const pending = useRef<{ id: number; target: number | null } | null>(null);
  const parents = () =>
    Array.from(
      host.current?.querySelectorAll<HTMLButtonElement>("[data-group]") ?? [],
    );

  function cancel() {
    if (pending.current) clearTimeout(pending.current.id);
    pending.current = null;
  }
  function show(index: number | null) {
    cancel();
    setActive(index);
  }
  function delay(index: number | null) {
    if (pending.current?.target === index) return;
    cancel();
    if (active === index) return;
    pending.current = {
      target: index,
      id: window.setTimeout(() => show(index), index === null ? 280 : 160),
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
    const next = row ? Number(row.dataset.group) : null;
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
  function enter(index: number) {
    show(index);
    requestAnimationFrame(() =>
      submenu.current?.querySelector<HTMLElement>("input,button")?.focus(),
    );
  }
  function keys(e: React.KeyboardEvent) {
    if (!open) return;
    const child = submenu.current?.contains(e.target as Node);
    const rows = parents();
    const index = rows.indexOf(e.target as HTMLButtonElement);
    if (e.nativeEvent.isComposing) return;
    const editing = e.target instanceof HTMLInputElement;
    if (e.key === "Escape" || (child && e.key === "ArrowRight" && !editing)) {
      if (active !== null) {
        rows[active].focus();
        show(null);
      } else {
        close();
        trigger.current?.focus();
      }
    } else if (e.key === "ArrowLeft" && index >= 0) {
      enter(index);
    } else if (
      ["ArrowUp", "ArrowDown"].includes(e.key) &&
      !editing
    ) {
      const items = child
        ? Array.from(submenu.current!.querySelectorAll("button"))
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
  function save(input: HTMLInputElement) {
    const seconds = input.valueAsNumber;
    if (Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600) {
      onThreshold(seconds);
      localStorage.setItem("ab.avatarLongSeconds", String(seconds));
    } else input.value = String(threshold);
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
          {groups.map(({ name, icon }, i) => (
            <button
              key={name}
              data-group={i}
              aria-expanded={active === i}
              onClick={(e) => (e.detail ? show(i) : enter(i))}
            >
              <Icon name="left" />
              {name}
              <Icon name={icon} />
            </button>
          ))}
          {active !== null && (
            <div
              className="submenu"
              key={active}
              ref={submenu}
              role="group"
              aria-label={groups[active].name}
            >
              {active === 0 ? (
                <label>
                  思考较久阈值（秒）
                  <input
                    type="number"
                    min={1}
                    max={3600}
                    step={1}
                    defaultValue={threshold}
                    onChange={(e) => {
                      if (
                        e.currentTarget.value &&
                        e.currentTarget.validity.valid
                      )
                        save(e.currentTarget);
                    }}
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
                      window.bridge.window(command);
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
