import noCodeComments from "./no-code-comments.mjs";
import noEffectRunInTests from "./no-effect-run-in-tests.mjs";

export default {
  meta: { name: "crw-remote" },
  rules: {
    "no-code-comments": noCodeComments,
    "no-effect-run-in-tests": noEffectRunInTests,
  },
};
