// Tab stays inside an open modal dialog: past the last control it goes to the first, and back.
const CONTROLS = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'

/** Call from the dialog's keydown handler; does nothing for other keys. */
export function keepTabInside(e: KeyboardEvent, dialog: HTMLElement): void {
  if (e.key !== 'Tab' || e.defaultPrevented) return
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(CONTROLS)).filter((el) => el.tabIndex >= 0 && el.offsetParent !== null)
  const inside = controls.includes(document.activeElement as HTMLElement)
  const edge = e.shiftKey ? controls[0] : controls[controls.length - 1]
  // Also from the dialog itself, which holds the focus while every control is disabled.
  if (inside && document.activeElement !== edge) return
  e.preventDefault()
  ;(e.shiftKey ? controls[controls.length - 1] : controls[0])?.focus()
}
