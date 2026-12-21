import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConfirmModal } from "../../apps/web/src/components/common/ConfirmModal";
import { useModalFocusTrap } from "../../apps/web/src/components/common/useModalFocusTrap";

function Shell() {
  const [open, setOpen] = useState<"confirm" | "options" | null>(null);
  const [nested, setNested] = useState(false);
  const options = useRef<HTMLDivElement>(null);
  const close = () => setOpen(null);
  useModalFocusTrap(open === "options", options, close, { paused: nested });

  return (
    <>
      <button onClick={() => setOpen("confirm")}>Settings</button>
      <button onClick={() => setOpen("options")}>Options</button>
      <ConfirmModal
        isOpen={open === "confirm"}
        title="Reset appearance?"
        description="Restore the default theme."
        requireTypedPhrase="RESET"
        onConfirm={close}
        onCancel={close}
      />
      {open === "options" && (
        <div role="dialog" aria-modal="true" aria-label="Appearance" ref={options} tabIndex={-1}>
          <h2>Appearance</h2>
          <button hidden>Advanced</button>
          <button>First</button>
          <input aria-label="Name" />
          <button onClick={() => setNested(true)}>Reset</button>
          <button>Last</button>
          <fieldset disabled><button>Unavailable</button></fieldset>
          <div inert><button>Loading</button></div>
          <a href="#help" tabIndex={-1}>Help</a>
        </div>
      )}
      <ConfirmModal
        isOpen={nested}
        title="Reset options?"
        description="Restore the default appearance."
        onConfirm={() => setNested(false)}
        onCancel={() => setNested(false)}
      />
    </>
  );
}

createRoot(document.querySelector("main")!).render(<Shell />);
