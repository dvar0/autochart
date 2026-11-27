import { useEffect, useRef } from "react";

// A menu or popover that's open closes on a press outside `ref` or Escape.
export default function useDismiss(open, ref, close) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return undefined;
    const away = (event) => { if (!ref.current?.contains(event.target)) closeRef.current(); };
    const key = (event) => { if (event.key === "Escape") closeRef.current(); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open, ref]);
}
