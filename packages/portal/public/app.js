// Comfort only: every page works without this file.
// - Copy buttons: <button class="copy" data-copy-target="ID" data-copied="…" hidden>
// - Confirm by typing: <input data-confirm-match="value"> enables the submit button
//   of its form only when the typed value matches; the server checks again.
// - Busy forms: on the first submit a form stays busy until the answer replaces the page
//   (see setupBusyForms).
'use strict';

(function () {
  // Longer than any portal answer can take: a request may make two worker calls one after
  // the other, each with the worker timeout of 70 s (src/worker/client.ts).
  var UNLOCK_AFTER_MS = 150000;

  function onReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  function setupCopy() {
    if (!navigator.clipboard) return;
    var buttons = document.querySelectorAll('button.copy[data-copy-target]');
    Array.prototype.forEach.call(buttons, function (button) {
      button.hidden = false;
      var original = button.textContent;
      button.addEventListener('click', function () {
        var target = document.getElementById(button.getAttribute('data-copy-target'));
        if (!target) return;
        navigator.clipboard.writeText(target.textContent.trim()).then(function () {
          button.textContent = button.getAttribute('data-copied') || original;
          setTimeout(function () { button.textContent = original; }, 2000);
        });
      });
    });
  }

  function setupConfirmTyping() {
    var inputs = document.querySelectorAll('input[data-confirm-match]');
    Array.prototype.forEach.call(inputs, function (input) {
      var form = input.form;
      if (!form) return;
      var submit = form.querySelector('button[type="submit"]');
      if (!submit) return;
      var expected = input.getAttribute('data-confirm-match').trim().toLowerCase();
      function update() {
        submit.disabled = input.value.trim().toLowerCase() !== expected;
      }
      input.addEventListener('input', update);
      update();
    });
  }

  // On the first submit the form gets aria-busy, its submit buttons aria-disabled, the pressed
  // one a spinner (class is-busy, style.css), and the status line (#busy-status, layout) says
  // "Sending …". Every further submit of that form is cancelled: a second click, Enter in a
  // field. The buttons are NOT disabled: a button disabled during the submit event is left
  // out of the form data (its name/value would not arrive), and Firefox keeps a script-set
  // disabled flag across a reload.
  // Released again when the page comes back from the back/forward cache, and after
  // UNLOCK_AFTER_MS if the page was never replaced (load stopped, an answer that is no page).
  // Never locked: a form with data-no-busy, and a form that submits into another window.
  function setupBusyForms() {
    var status = document.getElementById('busy-status');

    function submitButtons(form) {
      return Array.prototype.filter.call(form.elements, function (el) {
        return (el.tagName === 'BUTTON' || el.tagName === 'INPUT') && (el.type === 'submit' || el.type === 'image');
      });
    }

    function release(form) {
      clearTimeout(form.busyTimer);
      form.removeAttribute('aria-busy');
      submitButtons(form).forEach(function (b) {
        b.removeAttribute('aria-disabled');
        b.classList.remove('is-busy');
      });
      if (status && !document.querySelector('form[aria-busy="true"]')) status.textContent = '';
    }

    function lock(form, pressed) {
      form.setAttribute('aria-busy', 'true');
      submitButtons(form).forEach(function (b) { b.setAttribute('aria-disabled', 'true'); });
      if (pressed) pressed.classList.add('is-busy');
      if (status) status.textContent = status.getAttribute('data-busy-text') || '';
      form.busyTimer = setTimeout(function () { release(form); }, UNLOCK_AFTER_MS);
    }

    document.addEventListener('submit', function (event) {
      var form = event.target;
      if (!(form instanceof HTMLFormElement) || form.hasAttribute('data-no-busy')) return;
      var pressed = event.submitter || submitButtons(form)[0] || null;
      var target = (pressed && pressed.getAttribute('formtarget')) || form.getAttribute('target');
      if (target && target !== '_self') return;
      if (form.getAttribute('aria-busy') === 'true') {
        event.preventDefault();
        return;
      }
      if (!event.defaultPrevented) lock(form, pressed);
    });

    // A fresh load starts with fresh forms; only a page restored from the cache needs this.
    window.addEventListener('pageshow', function (event) {
      if (!event.persisted) return;
      Array.prototype.forEach.call(document.querySelectorAll('form[aria-busy="true"]'), release);
    });
  }

  onReady(function () {
    setupCopy();
    setupConfirmTyping();
    setupBusyForms();
  });
})();
