import { useEffect, useRef } from "react";

export function useFormFeedbackFocus(feedback: unknown) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const message = ref.current;
    if (!feedback || !message) return;

    const focused = document.activeElement;
    const isOwnSubmit =
      focused instanceof HTMLButtonElement &&
      focused.type === "submit" &&
      focused.form === message.closest("form");
    if (focused !== document.body && !isOwnSubmit) return;

    message.focus({ preventScroll: true });
    message.scrollIntoView({ block: "center", behavior: "instant" });
  }, [feedback]);

  return ref;
}
