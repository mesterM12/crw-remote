export default {
  meta: {
    messages: {
      forbidden:
        "Code comments are not allowed. Put explanations in the documentation.",
    },
    schema: [],
    type: "suggestion",
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === "Line" || comment.type === "Block") {
            context.report({ loc: comment.loc, messageId: "forbidden" });
          }
        }
      },
    };
  },
};
