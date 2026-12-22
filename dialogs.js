// The dialog drawn over every other open one. All dialogs share one stacking
// level, so the last open one in the page is on top.
function topmostDialog(document) {
  return [...document.querySelectorAll(".modal:not(.hidden)")].at(-1) || null;
}

// Makes Escape, and by default a press on the backdrop, dismiss one dialog.
// `dismiss` must take the choice that changes nothing, whichever button is the
// dialog's default. Turn `backdrop` off where a stray click would lose
// something, such as a question about unsaved changes.
export function installDialogDismissal({ document, modal, dismiss, backdrop = true }) {
  if (backdrop) {
    modal.addEventListener("pointerdown", event => {
      if (event.target === modal) dismiss();
    });
  }
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || topmostDialog(document) !== modal) return;
    event.preventDefault();
    dismiss();
  });
}
