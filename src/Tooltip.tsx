import { Show, createSignal, onSettled } from "solid-js";

/** Before a tooltip shows; within the grace period after one hides, the next shows at once (scanning a row of icons). */
export const TOOLTIP_DELAY_MS = 300;
const GRACE_MS = 500;
const TIP_ID = "app-tooltip";

/**
 * One tooltip for the whole app, in place of the native `title` tooltip (about a second in WebKit, not adjustable).
 * Any element with a `data-tip` attribute gets it; while shown, the element points at it with `aria-describedby`.
 * Keyboard focus on the element itself shows it at once.
 */
export function Tooltips() {
  // `x` is the anchor: the element's centre, or its left or right edge when centring would leave the window.
  const [tip, setTip] = createSignal<{ text: string; x: number; y: number; above: boolean; align: "start" | "center" | "end" } | null>(null);
  let current: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hiddenAt = 0;

  function show(el: HTMLElement) {
    const t = el.dataset.tip;
    if (!t || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    const above = r.bottom + 40 > window.innerHeight;
    const mid = r.left + r.width / 2;
    // Up to 288 px wide (max-w-72): centred unless that would cross an edge of the window.
    const align = mid < 152 ? "start" : mid > window.innerWidth - 152 ? "end" : "center";
    const x = align === "start" ? r.left : align === "end" ? r.right : mid;
    setTip({ text: t, x, y: above ? r.top - 6 : r.bottom + 6, above, align });
    el.setAttribute("aria-describedby", TIP_ID);
  }
  function hide() {
    clearTimeout(timer);
    if (tip()) hiddenAt = performance.now();
    if (current?.getAttribute("aria-describedby") === TIP_ID) current.removeAttribute("aria-describedby");
    current = null;
    setTip(null);
  }
  function enter(el: HTMLElement, now: boolean) {
    if (el === current) return;
    hide();
    current = el;
    if (now || performance.now() - hiddenAt < GRACE_MS) show(el);
    else timer = setTimeout(() => current === el && show(el), TOOLTIP_DELAY_MS);
  }
  const target = (e: Event) => (e.target as Element | null)?.closest?.<HTMLElement>("[data-tip]") ?? null;

  onSettled(() => {
    const over = (e: PointerEvent) => {
      const el = target(e);
      if (el) enter(el, false);
      else if (current) hide();
    };
    const out = (e: PointerEvent) => {
      if (current && !(e.relatedTarget instanceof Node && current.contains(e.relatedTarget))) hide();
    };
    const focus = (e: FocusEvent) => {
      const el = e.target as HTMLElement;
      // Keyboard focus on the element itself only: a click also focuses, and an editor opened inside a cell
      // must not get the cell's tip over its own error message.
      if (el.dataset?.tip && el.matches(":focus-visible")) enter(el, true);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && hide();
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("pointerdown", hide, true);
    // Enter or Space on a focused button: what it does may remove the button, which fires no focusout.
    document.addEventListener("click", hide, true);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", hide);
    document.addEventListener("keydown", key, true);
    document.addEventListener("scroll", hide, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("click", hide, true);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("scroll", hide, true);
    };
  });

  return (
    <Show when={tip()}>
      {(t) => (
        <div
          id={TIP_ID}
          role="tooltip"
          class="pointer-events-none fixed z-50 max-w-72 rounded-md border bg-popover px-2 py-1 text-xs whitespace-pre-line text-foreground shadow-md"
          style={{
            left: `${t().x}px`,
            top: `${t().y}px`,
            transform: `translate(${{ start: "0", center: "-50%", end: "-100%" }[t().align]}, ${t().above ? "-100%" : "0"})`,
          }}
        >
          {t().text}
        </div>
      )}
    </Show>
  );
}
