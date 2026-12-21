import React, { useId, useRef } from "react";
import { useStrictOffline } from "../lib/offline";
import { useModalFocusTrap } from "../components/common/useModalFocusTrap";
import { GuideBookView } from "./GuideBookView";

export interface GuideBookModalProps {
  isOpen: boolean;
  theme: "dark" | "light";
  initialChapterId?: string | null;
  onToggleTheme?: () => void;
  onClose: () => void;
}

export const GuideBookModal: React.FC<GuideBookModalProps> = ({
  isOpen,
  theme,
  initialChapterId,
  onToggleTheme,
  onClose,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const labelId = useId();
  const offline = useStrictOffline();

  useModalFocusTrap(isOpen, containerRef, onClose);

  if (!isOpen) return null;

  return (
    <div
      className="pg-modal-backdrop fixed inset-0 z-[74] flex items-center justify-center p-3 sm:p-5 bg-black/65 backdrop-blur-xs cg-backdrop-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        tabIndex={-1}
        className={`pg-modal-shell w-full max-w-[1260px] h-[90vh] rounded-2xl border shadow-2xl overflow-hidden cg-modal-in ${
          theme === "dark"
            ? "border-white/[0.14] bg-[#0b0d12]"
            : "border-slate-300 bg-[#f6f5fb]"
        }`}
      >
        <span id={labelId} className="sr-only">
          pStash User Guide Book
        </span>
        <GuideBookView
          mode="modal"
          theme={theme}
          initialChapterId={initialChapterId}
          onToggleTheme={onToggleTheme}
          onClose={onClose}
          offline={offline}
          assetBase="./guide/"
          iconSrc="./favicon.svg"
        />
      </div>
    </div>
  );
};
