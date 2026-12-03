import { Show } from "solid-js";
import { Icon } from "./icons";

const core =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap outline-none " +
  // Disabled buttons still receive the pointer, so their tooltip says what they do; they only do not light up.
  "focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-default disabled:opacity-40";
const base = `${core} px-3`;
export const btn = {
  primary: `${base} bg-primary text-primary-foreground hover:bg-primary/90 disabled:hover:bg-primary`,
  outline: `${base} border bg-background hover:bg-accent disabled:hover:bg-background`,
  ghost: `${base} hover:bg-accent disabled:hover:bg-transparent`,
  icon: `${core} w-8 hover:bg-accent disabled:hover:bg-transparent aria-pressed:bg-accent aria-pressed:text-primary`,
  /** A labelled toolbar button that opens a panel; pressed while its panel is open. */
  action: `${base} border bg-background hover:bg-accent disabled:hover:bg-background aria-pressed:border-primary/60 aria-pressed:bg-primary/15 aria-pressed:text-primary`,
};

export function PanelShell(props: { title: string; onClose?: () => void; wide?: boolean; children: unknown }) {
  return (
    <aside class={["flex min-h-0 flex-col border-l bg-card", props.wide ? "w-[30rem]" : "w-96"]}>
      <div class="flex items-center justify-between border-b px-5 py-3">
        <h2 class="text-base font-semibold">{props.title}</h2>
        <Show when={props.onClose}>
          <button class="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Close panel" data-tip="Close (Esc)" onClick={() => props.onClose?.()}>
            <Icon name="x" />
          </button>
        </Show>
      </div>
      {props.children as never}
    </aside>
  );
}
