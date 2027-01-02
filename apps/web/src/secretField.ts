// A box for a key or a password that the browser must not offer to save or fill in. Browsers ignore
// autocomplete="off" on password boxes, so it is a text box drawn as dots, where the browser can do that.
const dots = typeof CSS !== "undefined" && CSS.supports("-webkit-text-security", "disc");

export const SECRET_FIELD = {
  type: dots ? "text" : "password",
  className: "fa-secret",
  autoComplete: dots ? "off" : "new-password",
  autoCapitalize: "off",
  spellCheck: false,
  "data-1p-ignore": true,
  "data-lpignore": "true",
} as const;
