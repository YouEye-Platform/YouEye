/**
 * YouEye ID's own pages (sign-in, consent) are plain HTML forms. After a press the page stays on screen until the
 * next page answers, and an app's first sign-in can keep it there for a while. This inline script makes
 * such a form answer once: the first submit disables every submit button, shows the pressed button's
 * `data-pending-text` and the form's `.pending` status line (when the button has a pending text), and every later
 * submit is cancelled. A disabled button is left out of the form data, so the pressed button's name and value travel
 * in a hidden field. Back on the page from the back/forward cache, the form works again.
 *
 * The pressed button is `event.submitter`, or, on browsers without it (Safari/iOS < 15.4, Chrome < 81, Firefox < 75),
 * the button last clicked (a click, or the Enter key's implicit click on the default button, comes before the
 * submit). When neither names a button the buttons stay enabled, so the browser still sends whichever was pressed:
 * a Continue must never arrive without its `decision`.
 */
export function submitOnceScript(formId: string): string {
  return `(() => {
  const form = document.getElementById(${JSON.stringify(formId)});
  if (!form) return;
  const buttons = Array.from(form.querySelectorAll('button[type=submit]'));
  const status = form.querySelector('.pending');
  let sent = false;
  let clicked = null;
  for (const button of buttons) {
    button.dataset.idleText = button.textContent;
    button.addEventListener('click', () => { if (!sent) clicked = button; });
  }
  form.addEventListener('submit', (event) => {
    if (sent) { event.preventDefault(); return; }
    sent = true;
    const pressed = event.submitter || clicked;
    clicked = null;
    if (!pressed) return;
    if (pressed.name) {
      const choice = document.createElement('input');
      choice.type = 'hidden';
      choice.name = pressed.name;
      choice.value = pressed.value;
      choice.dataset.choice = '';
      form.appendChild(choice);
    }
    for (const button of buttons) button.disabled = true;
    if (pressed.dataset.pendingText) {
      pressed.textContent = pressed.dataset.pendingText;
      if (status) status.hidden = false;
    }
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    sent = false;
    clicked = null;
    for (const choice of form.querySelectorAll('input[data-choice]')) choice.remove();
    for (const button of buttons) { button.disabled = false; button.textContent = button.dataset.idleText; }
    if (status) status.hidden = true;
  });
})();`;
}
