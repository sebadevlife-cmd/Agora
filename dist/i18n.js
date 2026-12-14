(function () {
  "use strict";
  const root = window;
  let locale = "es";
  let strings = {};
  try { locale = localStorage.getItem("agora.locale") === "en" ? "en" : "es"; } catch {}

  function fill(text, vars) {
    let out = text;
    if (vars) for (const [key, value] of Object.entries(vars)) out = out.replaceAll("{" + key + "}", String(value));
    return out;
  }

  function text(key, vars) {
    const value = strings[key];
    if (value == null) return null;
    return fill(value, vars);
  }

  function apply(scope) {
    const rootNode = scope || document;
    rootNode.querySelectorAll("[data-i18n]").forEach((node) => {
      const value = text(node.getAttribute("data-i18n"));
      if (value != null) node.textContent = value;
    });
    rootNode.querySelectorAll("[data-i18n-aria]").forEach((node) => {
      const value = text(node.getAttribute("data-i18n-aria"));
      if (value != null) node.setAttribute("aria-label", value);
    });
    rootNode.querySelectorAll("[data-i18n-placeholder]").forEach((node) => {
      const value = text(node.getAttribute("data-i18n-placeholder"));
      if (value != null) node.setAttribute("placeholder", value);
    });
    rootNode.querySelectorAll("[data-i18n-title]").forEach((node) => {
      const value = text(node.getAttribute("data-i18n-title"));
      if (value != null) node.setAttribute("title", value);
    });
    document.documentElement.lang = locale === "en" ? "en" : "es";
    document.querySelectorAll("[data-locale]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.getAttribute("data-locale") === locale));
    });
  }

  async function load(next) {
    if (next === "en" || next === "es") locale = next;
    try {
      const response = await fetch("/api/v1/ui-copy?locale=" + locale, { headers: { accept: "application/json" }, credentials: "same-origin" });
      if (response.ok) {
        const body = await response.json();
        strings = body.strings || {};
        if (body.locale === "en" || body.locale === "es") locale = body.locale;
      }
    } catch {}
    try { localStorage.setItem("agora.locale", locale); } catch {}
    apply();
    return locale;
  }

  root.AgoraI18n = { text, apply, load, get locale() { return locale; } };
})();
